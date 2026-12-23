// Test helper: a synthetic, schema-v8 database for reference-graph and code-intelligence tests.
// Later tasks import these builders instead of repeating raw INSERTs, so the fixtures stay
// deterministic and every column the query/analysis APIs read is populated consistently.

import type Database from 'better-sqlite3';
import { initDb } from '../../src/graph/db.js';

/** Create an empty in-memory database at the current schema version. */
export function makeRefDb(): Database.Database {
  return initDb(':memory:');
}

/** Insert a file row and return its id. */
export function addFile(db: Database.Database, path: string): number {
  const info = db
    .prepare('INSERT INTO files (path, hash, mtime, size) VALUES (?, ?, ?, ?)')
    .run(path, `hash:${path}`, 1, 1);
  return Number(info.lastInsertRowid);
}

/** Insert a symbol row and return its id. Exported by default. */
export function addSymbol(
  db: Database.Database,
  fileId: number,
  name: string,
  opts: { kind?: string; startLine?: number; endLine?: number; exported?: boolean } = {}
): number {
  const info = db
    .prepare(
      `INSERT INTO symbols (file_id, name, kind, start_line, end_line, exported)
       VALUES (?, ?, ?, ?, ?, ?)`
    )
    .run(
      fileId,
      name,
      opts.kind ?? 'function',
      opts.startLine ?? 1,
      opts.endLine ?? 2,
      opts.exported === false ? 0 : 1
    );
  return Number(info.lastInsertRowid);
}

/** Insert an import row. `resolved` defaults to whether a target file was supplied. */
export function addImport(
  db: Database.Database,
  fileId: number,
  targetFileId: number | null,
  opts: { resolved?: boolean; external?: boolean } = {}
): void {
  const resolved = opts.resolved ?? targetFileId !== null;
  db.prepare(
    `INSERT INTO imports (file_id, source, resolved_file_id, resolved, external)
     VALUES (?, ?, ?, ?, ?)`
  ).run(
    fileId,
    targetFileId === null ? `unresolved:${fileId}` : `./file-${targetFileId}`,
    targetFileId,
    resolved ? 1 : 0,
    opts.external ? 1 : 0
  );
}

/** Insert a raw symbol occurrence. Unresolved unless a target symbol is supplied. */
export function addRef(
  db: Database.Database,
  fileId: number,
  targetSymbolId: number | null,
  opts: {
    name: string;
    kind?: string;
    fromSymbolId?: number | null;
    confidence?: string;
    line?: number;
    receiver?: string | null;
  }
): void {
  const line = opts.line ?? 1;
  db.prepare(
    `INSERT INTO symbol_refs
       (file_id, from_symbol_id, name, kind, start_line, start_col, end_line, end_col,
        receiver, target_symbol_id, confidence)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    fileId,
    opts.fromSymbolId ?? null,
    opts.name,
    opts.kind ?? 'call',
    line,
    0,
    line,
    opts.name.length,
    opts.receiver ?? null,
    targetSymbolId,
    opts.confidence ?? (targetSymbolId === null ? 'unresolved' : 'exact')
  );
}

/** Insert a symbol-level edge, ignoring the duplicate the unique index would reject. */
export function addEdge(
  db: Database.Database,
  fromSymbolId: number,
  toSymbolId: number,
  kind: 'imports' | 'calls' | 'extends' | 'implements'
): void {
  db.prepare(
    'INSERT OR IGNORE INTO edges (from_symbol_id, to_symbol_id, kind) VALUES (?, ?, ?)'
  ).run(fromSymbolId, toSymbolId, kind);
}

/** Insert (or reuse) a commit and link it to a file. */
export function addCommitFile(
  db: Database.Database,
  sha: string,
  fileId: number,
  date: string
): void {
  db.prepare(
    `INSERT OR IGNORE INTO commits (sha, message, author, author_date, committer_date)
     VALUES (?, ?, ?, ?, ?)`
  ).run(sha, `commit ${sha}`, 'test', date, date);
  db.prepare(
    'INSERT OR IGNORE INTO commit_files (commit_sha, file_id) VALUES (?, ?)'
  ).run(sha, fileId);
}
