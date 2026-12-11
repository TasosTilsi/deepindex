import type Database from 'better-sqlite3';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { parseFile } from './parse.js';
import { isExternalSpecifier, resolveImport } from './resolve.js';
import { ignoredDirs } from './ignore.js';
import { readDirSafe } from './walk.js';
import {
  buildPackageIndex,
  fqnForSource,
  missesInPackageTree,
  isPackageLanguage,
} from './package-resolve.js';
import { rustMissesInCrate } from './rust-resolve.js';
import { goImportIsInModule, goModulePath } from './go-resolve.js';
import { REPARSE_REQUIRED_KEY } from './db.js';
import {
  buildReferenceEdges,
  deleteRefsForFile,
  insertReferences,
  resolveReferences,
  writeFingerprints,
} from './reference-graph.js';
import { extractSql } from '../parser/sql-extractor.js';
import { EXT_TO_LANG, langForExt } from '../parser/languages.js';

export interface BuildStats {
  fileCount: number;
  symbolCount: number;
  brokenImportCount: number;
  elapsedMs: number;
  /** Repo-relative paths whose content hash changed this run — the substrate
   *  for file-scoped re-embedding (D-26) and the HOOK-04 sessionStart chain. */
  changedFiles: string[];
}

export interface BuildOptions {
  force?: boolean;
}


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
  const start = Date.now();
  const absRoot = resolve(repoPath);
  const files = walk(absRoot, ignoredDirs(repoPath));

  const insertFile = db.prepare(
    `INSERT INTO files (path, hash, mtime, size, language, parsed_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(path) DO UPDATE SET
       hash = excluded.hash,
       mtime = excluded.mtime,
       size = excluded.size,
       language = excluded.language,
       parsed_at = excluded.parsed_at`
  );
  const insertSymbol = db.prepare(
    `INSERT INTO symbols (file_id, name, kind, start_line, end_line, exported, complexity, docstring)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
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
  if (reparseRequired) {
    console.error(
      'deepindex: the index schema changed — re-parsing every file once so stored classifications match the current code'
    );
  }
  const changedFiles: string[] = [];
  const needsParse: Array<{ relPath: string; fileId: number; content: string; absPath: string; ext: string }> = [];

  // First pass: insert/upsert all file rows so imports can resolve to them.
  for (const file of files) {
    const relPath = relative(absRoot, file.absPath);
    const content = readFileSync(file.absPath, 'utf8');
    const hash = createHash('sha256').update(content).digest('hex');

    if (isPackageLanguage(langForExt(file.ext))) {
      // Issue #5: the class map must cover EVERY Java file, including the unchanged
      // ones the hash-cache check below skips — otherwise an incremental run would lose
      // the classes of every file it did not re-parse. The content is already in hand.
      packageEntries.push({
        fqn: fqnForSource(relPath, content, langForExt(file.ext)),
        relPath,
      });
    }

    const existing = getFileHash.get(relPath) as { hash: string } | undefined;

    if (existing && existing.hash === hash && !opts.force && !reparseRequired) {
      continue;
    }

    const lang = extToLang(file.ext);
    insertFile.run(relPath, hash, file.mtime, file.size, lang, Date.now());
    const row = getFileByPath.get(relPath) as { id: number } | undefined;
    if (!row) continue;
    needsParse.push({ relPath, fileId: row.id, content, absPath: file.absPath, ext: file.ext });
    changedFiles.push(relPath);
    fileCount++;
  }

  // Deterministic map: the walk is a LIFO stack over readdir order, so without this
  // sort the duplicate-FQN rule would depend on the filesystem.
  packageEntries.sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0));
  const packageIndex = buildPackageIndex(packageEntries);
  // Read once: a Go import that names a package inside this module and leads nowhere is a dangling
  // reference, not a dependency, and the module path is what tells the two apart.
  const goModule = goModulePath(absRoot);

  // Second pass: parse + extract symbols/imports. All file rows exist now.
  // Names already in the store, plus names discovered as this batch parses, keep plain
  // type/reference occurrences. Calls, constructions and heritage are kept regardless
  // (see `NON_FILTERABLE_KINDS` in parse.ts), so incremental builds retain callers of
  // symbols in files this run did not re-parse.
  const nameFilter = new Set<string>(
    (db.prepare('SELECT name FROM symbols').all() as { name: string }[]).map((r) => r.name)
  );
  for (const { relPath, fileId, content, absPath, ext } of needsParse) {
    // Occurrences with a NULL enclosing symbol do not cascade when symbols are deleted.
    deleteRefsForFile(db, fileId);
    deleteSymbolsForFile.run(fileId);
    deleteImportsForFile.run(fileId);
    // CASCADE only fires when the file row is removed, not on re-parse, so
    // stale sql_queries/query_tables rows would accumulate across rebuilds.
    deleteQueriesForFile.run(fileId);

    const { symbols, imports, references } = await parseFile(absPath, content, ext, { nameFilter });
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
        fileId, s.name, s.kind, s.startLine, s.endLine, s.exported ? 1 : 0, s.complexity, s.docstring ?? '',
      );
      insertedSymbols.push({
        id: Number(info.lastInsertRowid),
        startLine: s.startLine,
        endLine: s.endLine,
        nameLine: s.nameLine,
        nameStartCol: s.nameStartCol,
      });
      symbolCount++;
      nameFilter.add(s.name);
    }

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
        } else {
          // Resolved to a path the walk did not index: we cannot link it, so it counts
          // as broken rather than silently disappearing.
          insertImport.run(fileId, imp.source, null, 0, 0);
          brokenImportCount++;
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
          brokenImportCount++;
          continue;
        }
        // No in-repo target exists by definition. Recorded as resolved AND flagged
        // external so nothing downstream reads it as a broken import (issue #8). Its
        // resolved_file_id stays NULL, which is what every edge consumer filters on.
        insertImport.run(fileId, imp.source, null, 1, 1);
        continue;
      }

      insertImport.run(fileId, imp.source, null, 0, 0);
      brokenImportCount++;
    }

    // Persist occurrences unresolved; a later pass resolves targets and call edges.
    insertReferences(db, fileId, references, insertedSymbols);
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
  }

  // Build edges: for each import that resolved, link source file's first symbol
  // to each exported symbol of target file. Cheap approximation of symbol-level
  // import resolution; enough for BFS.
  buildFileLevelEdges(db);
  // Resolution runs over every stored ref, not only the files parsed this run: an
  // unchanged caller must pick up a symbol added later. It runs after the import-edge
  // pass because that pass clears the edge table.
  resolveReferences(db);
  buildReferenceEdges(db);

  if (reparseRequired) {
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
  };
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
  const getExported = db.prepare(
    `SELECT id FROM symbols WHERE file_id = ? AND exported = 1`
  );

  const tx = db.transaction((rows: typeof importRows) => {
    for (const r of rows) {
      const from = getFirstExported.get(r.file_id) as { id: number } | undefined;
      if (!from) continue;
      const targets = getExported.all(r.resolved_file_id) as { id: number }[];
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