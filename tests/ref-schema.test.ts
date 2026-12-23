import { describe, it, expect, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { initDb, closeDb, StoreVersionError } from '../src/graph/db.js';

const OLD_LOCAL_BINDINGS_DDL = `
CREATE TABLE local_bindings (
  id         INTEGER PRIMARY KEY,
  symbol_id  INTEGER NOT NULL REFERENCES symbols(id) ON DELETE CASCADE,
  name       TEXT NOT NULL,
  start_line INTEGER NOT NULL,
  end_line   INTEGER NOT NULL
);
`;

/** Rewinds a v12 store to the given older version, removing what that version did not have. */
function ageStore(db: ReturnType<typeof initDb>, version: number): void {
  if (version < 8) {
    db.exec('DROP INDEX IF EXISTS idx_edges_unique');
    db.exec('DROP TABLE IF EXISTS symbol_refs');
    db.exec('DROP TABLE IF EXISTS symbol_fingerprints');
  }
  db.exec('DROP TABLE IF EXISTS local_bindings');
  db.exec('DROP TABLE IF EXISTS import_bindings');
  if (version < 10) {
    db.exec('ALTER TABLE symbols DROP COLUMN start_col');
    db.exec('ALTER TABLE symbols DROP COLUMN end_col');
  }
  if (version >= 9) {
    // A pre-v12 store has the old symbol-owned shape; v12 must drop it and rebuild.
    db.exec(OLD_LOCAL_BINDINGS_DDL);
    db.prepare("INSERT INTO files (path, hash, mtime, size) VALUES ('a.ts','h',1,1)").run();
    const fileId = (db.prepare('SELECT id FROM files').get() as { id: number }).id;
    const symbolId = Number(
      db
        .prepare(
          "INSERT INTO symbols (file_id, name, kind, start_line, end_line, exported) VALUES (?, 'owned', 'function', 0, 1, 1)"
        )
        .run(fileId).lastInsertRowid
    );
    db.prepare(
      'INSERT INTO local_bindings (symbol_id, name, start_line, end_line) VALUES (?, ?, 0, 0)'
    ).run(symbolId, 'local');
  }
  db.pragma(`user_version = ${version}`);
}

describe('schema v8/v9/v10/v11/v12', () => {
  afterEach(() => closeDb());
  it('creates reference tables, symbol columns, checked_at, the unique edge index and v12 bindings', () => {
    const db = initDb(':memory:');
    expect((db.pragma('user_version', { simple: true }))).toBe(12);
    const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[])
      .map((r) => r.name);
    expect(tables).toContain('symbol_refs');
    expect(tables).toContain('symbol_fingerprints');
    const fileCols = db.pragma('table_info(files)') as { name: string }[];
    expect(fileCols.some((c) => c.name === 'checked_at')).toBe(true);
    const symbolCols = db.pragma('table_info(symbols)') as { name: string }[];
    expect(symbolCols.some((c) => c.name === 'start_col')).toBe(true);
    expect(symbolCols.some((c) => c.name === 'end_col')).toBe(true);
    const indexes = db.prepare("SELECT name FROM sqlite_master WHERE type='index'").all() as { name: string }[];
    expect(indexes.some((i) => i.name === 'idx_edges_unique')).toBe(true);

    // v12: file-owned bindings with nullable symbol ownership and end-exclusive scope spans.
    const bindingCols = db.pragma('table_info(local_bindings)') as {
      name: string;
      notnull: number;
    }[];
    expect(bindingCols.map((c) => c.name)).toEqual(
      expect.arrayContaining([
        'id',
        'file_id',
        'symbol_id',
        'name',
        'start_line',
        'start_col',
        'end_line',
        'end_col',
        'scope_start_line',
        'scope_start_col',
        'scope_end_line',
        'scope_end_col',
      ])
    );
    expect(bindingCols.find((c) => c.name === 'file_id')?.notnull).toBe(1);
    expect(bindingCols.find((c) => c.name === 'symbol_id')?.notnull).toBe(0);
    expect(indexes.map((i) => i.name)).toEqual(
      expect.arrayContaining(['idx_local_bindings_file_name', 'idx_local_bindings_symbol'])
    );
  });

  it('keeps one edge when the same idempotent write runs twice', () => {
    const db = initDb(':memory:');
    db.prepare("INSERT INTO files (path, hash, mtime, size) VALUES ('a.ts','h',1,1)").run();
    const fileId = (db.prepare('SELECT id FROM files').get() as { id: number }).id;
    const from = db
      .prepare("INSERT INTO symbols (file_id, name, kind, start_line, end_line, exported) VALUES (?, 'from', 'function', 1, 2, 1)")
      .run(fileId);
    const to = db
      .prepare("INSERT INTO symbols (file_id, name, kind, start_line, end_line, exported) VALUES (?, 'to', 'function', 3, 4, 1)")
      .run(fileId);
    const insert = db.prepare(
      "INSERT OR IGNORE INTO edges (from_symbol_id, to_symbol_id, kind) VALUES (?, ?, 'imports')"
    );
    insert.run(Number(from.lastInsertRowid), Number(to.lastInsertRowid));
    insert.run(Number(from.lastInsertRowid), Number(to.lastInsertRowid));
    expect((db.prepare('SELECT COUNT(*) c FROM edges').get() as { c: number }).c).toBe(1);
  });

  it('migrates a v7 store with duplicate edges and recreates the v8 schema', () => {
    const dir = mkdtempSync(join(tmpdir(), 'deepindex-ref-schema-'));
    const dbPath = join(dir, 'test.db');
    try {
      // Build a store, then age it to v7: no v8 tables/index, but keep files/symbols/edges.
      const oldDb = initDb(dbPath);
      oldDb.exec('DROP INDEX idx_edges_unique');
      oldDb.exec('DROP TABLE symbol_refs');
      oldDb.exec('DROP TABLE symbol_fingerprints');
      oldDb.prepare("INSERT INTO files (path, hash, mtime, size) VALUES ('a.ts','h',1,1)").run();
      const fileId = (oldDb.prepare('SELECT id FROM files').get() as { id: number }).id;
      const from = oldDb
        .prepare("INSERT INTO symbols (file_id, name, kind, start_line, end_line, exported) VALUES (?, 'from', 'function', 1, 2, 1)")
        .run(fileId);
      const to = oldDb
        .prepare("INSERT INTO symbols (file_id, name, kind, start_line, end_line, exported) VALUES (?, 'to', 'function', 3, 4, 1)")
        .run(fileId);
      // Pre-v8 writers did not dedupe: the same triple can appear twice.
      const insertEdge = oldDb.prepare(
        "INSERT INTO edges (from_symbol_id, to_symbol_id, kind) VALUES (?, ?, 'imports')"
      );
      insertEdge.run(Number(from.lastInsertRowid), Number(to.lastInsertRowid));
      insertEdge.run(Number(from.lastInsertRowid), Number(to.lastInsertRowid));
      expect((oldDb.prepare('SELECT COUNT(*) c FROM edges').get() as { c: number }).c).toBe(2);
      oldDb.pragma('user_version = 7');
      closeDb();

      // Reopening runs the v8 migration: it must not fail on the duplicate, must collapse it,
      // must install the unique index, and must advance the version.
      const migrated = initDb(dbPath);
      expect((migrated.prepare('SELECT COUNT(*) c FROM edges').get() as { c: number }).c).toBe(1);
      const indexes = migrated
        .prepare("SELECT name FROM sqlite_master WHERE type='index'")
        .all() as { name: string }[];
      expect(indexes.some((i) => i.name === 'idx_edges_unique')).toBe(true);
      expect(migrated.pragma('user_version', { simple: true })).toBe(12);
    } finally {
      closeDb();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each([7, 8, 9, 10, 11])('migrates a v%s store to the v12 binding shape', (version) => {
    const dir = mkdtempSync(join(tmpdir(), 'deepindex-ref-schema-'));
    const dbPath = join(dir, 'test.db');
    try {
      const db = initDb(dbPath);
      ageStore(db, version);
      closeDb();

      const migrated = initDb(dbPath);
      expect(migrated.pragma('user_version', { simple: true })).toBe(12);
      const cols = (migrated.pragma('table_info(local_bindings)') as { name: string }[]).map(
        (column) => column.name
      );
      expect(cols).toEqual(
        expect.arrayContaining([
          'file_id',
          'symbol_id',
          'start_col',
          'end_col',
          'scope_start_line',
          'scope_start_col',
          'scope_end_line',
          'scope_end_col',
        ])
      );
      // The v12 DDL drops the old table, so no pre-v12 row survives the rebuild.
      expect(
        (migrated.prepare('SELECT COUNT(*) AS c FROM local_bindings').get() as { c: number }).c
      ).toBe(0);

      // Idempotent: reopening a current store runs no DDL and creates no duplicate columns.
      closeDb();
      const reopened = initDb(dbPath);
      const reopenedCols = (
        reopened.pragma('table_info(local_bindings)') as { name: string }[]
      ).map((column) => column.name);
      expect(reopenedCols.filter((name) => name === 'file_id')).toHaveLength(1);
      expect(reopened.pragma('user_version', { simple: true })).toBe(12);
    } finally {
      closeDb();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses a store newer than this binary before touching the file or running DDL', () => {
    const dir = mkdtempSync(join(tmpdir(), 'deepindex-ref-schema-'));
    const dbPath = join(dir, 'test.db');
    try {
      const db = initDb(dbPath);
      db.exec('DROP TABLE IF EXISTS local_bindings');
      // Rollback journal: opening the store used to flip it to WAL (a write) before the guard.
      db.pragma('journal_mode = DELETE');
      db.pragma('user_version = 13');
      closeDb();

      const before = readFileSync(dbPath);
      const mtimeBefore = statSync(dbPath).mtimeMs;
      expect(() => initDb(dbPath)).toThrow(StoreVersionError);
      // The guard reads user_version first, so neither the WAL pragma nor the v12 DDL
      // touched the file.
      expect(readFileSync(dbPath).equals(before)).toBe(true);
      expect(statSync(dbPath).mtimeMs).toBe(mtimeBefore);

      // The dropped table was not recreated either.
      const raw = new Database(dbPath, { readonly: true });
      const tables = raw
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'local_bindings'")
        .all();
      expect(tables).toHaveLength(0);
      raw.close();
    } finally {
      closeDb();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('serializes migrations so a second open does not drop rows the first wrote', () => {
    const dir = mkdtempSync(join(tmpdir(), 'deepindex-ref-schema-'));
    const dbPath = join(dir, 'test.db');
    try {
      const first = initDb(dbPath);
      // Simulate a store that predates v12. The next open runs the v12 DROP + CREATE.
      first.pragma('user_version = 11');
      closeDb();

      const migrated = initDb(dbPath);
      expect(migrated.pragma('user_version', { simple: true })).toBe(12);
      migrated
        .prepare("INSERT INTO files (path, hash, mtime, size) VALUES ('a.ts', 'h', 1, 1)")
        .run();
      const fileId = (migrated.prepare('SELECT id FROM files').get() as { id: number }).id;
      migrated
        .prepare(
          `INSERT INTO local_bindings
             (file_id, symbol_id, name, start_line, start_col, end_line, end_col,
              scope_start_line, scope_start_col, scope_end_line, scope_end_col)
           VALUES (?, NULL, 'p', 0, 0, 0, 1, 0, 0, 2, 0)`
        )
        .run(fileId);

      // A second connection opening the now-v12 store must skip the v12 DDL and keep the row.
      const second = initDb(dbPath);
      expect(second.pragma('user_version', { simple: true })).toBe(12);
      expect(
        (second.prepare('SELECT COUNT(*) AS c FROM local_bindings').get() as { c: number }).c
      ).toBe(1);

      migrated.close();
      second.close();
    } finally {
      closeDb();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('cascades refs when a file is deleted', () => {
    const db = initDb(':memory:');
    db.prepare("INSERT INTO files (path, hash, mtime, size) VALUES ('a.ts','h',1,1)").run();
    const fileId = (db.prepare('SELECT id FROM files').get() as { id: number }).id;
    db.prepare("INSERT INTO symbol_refs (file_id,name,kind,start_line,start_col,end_line,end_col,confidence) VALUES (?,?,?,?,?,?,?,?)")
      .run(fileId, 'x', 'call', 1, 0, 1, 1, 'unresolved');
    db.prepare('DELETE FROM files WHERE id = ?').run(fileId);
    expect((db.prepare('SELECT COUNT(*) c FROM symbol_refs').get() as { c: number }).c).toBe(0);
  });

  it('cascades local bindings by file, with or without an owning symbol', () => {
    const db = initDb(':memory:');
    db.prepare("INSERT INTO files (path, hash, mtime, size) VALUES ('a.ts','h',1,1)").run();
    const fileId = (db.prepare('SELECT id FROM files').get() as { id: number }).id;
    const insert = db.prepare(
      `INSERT INTO local_bindings
         (file_id, symbol_id, name, start_line, start_col, end_line, end_col,
          scope_start_line, scope_start_col, scope_end_line, scope_end_col)
       VALUES (?, NULL, 'p', 0, 0, 0, 3, 0, 0, 5, 1)`
    );
    insert.run(fileId);
    expect((db.prepare('SELECT COUNT(*) c FROM local_bindings').get() as { c: number }).c).toBe(1);
    db.prepare('DELETE FROM files WHERE id = ?').run(fileId);
    expect((db.prepare('SELECT COUNT(*) c FROM local_bindings').get() as { c: number }).c).toBe(0);
  });
});
