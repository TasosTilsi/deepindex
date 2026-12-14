import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { initDb, closeDb } from '../src/graph/db.js';

describe('schema v8/v9/v10/v11', () => {
  afterEach(() => closeDb());
  it('creates reference tables, symbol columns, checked_at, and the unique edge index', () => {
    const db = initDb(':memory:');
    expect((db.pragma('user_version', { simple: true }))).toBe(11);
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
      expect(migrated.pragma('user_version', { simple: true })).toBe(11);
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
});
