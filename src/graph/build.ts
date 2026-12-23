import type Database from 'better-sqlite3';
import { lstatSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { sha256 } from '../fingerprint.js';
import { parseFile, type ParseResult } from './parse.js';
import { ParsePool } from './parse-pool.js';
import { isExternalSpecifier, resolveImport, type ResolveContext } from './resolve.js';
import { ignoredDirs, maxFileBytes, respectGitignore } from './ignore.js';
import { readDirSafe } from './walk.js';
import { git, gitRaw } from '../git/walker.js';
import { CALL_REFERENCE_KINDS } from './taxonomy.js';
import {
  buildPackageIndex,
  fqnForSource,
  missesInPackageTree,
  isPackageLanguage,
} from './package-resolve.js';
import { rustMissesInCrate, rustSourceNamesModule } from './rust-resolve.js';
import { goImportIsInModule, goModulePath } from './go-resolve.js';
import {
  getGraphFormat,
  getRepoRoot,
  REPARSE_REQUIRED_KEY,
  resetStore,
  SCHEMA_VERSION,
  setGraphFormat,
  setRepoRoot,
} from './db.js';
import {
  buildReferenceEdges,
  deleteImportBindingsForFile,
  deleteLocalBindingsForFile,
  deleteRefsForFile,
  insertImportBindings,
  insertLocalBindings,
  insertReferences,
  resolveReferences,
  writeFingerprints,
  type ReferenceSymbol,
} from './reference-graph.js';
import { acquireBuildLock } from './lock.js';
import { extractSql } from '../parser/sql-extractor.js';
import { EXT_TO_LANG, langForExt } from '../parser/languages.js';

export interface BuildStats {
  fileCount: number;
  symbolCount: number;
  brokenImportCount: number;
  elapsedMs: number;
  /** Repo-relative files left unparsed because they exceed `[index] max_file_bytes`. */
  skippedOversizeFiles: string[];
  /** Repo-relative paths whose content hash changed this run — the substrate
   *  for file-scoped re-embedding (D-26) and the HOOK-04 sessionStart chain. */
  changedFiles: string[];
}

export interface BuildOptions {
  /** Re-parse every file, bypassing the hash cache. Same-root `--rebuild` semantics. */
  force?: boolean;
  /** Allow resetting a store built for a different root. Deliberately separate from `force`:
   *  a library caller passing only `force` must not destroy another root's store. */
  resetOnRootChange?: boolean;
  /** Parse worker threads for a full build. Default 1 (sequential, deterministic). */
  jobs?: number;
  /** TEST SEAM: replace the worker pool, so a crash path can be exercised without a
   *  deliberately crashing worker. Production never sets it. */
  parsePool?: (jobs: number) => {
    parse(
      absPath: string,
      content: string,
      ext: string
    ): Promise<ParseResult>;
    close(): Promise<void>;
  };
}

/** The store already holds files from a different root. Indexing would either delete them
 *  (small store) or mix the two roots (prune guard), so the caller must use a separate --db
 *  or explicitly reset the store. */
export class RootMismatchError extends Error {
  constructor(
    readonly builtFor: string,
    readonly target: string,
    readonly reason: 'different-root' | 'empty-target' = 'different-root'
  ) {
    super(
      reason === 'empty-target'
        ? `this database was built for ${builtFor}; refusing to reset it for ${target} ` +
            `because that root has no indexable files. Use a separate --db, or retry once ` +
            `the target root is populated.`
        : `this database was built for ${builtFor}; refusing to index ${target}. ` +
            `Use a separate --db, or re-run with --rebuild to reset the store for the new root.`
    );
    this.name = 'RootMismatchError';
  }
}

/** Same path after normalization; Windows paths are case-insensitive. Deliberately no
 *  realpath(): the stored root is a path the caller selected, not a symlink-resolved one. */
function sameRoot(left: string, right: string): boolean {
  const a = resolve(left);
  const b = resolve(right);
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/** Metadata marker: references have been extracted for the store's current file set. Its
 *  absence means a store can carry file rows with no occurrences (an upgrade, or an interrupted
 *  build), which the name-set comparison alone cannot detect. */
const REFERENCES_EXTRACTED_KEY = 'references_extracted_at';

// Supported extensions = every tree-sitter language (single source:
// EXT_TO_LANG from languages.ts) + '.sql' (handled by extractSql, not a
// tree-sitter grammar). Adding a language to LANGUAGE_CONFIGS auto-wires
// it here — no second list to drift.
const SUPPORTED_EXTS = new Set<string>([...EXT_TO_LANG.keys(), '.sql']);

export async function buildGraph(
  db: Database.Database,
  repoPath: string,
  opts: BuildOptions = {}
): Promise<BuildStats> {
  const absRoot = resolve(repoPath);
  // Acquire before the walk, root guard and reset: two processes must not both reset or prune
  // the same store. Released on every throw path by the finally below.
  const lock = acquireBuildLock(db, absRoot);
  try {
    return await buildGraphLocked(db, absRoot, opts);
  } finally {
    lock.release();
  }
}

async function buildGraphLocked(
  db: Database.Database,
  absRoot: string,
  opts: BuildOptions
): Promise<BuildStats> {
  const start = Date.now();
  const jobs = Math.max(1, Math.min(8, Math.floor(opts.jobs ?? 1)));
  const storedRoot = getRepoRoot(db);
  const rootChanged = storedRoot !== null && !sameRoot(storedRoot, absRoot);
  // Walk BEFORE touching the store: a --rebuild pointed at an empty, wrong, or transiently
  // unreadable directory must not wipe the old index before discovering there is nothing to
  // index. The walk is read-only, so a refusal leaves every table untouched.
  const files = walk(absRoot, ignoredDirs(absRoot));
  if (rootChanged) {
    const { n } = db.prepare('SELECT COUNT(*) AS n FROM files').get() as { n: number };
    if (n > 0) {
      if (files.length === 0) {
        throw new RootMismatchError(storedRoot!, absRoot, 'empty-target');
      }
      if (opts.resetOnRootChange !== true) {
        throw new RootMismatchError(storedRoot!, absRoot);
      }
      resetStore(db);
    }
  }
  // Remember the indexed root so history/explain/serve work from any cwd.
  setRepoRoot(db, absRoot);

  // Snapshot the symbol-name set BEFORE pruning. A definition that disappears only because its
  // file was deleted must still count as a name-set change; otherwise unchanged files would keep
  // plain usages of a symbol that no longer exists. (The parse filter below is rebuilt from the
  // post-prune set — extra names are harmless, missing ones are not.)
  const namesBefore = new Set<string>(
    (db.prepare('SELECT name FROM symbols').all() as { name: string }[]).map((r) => r.name)
  );
  // Taken before pruning so a file deletion also dirties the names it removes.
  const candidatesBefore = buildSymbolCandidateSignature(db);

  const relPaths = files.map((file) => relative(absRoot, file.absPath));
  // Parsing a multi-megabyte minified bundle or generated blob costs minutes and
  // produces noise; files above the cap keep a row but are not parsed.
  const sizeCap = maxFileBytes(absRoot);
  // Read failures (EACCES, EIO) are not "the file vanished": the walk still lists it next
  // time, so stamping a completion marker would claim refs that were never refreshed.
  const unreadableFiles = new Set<string>();

  // The walk is authoritative: a file that disappeared (or is no longer indexed because the
  // ignore rules changed) must not keep its symbols/imports/refs/fingerprints alive. Pruning
  // runs before the parse pass so the filter reflects removals, while `namesBefore` above keeps
  // the pre-prune set for sweep-change detection. `coverageComplete` is false when a guard
  // refused to prune (or the walk was empty): some stored paths were not walked, so this build
  // cannot claim the store is fully re-parsed or resolved.
  const coverageComplete = pruneMissingFiles(db, new Set(relPaths), absRoot, opts.force === true);

  // A changed file's hash is written only after its rows are rebuilt in one transaction. Until
  // then an existing row keeps its old hash (so a crash retries it), and a newly seen file gets
  // this sentinel so import resolution still has a target row.
  const PENDING_HASH = '__pending__';
  const insertFilePending = db.prepare(
    `INSERT INTO files (path, hash, mtime, size, language, parsed_at)
     VALUES (?, ?, ?, ?, ?, NULL)
     ON CONFLICT(path) DO NOTHING`
  );
  const updateFileParsed = db.prepare(
    `UPDATE files SET hash = ?, mtime = ?, size = ?, language = ?, parsed_at = ? WHERE id = ?`
  );
  const insertSymbol = db.prepare(
    `INSERT INTO symbols
       (file_id, name, kind, start_line, end_line, start_col, end_col, exported, complexity, docstring)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  const insertImport = db.prepare(
    `INSERT INTO imports (file_id, source, resolved_file_id, resolved, external)
     VALUES (?, ?, ?, ?, ?)`
  );
  const getFileByPath = db.prepare('SELECT id FROM files WHERE path = ?');
  const getFileHash = db.prepare('SELECT hash FROM files WHERE path = ?');
  const deleteSymbolsForFile = db.prepare(
    'DELETE FROM symbols WHERE file_id = ?'
  );
  const deleteImportsForFile = db.prepare(
    'DELETE FROM imports WHERE file_id = ?'
  );
  const deleteQueriesForFile = db.prepare(
    'DELETE FROM sql_queries WHERE file_id = ?'
  );
  const insertQuery = db.prepare(
    'INSERT INTO sql_queries (query_text, file_id) VALUES (?, ?)'
  );
  const insertQueryTable = db.prepare(
    'INSERT INTO query_tables (query_id, table_name) VALUES (?, ?)'
  );
  // requirement_code_links: INSERT OR IGNORE — PK (symbol_id, req_id) dedups
  // across re-extraction; re-parse deletes symbols (CASCADE clears links)
  // then re-inserts, so rebuilds stay idempotent.
  const insertReqLink = db.prepare(
    'INSERT OR IGNORE INTO requirement_code_links (symbol_id, req_id) VALUES (?, ?)'
  );

  let fileCount = 0;
  let symbolCount = 0;
  let brokenImportCount = 0;
  const packageEntries: Array<{ fqn: string; relPath: string }> = [];
  // Issues #8/#16: an upgraded store carries rows the current classifier would decide
  // differently (a node: builtin stored as broken, a ./db.js that now resolves). The hash cache
  // would skip every unchanged file, so the verdicts would stay wrong indefinitely — and the
  // score with them. Consume the migration marker so this build re-parses everything, once.
  let reparseRequired = false;
  try {
    reparseRequired = Boolean(
      db.prepare('SELECT value FROM metadata WHERE key = ?').get(REPARSE_REQUIRED_KEY)
    );
  } catch {
    // A database without the metadata table predates it: nothing to consume.
  }
  // A file that appeared can satisfy an import that was unresolved because its target was
  // missing. Only the parse writes `imports`/`import_bindings`, and the hash cache skips the
  // unchanged importer, so without this it stayed a false broken import (and its call stayed
  // `heuristic`) until `--rebuild`.
  const importRepairPaths = new Set<string>();
  if (!opts.force && !reparseRequired) {
    const storedPaths = new Set(
      (db.prepare('SELECT path FROM files').all() as { path: string }[]).map((row) => row.path)
    );
    const added = relPaths.filter((relPath) => !storedPaths.has(relPath));
    if (added.length > 0) {
      // A Java/Kotlin/Scala/C# FQN that failed to resolve is classified `external` at parse
      // time (the file it names did not exist), so those rows must be candidates too, or a
      // target that appears later can never be linked. Relative specifiers keep the narrower
      // filter: an unresolved external package id is not repairable.
      const unresolvedRows = db
        .prepare(
          `SELECT i.source AS source, i.external AS external, f.path AS path
             FROM imports i JOIN files f ON f.id = i.file_id
            WHERE (i.resolved = 0 AND i.external = 0)
               OR (i.external = 1 AND i.resolved_file_id IS NULL)`
        )
        .all() as { source: string; external: number; path: string }[];
      // Relative specifiers are repairable in every language. An `external` row is only a
      // candidate when the importer is a package language: a Java/Kotlin/Scala/C# FQN that
      // failed to resolve is classified external at parse time, while an npm package id is
      // not repairable by a new file.
      const unresolved = unresolvedRows.filter(
        (row) => row.external === 0 || isPackageLanguage(langForExt(extname(row.path)))
      );
      const knownFiles = files.map((file) => ({ absPath: file.absPath }));
      // A Java/Kotlin/… FQN is resolved through the in-tree class map, so the repair needs one
      // too. Only the added files can be the missing targets, and reading just those keeps an
      // incremental build incremental. `isStatic` is not stored, so both forms are tried.
      const addedEntries: Array<{ fqn: string; relPath: string }> = [];
      if (unresolved.length > 0) {
        for (const relPath of added) {
          const lang = langForExt(extname(relPath));
          if (!isPackageLanguage(lang)) continue;
          const content = readWalkedFile(join(absRoot, relPath));
          if (content === null) continue;
          addedEntries.push({ fqn: fqnForSource(relPath, content, lang), relPath });
        }
      }
      const repairContexts: ResolveContext[] = [{}];
      if (addedEntries.length > 0) {
        const packageIndex = buildPackageIndex(addedEntries);
        repairContexts.push({ packageIndex }, { packageIndex, isStatic: true });
      }
      for (const row of unresolved) {
        const fromFile = join(absRoot, row.path);
        const repaired = repairContexts.some(
          (ctx) => resolveImport(absRoot, fromFile, row.source, knownFiles, ctx) !== null
        );
        if (repaired) importRepairPaths.add(row.path);
      }
    }
  }

  if (reparseRequired) {
    console.error(
      'deepindex: the index schema changed — re-parsing every file once so stored classifications match the current code'
    );
  } else if (needsGraphFormatReparse(db)) {
    // A store written by another deepindex build (or by pre-marker code that parsed files
    // after ours) cannot be trusted to match this parser; re-parse once and stamp it.
    reparseRequired = true;
    console.error(
      'deepindex: the store was written by a different deepindex build — re-parsing every file once'
    );
  }
  const changedFiles: string[] = [];
  // Files whose reference or binding extraction hit the parser's per-file cap. Reported
  // once at the end of the build rather than per file.
  const truncatedReferenceFiles = new Set<string>();
  const truncatedBindingFiles = new Set<string>();
  const needsParse: Array<{
    relPath: string;
    fileId: number;
    oversize: boolean;
    absPath: string;
    ext: string;
    hash: string;
    mtime: number;
    size: number;
    language: string;
  }> = [];

  // First pass: insert/upsert all file rows so imports can resolve to them.
  for (const file of files) {
    const relPath = relative(absRoot, file.absPath);
    const oversize = file.size > sizeCap;
    const content = oversize ? '' : readWalkedFile(file.absPath);
    if (content === null) {
      unreadableFiles.add(relPath);
      continue;
    }
    // Oversize files hash by size and mtime: they are never parsed, and a real edit
    // (or a size change) still invalidates the row.
    const hash = oversize
      ? `oversize:${file.size}:${file.mtime}`
      : sha256(content);

    if (!oversize && isPackageLanguage(langForExt(file.ext))) {
      // Issue #5: the class map must cover EVERY Java file, including the unchanged
      // ones the hash-cache check below skips — otherwise an incremental run would lose
      // the classes of every file it did not re-parse. The content is already in hand.
      packageEntries.push({
        fqn: fqnForSource(relPath, content, langForExt(file.ext)),
        relPath,
      });
    }

    const existing = getFileHash.get(relPath) as { hash: string } | undefined;

    if (
      existing &&
      existing.hash === hash &&
      !opts.force &&
      !reparseRequired &&
      !importRepairPaths.has(relPath)
    ) {
      continue;
    }

    const lang = extToLang(file.ext);
    // Do not advance the hash yet: a failed or interrupted parse must keep the old rows and
    // the old hash so the next build retries this file. A new file still needs a row now so
    // imports can resolve to it during this pass.
    if (!existing) {
      insertFilePending.run(relPath, PENDING_HASH, file.mtime, file.size, lang);
    }
    const row = getFileByPath.get(relPath) as { id: number } | undefined;
    if (!row) continue;
    needsParse.push({
      relPath,
      fileId: row.id,
      oversize,
      absPath: file.absPath,
      ext: file.ext,
      hash,
      mtime: file.mtime,
      size: file.size,
      language: lang,
    });
  }

  // Freshness (issue #23.2): every walked file was checked this run, including the ones the hash
  // cache skipped. `parsed_at` keeps its old meaning — set only when the file was re-parsed.
  const updateCheckedAt = db.prepare('UPDATE files SET checked_at = ? WHERE path = ?');
  const checkedAt = Date.now();
  const markChecked = db.transaction((paths: string[]) => {
    for (const path of paths) updateCheckedAt.run(checkedAt, path);
  });
  markChecked(relPaths);

  // Deterministic map: the walk is a LIFO stack over readdir order, so without this
  // sort the duplicate-FQN rule would depend on the filesystem.
  packageEntries.sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0));
  const packageIndex = buildPackageIndex(packageEntries);
  // Read once: a Go import that names a package inside this module and leads nowhere is a dangling
  // reference, not a dependency, and the module path is what tells the two apart.
  const goModule = goModulePath(absRoot);

  // Second pass. A FULL build streams: each file is parsed and written before the next one
  // starts, so peak memory is one file rather than the whole repository. Reference rows are
  // inserted unfiltered and pruned once every symbol exists; the final table is identical to
  // the filtered-insert path. A PARTIAL build still buffers the changed files, because the
  // sweep needs the post-parse name set and the changed set is small.
  const parsedFiles: Array<
    (typeof needsParse)[number] & { content: string; result: ParseResult }
  > = [];
  const failedFiles = new Set<string>();
  const skippedOversizeFiles: string[] = [];
  const EMPTY_PARSE: ParseResult = {
    symbols: [],
    imports: [],
    references: [],
    referencesTruncated: false,
    bindings: [],
    bindingsTruncated: false,
    failed: false,
  };
  const allFilesChanged = needsParse.length === files.length;
  let parsedCount = 0;
  const parsedFileIds: number[] = [];
  let namesAfter = new Set<string>();
  const recordWritten = (file: (typeof needsParse)[number], written: {
    symbolCount: number;
    broken: number;
    referencesTruncated: boolean;
    bindingsTruncated: boolean;
  }): void => {
    symbolCount += written.symbolCount;
    brokenImportCount += written.broken;
    fileCount++;
    parsedCount++;
    parsedFileIds.push(file.fileId);
    changedFiles.push(file.relPath);
    if (written.referencesTruncated) truncatedReferenceFiles.add(file.relPath);
    if (written.bindingsTruncated) truncatedBindingFiles.add(file.relPath);
  };

  // One transaction per file around every delete and insert, with the hash advanced LAST. A
  // throw rolls the whole file back, leaving its previous rows and previous hash in place.
  const rebuildFile = db.transaction(
    (file: (typeof parsedFiles)[number], filterReferences: boolean) => {
    const { relPath, fileId, content, ext } = file;
    const {
      symbols,
      imports,
      references,
      referencesTruncated,
      bindings,
      bindingsTruncated,
    } = file.result;

    // Occurrences with a NULL enclosing symbol do not cascade when symbols are deleted.
    deleteRefsForFile(db, fileId);
    // Local bindings normally cascade with their symbols; the explicit prune also
    // covers a partial/failed previous parse.
    deleteLocalBindingsForFile(db, fileId);
    deleteSymbolsForFile.run(fileId);
    deleteImportsForFile.run(fileId);
    // Import bindings reference the file row and the target file row, neither of which the
    // re-parse deletes, so CASCADE does not fire here; prune them explicitly.
    deleteImportBindingsForFile(db, fileId);
    // CASCADE only fires when the file row is removed, not on re-parse, so
    // stale sql_queries/query_tables rows would accumulate across rebuilds.
    deleteQueriesForFile.run(fileId);
    // Capture inserted symbol ids so @req annotations, reference attribution and
    // fingerprints can link back to them.
    const insertedSymbols: {
      id: number;
      startLine: number;
      endLine: number;
      nameLine: number;
      nameStartCol: number;
    }[] = [];
    for (const s of symbols) {
      const info = insertSymbol.run(
        fileId,
        s.name,
        s.kind,
        s.startLine,
        s.endLine,
        s.startCol,
        s.endCol,
        s.exported ? 1 : 0,
        s.complexity,
        s.docstring ?? '',
      );
      insertedSymbols.push({
        id: Number(info.lastInsertRowid),
        startLine: s.startLine,
        endLine: s.endLine,
        nameLine: s.nameLine,
        nameStartCol: s.nameStartCol,
      });
    }

    // Persist shadowing information for the resolver (schema v9). `insertedSymbols`
    // is parallel to the parsed symbol array, so each binding's parse-order index
    // maps straight to the persisted row id.
    insertLocalBindings(
      db,
      fileId,
      bindings,
      insertedSymbols.map((symbol) => symbol.id)
    );

    // Link `@req REQ-XX` annotations to the nearest following symbol
    // (the declaration the comment/JSDoc precedes). Annotations with no
    // following symbol are skipped — links are symbol-level only.
    if (insertedSymbols.length > 0) {
      const sorted = [...insertedSymbols].sort((a, b) => a.startLine - b.startLine);
      for (const ann of extractReqAnnotations(content)) {
        const sym = sorted.find((s) => s.startLine >= ann.line);
        if (sym) insertReqLink.run(sym.id, ann.reqId);
      }
    }

    let broken = 0;
    for (const imp of imports) {
      // Resolve first, classify second (issues #5 and #8). Order matters: for Java a
      // non-relative specifier may be an in-tree FQN, so classifying before the resolver
      // ran would mark every Java import external and the class map would never be
      // consulted.
      const resolved = resolveImport(absRoot, relPath, imp.source, files, {
        packageIndex,
        isStatic: imp.isStatic,
      });
      if (resolved) {
        const targetRow = getFileByPath.get(resolved) as { id: number } | undefined;
        if (targetRow) {
          insertImport.run(fileId, imp.source, targetRow.id, 1, 0);
          // Store the local names this import introduces: namespace/default/module aliases
          // (`lib.helper()`), and named imports (schema v12: the exact name each `use` /
          // `from ... import` / `{ a as b }` introduces, so the resolver can claim exact).
          const language = langForExt(extname(relPath));
          let bindings = imp.bindings;
          if (language === 'rust' && bindings && bindings.length > 0) {
            // The parser cannot tell a module path from an item path; the tree can. A use whose
            // WHOLE path names a module binds the module as a namespace alias (`importedName`
            // null); an item path keeps its named-import proof.
            const sourceLast = imp.source.split('::').pop();
            const namesModule = rustSourceNamesModule(absRoot, relPath, imp.source);
            bindings = bindings.map((binding) =>
              namesModule && binding.importedName === sourceLast
                ? { localName: binding.localName, importedName: null }
                : binding
            );
          }
          if (bindings !== undefined && bindings.length > 0) {
            insertImportBindings(db, fileId, targetRow.id, bindings);
          }
        } else {
          // Resolved to a path the walk did not index: we cannot link it, so it counts
          // as broken rather than silently disappearing.
          insertImport.run(fileId, imp.source, null, 0, 0);
          broken++;
        }
        continue;
      }

      if (isExternalSpecifier(imp.source)) {
        // A Java specifier can point into the tree and still miss: the package is here, the class
        // is not. That is a broken import, not a dependency (found in the pre-release review).
        const language = langForExt(extname(relPath));
        if (
          (packageIndex && isPackageLanguage(language) && missesInPackageTree(packageIndex, imp.source)) ||
          // A Rust path from `crate::`, `self::` or `super::` is in-crate by construction, so a
          // miss is a dangling reference — the same verdict Java gets above.
          (language === 'rust' && rustMissesInCrate(imp.source)) ||
          (language === 'go' && goModule !== null && goImportIsInModule(goModule, imp.source))
        ) {
          insertImport.run(fileId, imp.source, null, 0, 0);
          broken++;
          continue;
        }
        // No in-repo target exists by definition. Recorded as resolved AND flagged
        // external so nothing downstream reads it as a broken import (issue #8). Its
        // resolved_file_id stays NULL, which is what every edge consumer filters on.
        insertImport.run(fileId, imp.source, null, 1, 1);
        continue;
      }

      insertImport.run(fileId, imp.source, null, 0, 0);
      broken++;
    }

    // Filter against the final name set (call/heritage kinds are always kept) and insert in
    // the same transaction, so a file never exposes a half-rebuilt occurrence set. A full
    // build inserts everything and prunes once all names are known, which lets it stream.
    const kept = filterReferences
      ? references.filter(
          (ref) => CALL_REFERENCE_KINDS.includes(ref.kind) || namesAfter.has(ref.name)
        )
      : references;
    insertReferences(db, fileId, kept, insertedSymbols);
    writeFingerprints(db, fileId, content, insertedSymbols);

    // SQL extraction: only run on code files (which may embed SQL strings) and
    // .sql files. Skip markdown/data/config files — their prose often contains
    // SQL-like examples (e.g. "SELECT", "CREATE TABLE") that would be false
    // positives in the data-flow graph.
    if (shouldExtractSql(ext)) {
      const { queries } = extractSql(content);
      for (const q of queries) {
        if (q.tables.length === 0) continue;
        const info = insertQuery.run(q.text, fileId);
        const queryId = info.lastInsertRowid;
        for (const table of q.tables) {
          insertQueryTable.run(queryId, table);
        }
      }
    }

    // Hash LAST: every row above is committed or rolled back with this update.
    updateFileParsed.run(file.hash, file.mtime, file.size, file.language, Date.now(), fileId);

    return {
      symbolCount: insertedSymbols.length,
      broken,
      referencesTruncated,
      bindingsTruncated,
    };
  }
  );

  if (allFilesChanged) {
    const pool =
      jobs > 1 && needsParse.length > 1
        ? (opts.parsePool?.(jobs) ?? new ParsePool(jobs))
        : null;
    try {
      if (pool === null) {
        for (const file of needsParse) {
          const content = file.oversize ? '' : readWalkedFile(file.absPath);
          if (content === null) {
            unreadableFiles.add(file.relPath);
            continue;
          }
          let result: ParseResult;
          if (file.oversize) {
            // An empty result clears any previously stored rows for this path.
            skippedOversizeFiles.push(file.relPath);
            result = EMPTY_PARSE;
          } else {
            result = await parseFile(file.absPath, content, file.ext);
            if (result.failed) {
              failedFiles.add(file.relPath);
              continue;
            }
          }
          recordWritten(file, rebuildFile({ ...file, content, result }, false));
        }
      } else {
        // Bounded lookahead: the next files parse in workers while the main thread
        // writes this one. Only `jobs * 2` file bodies are ever held in memory, so
        // the pool does not undo the streaming build's memory bound.
        interface PoolItem {
          file: (typeof needsParse)[number];
          content: string;
          // Settled, never rejected: a worker crash rejects every pending parse,
          // and an unobserved rejection would kill the process before the
          // per-file error below can name the file (GRAPH-16).
          result: Promise<{ ok: true; value: ParseResult } | { ok: false; error: Error }>;
        }
        const window: PoolItem[] = [];
        let next = 0;
        const issue = (): void => {
          while (window.length < jobs * 2 && next < needsParse.length) {
            const file = needsParse[next++]!;
            if (file.oversize) {
              window.push({
                file,
                content: '',
                result: Promise.resolve({ ok: true as const, value: EMPTY_PARSE }),
              });
              continue;
            }
            const content = readWalkedFile(file.absPath);
            if (content === null) {
              unreadableFiles.add(file.relPath);
              continue;
            }
            const parsed = pool.parse(file.absPath, content, file.ext).then(
              (value) => ({ ok: true as const, value }),
              (error: unknown) => ({
                ok: false as const,
                error: error instanceof Error ? error : new Error(String(error)),
              })
            );
            window.push({ file, content, result: parsed });
          }
        };
        issue();
        while (window.length > 0) {
          const item = window.shift()!;
          if (item.file.oversize) {
            skippedOversizeFiles.push(item.file.relPath);
            recordWritten(item.file, rebuildFile({ ...item.file, content: '', result: EMPTY_PARSE }, false));
            issue();
            continue;
          }
          const settled = await item.result;
          if (!settled.ok) {
            throw new Error(
              `deepindex index: parse worker failed on ${item.file.relPath}: ${settled.error.message}`
            );
          }
          const result: ParseResult = settled.value;
          if (result.failed) {
            failedFiles.add(item.file.relPath);
            issue();
            continue;
          }
          recordWritten(item.file, rebuildFile({ ...item.file, content: item.content, result }, false));
          issue();
        }
      }
      pruneUndeclaredReferences(db);
    } finally {
      await pool?.close();
    }
  } else {
    for (const file of needsParse) {
      const content = file.oversize ? '' : readWalkedFile(file.absPath);
      if (content === null) {
        unreadableFiles.add(file.relPath);
        continue;
      }
      let result: ParseResult;
      if (file.oversize) {
        skippedOversizeFiles.push(file.relPath);
        result = EMPTY_PARSE;
      } else {
        result = await parseFile(file.absPath, content, file.ext);
        if (result.failed) {
          failedFiles.add(file.relPath);
          continue;
        }
      }
      parsedFiles.push({ ...file, content, result });
    }

    // The name set the reference filter sees after the rebuild: stored names for files this run
    // does not re-parse (including failed ones), plus every name parsed above.
    const reparsedIds = new Set(parsedFiles.map((file) => file.fileId));
    for (const row of db.prepare('SELECT file_id, name FROM symbols').all() as Array<{
      file_id: number;
      name: string;
    }>) {
      if (!reparsedIds.has(row.file_id)) namesAfter.add(row.name);
    }
    for (const { result } of parsedFiles) {
      for (const symbol of result.symbols) namesAfter.add(symbol.name);
    }
  }


  if (!allFilesChanged) {
    for (const file of parsedFiles) {
      recordWritten(file, rebuildFile(file, true));
    }
  }

  // Reference-only sweep, for partial builds only. The hash cache means unchanged files keep
  // the occurrences they got on the build that last parsed them; if a symbol name appears or
  // disappears, their plain `reference`/`type` rows must be re-extracted. A build that parsed
  // every walked file already inserted complete, correctly filtered refs, so it never sweeps.
  // The persisted marker covers an upgraded/interrupted store that has file rows but no
  // reference rows.
  const allParsed = parsedCount === files.length;
  const namesChanged =
    namesBefore.size !== namesAfter.size ||
    [...namesBefore].some((name) => !namesAfter.has(name));
  const referencesExtracted = hasReferencesMarker(db);

  let sweptReferences = false;
  if (!allParsed && (namesChanged || !referencesExtracted)) {
    // An interrupted sweep must be retried, so completion cannot stay claimed
    // while it runs. It is re-marked below once every file was rewritten.
    unmarkReferencesExtracted(db);
    const sweepTruncated = await sweepReferences(
      db,
      files,
      absRoot,
      namesAfter,
      truncatedBindingFiles
    );
    sweptReferences = true;
    for (const relPath of sweepTruncated) truncatedReferenceFiles.add(relPath);
    console.error(
      `deepindex: ${
        namesChanged ? 'symbol names changed' : 'reference rows were missing'
      } — re-extracted references for ${files.length} file(s)`
    );
  }
  if (truncatedReferenceFiles.size > 0) {
    console.error(
      `deepindex: reference extraction truncated in ${truncatedReferenceFiles.size} file(s) (20,000 cap)`
    );
  }
  if (truncatedBindingFiles.size > 0) {
    console.error(
      `deepindex: binding extraction truncated in ${truncatedBindingFiles.size} file(s) (20,000 cap)`
    );
  }
  // Every completion marker is written only for a fully walked store whose files all parsed.
  // A partial walk may have skipped stored files, and a failed parse left rows the next build
  // still owes, so claiming completion would strand them.
  if (unreadableFiles.size > 0) {
    console.error(
      `deepindex: could not read ${unreadableFiles.size} walked file(s) — their rows stay as-is and the store is not marked complete: ${[...unreadableFiles]
        .slice(0, 5)
        .join(', ')}`
    );
  }
  const buildComplete =
    files.length > 0 && coverageComplete && failedFiles.size === 0 && unreadableFiles.size === 0;
  if (buildComplete) markReferencesExtracted(db);
  // Stamp the build that wrote the parsed rows. Written only for a fully walked, populated
  // build whose every file parsed: a partial walk or a failed parse must not claim the store
  // is current.
  if (buildComplete) markGraphFormat(db);

  // Resolution rewrites stored confidence. During an incomplete walk or after a failed parse
  // in a schema-upgrade pass, local bindings may not have been refilled, so resolving would
  // claim false confidence and edge rebuilds would persist it. Skip resolution and edge
  // rebuilds for this build: files parsed this pass already had their refs replaced (and their
  // edges cascade-deleted), files the walk missed keep their previous rows, and the retry
  // after a complete walk resolves everything. The store is deliberately left in that
  // partially-refreshed state rather than claiming a resolved graph.
  const resolutionAuthoritative = !(
    reparseRequired &&
    (!coverageComplete || failedFiles.size > 0)
  );
  if (resolutionAuthoritative) {
    // Build edges: for each import that resolved, link source file's first symbol
    // to each exported symbol of target file. Cheap approximation of symbol-level
    // import resolution; enough for BFS.
    buildFileLevelEdges(db);
    // Resolution runs after the import-edge pass because that pass clears the edge
    // table. A full pass is only needed when the reference sweep rewrote every
    // file's occurrences; otherwise narrow it to the refs this build can affect.
    if (sweptReferences) {
      resolveReferences(db);
    } else {
      const candidatesAfter = buildSymbolCandidateSignature(db);
      const dirtyNames = new Set<string>();
      for (const [name, signature] of candidatesAfter) {
        if (candidatesBefore.get(name) !== signature) dirtyNames.add(name);
      }
      for (const name of candidatesBefore.keys()) {
        if (!candidatesAfter.has(name)) dirtyNames.add(name);
      }
      // A ref whose target a re-parse or prune deleted keeps its old confidence while
      // the FK blanks the target; those must be resolved again even when nothing else
      // changed. With none of the three triggers, every ref is already correct.
      const hasOrphanedTarget = db
        .prepare(
          `SELECT 1 FROM symbol_refs
            WHERE target_symbol_id IS NULL AND confidence <> 'unresolved' LIMIT 1`
        )
        .get();
      if (dirtyNames.size > 0 || parsedFileIds.length > 0 || hasOrphanedTarget !== undefined) {
        resolveReferences(db, {
          dirtyNames,
          dirtyFileIds: new Set(parsedFileIds),
        });
      }
    }
    buildReferenceEdges(db);
  }

  // A transient empty or partial walk, or a failed parse, must not consume the marker: nothing
  // (or not everything) was re-parsed, and a later complete build still owes the full pass
  // (same guard as the extraction markers above).
  if (reparseRequired && buildComplete) {
    try {
      db.prepare('DELETE FROM metadata WHERE key = ?').run(REPARSE_REQUIRED_KEY);
    } catch {
      // nothing to clear
    }
  }

  return {
    fileCount,
    symbolCount,
    brokenImportCount,
    elapsedMs: Date.now() - start,
    changedFiles,
    skippedOversizeFiles: skippedOversizeFiles.sort(),
  };
}

/**
 * Per-name candidate signature the resolver reads: one sorted entry per symbol
 * (path, kind, exported, span). A name whose signature is unchanged has the same
 * resolution outcome for every ref that names it, so only changed names and
 * rewritten files need another resolution pass.
 */
function buildSymbolCandidateSignature(db: Database.Database): Map<string, string> {
  const rows = db
    .prepare(
      `SELECT s.name AS name, f.path AS path, s.kind AS kind, s.exported AS exported,
              s.start_line AS start_line, s.start_col AS start_col,
              s.end_line AS end_line, s.end_col AS end_col
         FROM symbols s
         JOIN files f ON f.id = s.file_id
        ORDER BY s.name, f.path, s.start_line, s.start_col, s.end_line, s.end_col, s.id`
    )
    .all() as Array<{
    name: string;
    path: string;
    kind: string;
    exported: number;
    start_line: number;
    start_col: number;
    end_line: number;
    end_col: number;
  }>;
  const entries = new Map<string, string[]>();
  for (const row of rows) {
    const entry = `${row.path}:${row.kind}:${row.exported}:${row.start_line}:${row.start_col}:${row.end_line}:${row.end_col}`;
    const list = entries.get(row.name);
    if (list) list.push(entry);
    else entries.set(row.name, [entry]);
  }
  const signature = new Map<string, string>();
  for (const [name, list] of entries) signature.set(name, list.join('|'));
  return signature;
}

/**
 * Delete rows for files the walk did not see. The walk is authoritative, so a file that was
 * deleted (or fell out of the ignore rules) must not keep its symbols/imports/occurrences/
 * fingerprints alive; deleting the `files` row cascades to all of them.
 *
 * `imports.resolved_file_id` is the one edge into `files` without a delete action, and SQLite
 * would (correctly) refuse to orphan it. Surviving files whose imports targeted a pruned file
 * are repointed to a broken import first — the same verdict a re-parse would produce.
 *
 * Guards, in order: the root must be an existing directory; a zero-file walk never wipes a
 * populated store; and a walk that would remove more than half the store (with a floor of 3
 * files) is treated as partial/transient and skipped. `force` (--rebuild) is the explicit
 * override. Deletion is chunked to stay under SQLite's bound-variable limit.
 *
 * Returns whether the walk covered every stored path. A refusal leaves stored files that the
 * walk did not see, so callers must not claim a full re-parse or resolution.
 */
function pruneMissingFiles(
  db: Database.Database,
  walkedPaths: ReadonlySet<string>,
  absRoot: string,
  force: boolean
): boolean {
  if (!isExistingDirectory(absRoot)) {
    console.error(
      `deepindex: warning: ${absRoot} is not an existing directory; refusing to prune the existing index`
    );
    return false;
  }

  const stored = db.prepare('SELECT path FROM files').all() as Array<{ path: string }>;
  if (stored.length === 0) return true;
  if (walkedPaths.size === 0) {
    console.error(
      'deepindex: warning: the repository walk found no files; refusing to prune the existing index'
    );
    return false;
  }

  const missing = stored.map((row) => row.path).filter((path) => !walkedPaths.has(path));
  if (missing.length === 0) return true;

  // A partial walk (wrong cwd, ignored mount, interrupted checkout) must not wipe most of a
  // store, however small. The floor of 3 lets a deliberate handful of deletions through; anything
  // larger needs --rebuild, which states the intent.
  if (!force && missing.length > Math.max(3, stored.length * 0.5)) {
    console.error(
      `deepindex: warning: refusing to prune ${missing.length} of ${stored.length} indexed files ` +
        `because the walk found only ${walkedPaths.size}; this looks like a partial or transient ` +
        `walk (re-run with --rebuild to prune anyway)`
    );
    return false;
  }

  const CHUNK = 500;
  const prune = db.transaction((paths: string[]) => {
    for (let i = 0; i < paths.length; i += CHUNK) {
      const chunk = paths.slice(i, i + CHUNK);
      const placeholders = chunk.map(() => '?').join(', ');
      db.prepare(
        `UPDATE imports SET resolved_file_id = NULL, resolved = 0
          WHERE resolved_file_id IN (SELECT id FROM files WHERE path IN (${placeholders}))`
      ).run(...chunk);
      db.prepare(`DELETE FROM files WHERE path IN (${placeholders})`).run(...chunk);
    }
  });
  prune(missing);
  return true;
}

function isExistingDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Reference-only sweep: re-extract occurrences for every walked file, leaving symbols, imports
 * and fingerprints untouched. Parsed symbols are mapped back to their stored ids by
 * `(name, startLine)`; both come from the same source, so files parsed this run and files the
 * hash cache skipped map identically. Resolution runs afterwards, as on every build.
 */
async function sweepReferences(
  db: Database.Database,
  files: ReadonlyArray<{ absPath: string; ext: string }>,
  absRoot: string,
  nameFilter: ReadonlySet<string>,
  truncatedBindingFiles: Set<string>
): Promise<string[]> {
  const truncated: string[] = [];
  const sizeCap = maxFileBytes(absRoot);
  const getFileByPath = db.prepare('SELECT id FROM files WHERE path = ?');
  const getSymbolsForFile = db.prepare(
    'SELECT id, name, start_line FROM symbols WHERE file_id = ? ORDER BY id'
  );

  for (const file of files) {
    const fileRow = getFileByPath.get(relative(absRoot, file.absPath)) as
      | { id: number }
      | undefined;
    if (!fileRow) continue;

    let content: string;
    try {
      if (statSync(file.absPath).size > sizeCap) continue;
      content = readFileSync(file.absPath, 'utf8');
    } catch {
      // Vanished between the walk and the sweep; the next build's prune removes it.
      continue;
    }

    const { symbols, references, referencesTruncated, bindings, bindingsTruncated, failed } =
      await parseFile(file.absPath, content, file.ext, { nameFilter });
    if (failed) continue;
    if (referencesTruncated) truncated.push(relative(absRoot, file.absPath));
    if (bindingsTruncated) truncatedBindingFiles.add(relative(absRoot, file.absPath));

    const byDeclaration = new Map<string, number>();
    for (const row of getSymbolsForFile.all(fileRow.id) as Array<{
      id: number;
      name: string;
      start_line: number;
    }>) {
      const key = symbolKey(row.name, row.start_line);
      if (!byDeclaration.has(key)) byDeclaration.set(key, row.id);
    }

    const spans: ReferenceSymbol[] = [];
    for (const symbol of symbols) {
      const id = byDeclaration.get(symbolKey(symbol.name, symbol.startLine));
      if (id === undefined) continue;
      spans.push({
        id,
        startLine: symbol.startLine,
        endLine: symbol.endLine,
        nameLine: symbol.nameLine,
        nameStartCol: symbol.nameStartCol,
      });
    }

    // Symbols are untouched by the sweep, so refresh the bindings explicitly: the
    // parse-order index maps back to the stored symbol ids exactly like `spans`.
    const ownerIds: Array<number | undefined> = symbols.map((symbol) =>
      byDeclaration.get(symbolKey(symbol.name, symbol.startLine))
    );
    // One transaction per file: a crash between the delete and the insert used to
    // leave the file with zero references permanently, because the completion
    // marker still claimed the sweep had run.
    const writeFileReferences = db.transaction(() => {
      deleteRefsForFile(db, fileRow.id);
      deleteLocalBindingsForFile(db, fileRow.id);
      insertLocalBindings(db, fileRow.id, bindings, ownerIds);
      insertReferences(db, fileRow.id, references, spans);
    });
    writeFileReferences();
  }
  return truncated;
}

/** Read a walked file, returning null when it vanished between the walk and the read:
 *  a deleted or rotated file must skip, not abort the whole index. */
function readWalkedFile(absPath: string): string | null {
  try {
    return readFileSync(absPath, 'utf8');
  } catch {
    return null;
  }
}

function symbolKey(name: string, startLine: number): string {
  return `${name}\u0000${startLine}`;
}

/** Whether a previous build completed reference extraction for the store. Tolerates a database
 *  old enough to lack the metadata table: treat it as never extracted. */
function hasReferencesMarker(db: Database.Database): boolean {
  try {
    return Boolean(
      db.prepare('SELECT value FROM metadata WHERE key = ?').get(REFERENCES_EXTRACTED_KEY)
    );
  } catch {
    return false;
  }
}

/** Record that reference extraction is complete. Best-effort: without a metadata table the next
 *  build simply decides to sweep again. */
function markReferencesExtracted(db: Database.Database): void {
  try {
    db.prepare('INSERT OR REPLACE INTO metadata (key, value) VALUES (?, ?)').run(
      REFERENCES_EXTRACTED_KEY,
      String(Date.now())
    );
  } catch {
    // nothing to mark
  }
}

/** Withdraw the completion marker, so an interrupted sweep is retried next build. */
function unmarkReferencesExtracted(db: Database.Database): void {
  try {
    db.prepare('DELETE FROM metadata WHERE key = ?').run(REFERENCES_EXTRACTED_KEY);
  } catch {
    // no metadata table: nothing was claimed
  }
}

/** Whether a populated store was written by a different build than this one. The `graph_format`
 *  marker carries the schema version and the time it was written; a missing/mismatched marker,
 *  or a file parsed after it, means some other binary wrote rows this parser cannot trust. */
function needsGraphFormatReparse(db: Database.Database): boolean {
  const files = db.prepare('SELECT COUNT(*) AS c FROM files').get() as { c: number };
  if (files.c === 0) return false;
  const marker = getGraphFormat(db);
  if (!marker || marker.version !== SCHEMA_VERSION) return true;
  const maxParsed = db.prepare('SELECT MAX(parsed_at) AS max FROM files').get() as {
    max: number | null;
  };
  return maxParsed.max !== null && maxParsed.max > marker.setAt;
}

/** Record the build that wrote the parsed rows. `setAt` is never older than any stored
 *  `parsed_at`, so this build's own files cannot make the next build re-parse. */
function markGraphFormat(db: Database.Database): void {
  const maxParsed = db.prepare('SELECT MAX(parsed_at) AS max FROM files').get() as {
    max: number | null;
  };
  setGraphFormat(db, Math.max(Date.now(), maxParsed.max ?? 0));
}


/** Drop reference rows whose name no file declares (call/heritage kinds are kept). */
function pruneUndeclaredReferences(db: Database.Database): void {
  const placeholders = CALL_REFERENCE_KINDS.map(() => '?').join(', ');
  db.prepare(
    `DELETE FROM symbol_refs
      WHERE kind NOT IN (${placeholders})
        AND name NOT IN (SELECT name FROM symbols)`
  ).run(...CALL_REFERENCE_KINDS);
}

function buildFileLevelEdges(db: Database.Database): void {
  db.exec('DELETE FROM edges');
  const importRows = db
    .prepare(
      `SELECT i.id, i.file_id, i.resolved_file_id
       FROM imports i
       WHERE i.resolved = 1 AND i.resolved_file_id IS NOT NULL`
    )
    .all() as { id: number; file_id: number; resolved_file_id: number }[];

  const insertEdge = db.prepare(
    `INSERT OR IGNORE INTO edges (from_symbol_id, to_symbol_id, kind) VALUES (?, ?, 'imports')`
  );
  // For each import, find one representative symbol in source file (first exported)
  // and link to all exported symbols in target file. Skip if no exports.
  const getFirstExported = db.prepare(
    `SELECT id FROM symbols WHERE file_id = ? AND exported = 1 ORDER BY id LIMIT 1`
  );
  // One edge per exported symbol of the target, bounded: a generated file with
  // tens of thousands of exports times its importers is M*N rows from a handful
  // of small files.
  const getExported = db.prepare(
    `SELECT id FROM symbols WHERE file_id = ? AND exported = 1 ORDER BY id LIMIT ?`
  );
  const MAX_EDGES_PER_IMPORT = 1000;

  const tx = db.transaction((rows: typeof importRows) => {
    for (const r of rows) {
      const from = getFirstExported.get(r.file_id) as { id: number } | undefined;
      if (!from) continue;
      const targets = getExported.all(r.resolved_file_id, MAX_EDGES_PER_IMPORT) as {
        id: number;
      }[];
      for (const t of targets) {
        if (t.id !== from.id) {
          insertEdge.run(from.id, t.id);
        }
      }
    }
  });
  tx(importRows);
}

function walk(
  root: string,
  ignore: ReadonlySet<string>
): Array<{ absPath: string; ext: string; mtime: number; size: number }> {
  // In a git work tree the file list comes from git itself: tracked plus untracked
  // files, minus everything .gitignore excludes. Nested ignore files, negations and
  // directory rules are then exactly git's semantics instead of a re-implementation.
  if (respectGitignore(root) && git(root, ['rev-parse', '--is-inside-work-tree']) === 'true') {
    const listed = gitRaw(root, ['ls-files', '-z', '-c', '-o', '--exclude-standard']);
    if (listed !== '') {
      const out: Array<{ absPath: string; ext: string; mtime: number; size: number }> = [];
      const seen = new Set<string>();
      for (const relPath of listed.split('\0')) {
        if (!relPath || seen.has(relPath)) continue;
        seen.add(relPath);
        const ext = extname(relPath);
        if (!SUPPORTED_EXTS.has(ext)) continue;
        const segments = relPath.split('/');
        if (segments.some((segment) => ignore.has(segment)) || ignore.has(relPath)) continue;
        const full = join(root, relPath);
        let st;
        try {
          // `lstatSync`, not `statSync`: git lists a committed symlink by path,
          // and stat follows it. A tracked `ln -s ../../outside.ts src/leak.ts`
          // must not be read, hashed and parsed — the filesystem walk already
          // drops symlinks for the same reason.
          if (lstatSync(full).isSymbolicLink()) continue;
          st = statSync(full);
        } catch {
          continue;
        }
        if (!st.isFile()) continue;
        out.push({
          absPath: full,
          ext,
          mtime: Math.floor(st.mtimeMs),
          size: st.size,
        });
      }
      return out;
    }
  }
  const out: Array<{ absPath: string; ext: string; mtime: number; size: number }> = [];
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop()!;
    for (const entry of readDirSafe(dir)) {
      const name = entry.name;
      // Both forms work: a bare directory name ("vendor") and a repo-relative path
      // ("src/vendor"). The second used to be accepted and then silently ignored, because only
      // the basename was compared — the config said one thing and the walk did another.
      if (ignore.has(name) || ignore.has(relative(root, join(dir, name)))) continue;
      const full = join(dir, name);
      if (entry.isDirectory) {
        stack.push(full);
        continue;
      }
      if (!entry.isFile) continue;
      let st;
      try {
        st = statSync(full);
      } catch {
        continue;
      }
      const ext = extname(name);
      if (SUPPORTED_EXTS.has(ext)) {
        out.push({
          absPath: full,
          ext,
          mtime: Math.floor(st.mtimeMs),
          size: st.size,
        });
      }
    }
  }
  return out;
}

function extname(name: string): string {
  const i = name.lastIndexOf('.');
  return i < 0 ? '' : name.slice(i);
}

function extToLang(ext: string): string {
  return langForExt(ext) ?? 'unknown';
}

// Extensions where SQL extraction is meaningful: code files that may embed SQL
// strings + .sql. Markdown/data/config files are excluded (their prose often
// contains SQL-like examples that would be false positives).
const SQL_EXTRACT_EXTS = new Set([
  '.sql', '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.py', '.java',
  '.c', '.cpp', '.hpp', '.cc', '.cxx', '.go', '.rs', '.php', '.rb', '.cs',
  '.swift', '.kt', '.kts', '.scala', '.sc', '.sh', '.bash', '.dart', '.lua',
  '.ex', '.exs', '.m', '.mm',
]);

function shouldExtractSql(ext: string): boolean {
  return SQL_EXTRACT_EXTS.has(ext.toLowerCase());
}

/** Extract `@req <id>` annotations from source comments/JSDoc, returning
 *  the 1-based line number each annotation sits on so the build can link it
 *  to the nearest following symbol declaration. The id is project-defined —
 *  accepts whatever token follows `@req` (REQ-01, R1, FOO-12, …) so this
 *  isn't coupled to one requirement-id scheme. */
export function extractReqAnnotations(content: string): { line: number; reqId: string }[] {
  const out: { line: number; reqId: string }[] = [];
  const lines = content.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line === undefined) continue;
    const re = /@req\s+([\w-]+)/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(line)) !== null) {
      const reqId = m[1];
      if (reqId) out.push({ line: i + 1, reqId });
    }
  }
  return out;
}