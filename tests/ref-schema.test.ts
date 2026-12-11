import { describe, it, expect, afterEach } from 'vitest';
import { initDb, closeDb } from '../src/graph/db.js';

describe('schema v8', () => {
  afterEach(() => closeDb());
  it('creates reference tables, checked_at, and the unique edge index', () => {
    const db = initDb(':memory:');
    expect((db.pragma('user_version', { simple: true }))).toBe(8);
    const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[])
      .map((r) => r.name);
    expect(tables).toContain('symbol_refs');
    expect(tables).toContain('symbol_fingerprints');
    const fileCols = db.pragma('table_info(files)') as { name: string }[];
    expect(fileCols.some((c) => c.name === 'checked_at')).toBe(true);
    const indexes = db.prepare("SELECT name FROM sqlite_master WHERE type='index'").all() as { name: string }[];
    expect(indexes.some((i) => i.name === 'idx_edges_unique')).toBe(true);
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
