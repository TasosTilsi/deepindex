import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { initDb, closeDb } from '../src/graph/db.js';
import { buildGraph } from '../src/graph/build.js';
import { simhash } from '../src/graph/reference-graph.js';
import type Database from 'better-sqlite3';

const A_SOURCE = [
  'export function helper(x: number) { return x + 1; }',
  'helper(9);',
  'export function caller() { extern(1); return helper(1); }',
].join('\n');

const B_SOURCE = [
  "import { helper } from './a.js';",
  'export function useHelper() { return helper(2); }',
].join('\n');

// Two same-line attribution traps: a class and its method share one row, and two
// sibling functions share one row. The occurrence must go to the innermost symbol.
const C_SOURCE = [
  'export class K { inner() { return helper(3); } }',
  'export function first() { return helper(4); } export function second() { return other(5); }',
].join('\n');

describe('reference persistence (task 1.3)', () => {
  let db: Database.Database;
  let tmpDir: string;
  let repoDir: string;
  let aPath: string;
  let bPath: string;

  const fileId = (path: string): number => {
    const row = db.prepare('SELECT id FROM files WHERE path = ?').get(path) as
      | { id: number }
      | undefined;
    expect(row).toBeDefined();
    return row!.id;
  };

  const symbolIdIn = (path: string, name: string): number => {
    const row = db
      .prepare('SELECT id FROM symbols WHERE file_id = ? AND name = ?')
      .get(fileId(path), name) as { id: number } | undefined;
    expect(row).toBeDefined();
    return row!.id;
  };

  const refOwnerIn = (path: string, name: string, line: number): number | null => {
    const rows = db
      .prepare(
        `SELECT from_symbol_id FROM symbol_refs
          WHERE file_id = ? AND name = ? AND start_line = ?`
      )
      .all(fileId(path), name, line) as Array<{ from_symbol_id: number | null }>;
    expect(rows).toHaveLength(1);
    return rows[0]!.from_symbol_id;
  };

  beforeAll(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), 'deepindex-refs-'));
    repoDir = join(tmpDir, 'repo');
    mkdirSync(repoDir, { recursive: true });
    aPath = join(repoDir, 'a.ts');
    bPath = join(repoDir, 'b.ts');
    writeFileSync(aPath, A_SOURCE);
    writeFileSync(bPath, B_SOURCE);
    writeFileSync(join(repoDir, 'c.ts'), C_SOURCE);

    db = initDb(join(tmpDir, 'test.db'));
    await buildGraph(db, repoDir);
  });

  afterAll(() => {
    closeDb();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('persists a call occurrence attributed to its enclosing symbol and resolves it', () => {
    const aid = fileId('a.ts');
    const caller = db
      .prepare("SELECT id FROM symbols WHERE file_id = ? AND name = 'caller'")
      .get(aid) as { id: number };
    const helper = db
      .prepare("SELECT id FROM symbols WHERE file_id = ? AND name = 'helper'")
      .get(aid) as { id: number };
    const rows = db
      .prepare(
        `SELECT name, kind, from_symbol_id, confidence, start_line, start_col, target_symbol_id
           FROM symbol_refs
          WHERE file_id = ? AND name = 'helper' AND kind = 'call'
            AND from_symbol_id IS NOT NULL`
      )
      .all(aid) as Array<{
      name: string;
      kind: string;
      from_symbol_id: number | null;
      confidence: string;
      start_line: number | null;
      start_col: number | null;
      target_symbol_id: number | null;
    }>;

    expect(rows).toHaveLength(1);
    const row = rows[0]!;
    expect(row.from_symbol_id).toBe(caller.id);
    // Task 1.4 resolves the same-file definition.
    expect(row.confidence).toBe('exact');
    expect(row.start_line).not.toBeNull();
    expect(row.start_col).not.toBeNull();
    expect(row.target_symbol_id).toBe(helper.id);
  });

  it('attributes a one-line nested call to the method, not its class', () => {
    // `class K { inner() { helper(3) } }` on one row: the method, not the class.
    const classId = symbolIdIn('c.ts', 'K');
    const methodId = symbolIdIn('c.ts', 'inner');
    expect(refOwnerIn('c.ts', 'helper', 1)).toBe(methodId);
    expect(refOwnerIn('c.ts', 'helper', 1)).not.toBe(classId);
  });

  it('attributes one-line sibling calls to their own functions', () => {
    // `first` and `second` share one row: each call goes to its own function.
    const firstId = symbolIdIn('c.ts', 'first');
    const secondId = symbolIdIn('c.ts', 'second');
    expect(refOwnerIn('c.ts', 'helper', 2)).toBe(firstId);
    expect(refOwnerIn('c.ts', 'other', 2)).toBe(secondId);
  });

  it('does not persist the declaration name of helper as a reference', () => {
    const aid = fileId('a.ts');
    const declarationLine = 1;
    const declarationCol = A_SOURCE.split('\n')[0]!.indexOf('helper');
    const count = db
      .prepare(
        `SELECT COUNT(*) AS c FROM symbol_refs
          WHERE file_id = ? AND name = 'helper' AND start_line = ? AND start_col = ?`
      )
      .get(aid, declarationLine, declarationCol) as { c: number };
    expect(count.c).toBe(0);
  });

  it('writes one fingerprint per symbol with a non-empty body', () => {
    const missing = db
      .prepare(
        `SELECT s.id FROM symbols s
           LEFT JOIN symbol_fingerprints f ON f.symbol_id = s.id
          WHERE f.symbol_id IS NULL`
      )
      .all() as Array<{ id: number }>;
    expect(missing).toEqual([]);

    const rows = db
      .prepare('SELECT hash, token_count FROM symbol_fingerprints')
      .all() as Array<{ hash: string; token_count: number }>;
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      expect(row.token_count).toBeGreaterThan(0);
      expect(row.hash).toMatch(/^[0-9a-f]{16}$/);
    }
  });

  it('simhash is deterministic and identifier-name invariant', () => {
    const base = simhash(['a', '+', 'b']);
    expect(simhash(['a', '+', 'b'])).toBe(base);
    expect(simhash(['x', '+', 'y'])).toBe(base);
    // Identifiers normalize to I, numeric literals to L — structure still matters.
    expect(simhash(['a', '+', '1'])).not.toBe(base);
    expect(base).toMatch(/^[0-9a-f]{16}$/);
  });

  it('persists calls to names that are not in the symbol table', () => {
    const aid = fileId('a.ts');
    const rows = db
      .prepare(
        `SELECT target_symbol_id, confidence FROM symbol_refs
          WHERE file_id = ? AND name = 'extern' AND kind = 'call'`
      )
      .all(aid) as Array<{ target_symbol_id: number | null; confidence: string }>;
    expect(rows).toHaveLength(1);
    expect(rows[0]!.target_symbol_id).toBeNull();
    expect(rows[0]!.confidence).toBe('unresolved');
  });

  it('replaces a changed file\'s refs without stale rows or duplicates', async () => {
    const aid = fileId('a.ts');
    const bid = fileId('b.ts');

    // `helper(9);` at file scope has no enclosing symbol: its from_symbol_id is NULL,
    // so deleting the file's symbols cannot cascade it away. Only deleteRefsForFile can.
    const topLevelBefore = db
      .prepare(
        `SELECT id FROM symbol_refs
          WHERE file_id = ? AND name = 'helper' AND from_symbol_id IS NULL`
      )
      .all(aid) as Array<{ id: number }>;
    expect(topLevelBefore).toHaveLength(1);

    writeFileSync(
      aPath,
      [
        'export function helper(x: number) { return x + 1; }',
        'export function caller() { return 42; }',
      ].join('\n')
    );
    await buildGraph(db, repoDir);

    expect(fileId('a.ts')).toBe(aid);
    const staleTopLevel = db
      .prepare(
        `SELECT COUNT(*) AS c FROM symbol_refs
          WHERE file_id = ? AND name = 'helper' AND from_symbol_id IS NULL`
      )
      .get(aid) as { c: number };
    expect(staleTopLevel.c).toBe(0);

    const stale = db
      .prepare("SELECT COUNT(*) AS c FROM symbol_refs WHERE file_id = ? AND name IN ('helper','extern')")
      .get(aid) as { c: number };
    expect(stale.c).toBe(0);

    const bRefs = db
      .prepare("SELECT COUNT(*) AS c FROM symbol_refs WHERE file_id = ? AND name = 'helper'")
      .get(bid) as { c: number };
    expect(bRefs.c).toBe(1);

    const duplicates = db
      .prepare(
        `SELECT COUNT(*) AS c FROM (
           SELECT file_id, name, start_line, start_col
             FROM symbol_refs
            GROUP BY file_id, name, start_line, start_col
           HAVING COUNT(*) > 1
         )`
      )
      .get() as { c: number };
    expect(duplicates.c).toBe(0);
  });
});
