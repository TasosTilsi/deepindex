import { describe, it, expect, afterEach, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { initDb } from '../src/graph/db.js';
import { buildGraph } from '../src/graph/build.js';
import type Database from 'better-sqlite3';

interface Repo {
  dir: string;
  dbPath: string;
  db: Database.Database;
  write(relPath: string, source: string): void;
  remove(relPath: string): void;
}

let cleanup: Array<() => void> = [];

afterEach(() => {
  for (const fn of cleanup.splice(0)) fn();
});

function makeRepo(initial: Record<string, string>): Repo {
  const dir = mkdtempSync(join(tmpdir(), 'deepindex-prune-'));
  const dbPath = join(dir, '.deepindex.db');
  const repo: Repo = {
    dir,
    dbPath,
    db: initDb(dbPath),
    write(relPath, source) {
      const full = join(dir, relPath);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, source);
    },
    remove(relPath) {
      rmSync(join(dir, relPath), { force: true });
    },
  };
  cleanup.push(() => {
    try {
      repo.db.close();
    } catch {
      // already closed by an upgrade test
    }
    rmSync(dir, { recursive: true, force: true });
  });
  for (const [relPath, source] of Object.entries(initial)) repo.write(relPath, source);
  return repo;
}

function count(db: Database.Database, sql: string, ...params: unknown[]): number {
  return (db.prepare(sql).get(...params) as { c: number }).c;
}

describe('incremental integrity and deleted-file pruning (task 1.5)', () => {
  it('prunes every row for a file removed from the walk, via CASCADE', async () => {
    const repo = makeRepo({
      'a.ts': 'export function helper() { return 1; }\n',
      'b.ts': [
        "import { helper } from './a.js';",
        'export function useHelper() { return helper(); }',
      ].join('\n'),
    });
    await buildGraph(repo.db, repo.dir);

    const bFile = repo.db.prepare("SELECT id FROM files WHERE path = 'b.ts'").get() as
      | { id: number }
      | undefined;
    expect(bFile).toBeDefined();
    const bFileId = bFile!.id;
    const bSymbolIds = (
      repo.db.prepare('SELECT id FROM symbols WHERE file_id = ?').all(bFileId) as Array<{
        id: number;
      }>
    ).map((row) => row.id);
    expect(bSymbolIds.length).toBeGreaterThan(0);
    expect(
      count(repo.db, 'SELECT COUNT(*) AS c FROM imports WHERE file_id = ?', bFileId)
    ).toBeGreaterThan(0);
    expect(
      count(repo.db, 'SELECT COUNT(*) AS c FROM symbol_refs WHERE file_id = ?', bFileId)
    ).toBeGreaterThan(0);
    const symbolPlaceholders = bSymbolIds.map(() => '?').join(',');
    expect(
      count(
        repo.db,
        `SELECT COUNT(*) AS c FROM symbol_fingerprints WHERE symbol_id IN (${symbolPlaceholders})`,
        ...bSymbolIds
      )
    ).toBeGreaterThan(0);

    repo.remove('b.ts');
    await buildGraph(repo.db, repo.dir);

    expect(count(repo.db, "SELECT COUNT(*) AS c FROM files WHERE path = 'b.ts'")).toBe(0);
    expect(count(repo.db, 'SELECT COUNT(*) AS c FROM symbols WHERE file_id = ?', bFileId)).toBe(0);
    expect(count(repo.db, 'SELECT COUNT(*) AS c FROM imports WHERE file_id = ?', bFileId)).toBe(0);
    expect(count(repo.db, 'SELECT COUNT(*) AS c FROM symbol_refs WHERE file_id = ?', bFileId)).toBe(0);
    expect(
      count(
        repo.db,
        `SELECT COUNT(*) AS c FROM symbol_fingerprints WHERE symbol_id IN (${symbolPlaceholders})`,
        ...bSymbolIds
      )
    ).toBe(0);
    // The surviving file is untouched.
    expect(count(repo.db, "SELECT COUNT(*) AS c FROM files WHERE path = 'a.ts'")).toBe(1);
  });

  it('prunes a file still targeted by a surviving import, breaking that import', async () => {
    const repo = makeRepo({
      'a.ts': "import { b } from './b.js';\nexport function use() { return b(); }\n",
      'b.ts': 'export function b() { return 1; }\n',
    });
    await buildGraph(repo.db, repo.dir);

    const bId = (
      repo.db.prepare("SELECT id FROM files WHERE path = 'b.ts'").get() as { id: number }
    ).id;
    expect(
      count(repo.db, 'SELECT COUNT(*) AS c FROM imports WHERE resolved_file_id = ?', bId)
    ).toBe(1);

    repo.remove('b.ts');
    // `imports.resolved_file_id` has no ON DELETE action: pruning must clear it first or
    // SQLite aborts the delete with a FOREIGN KEY constraint failure.
    await expect(buildGraph(repo.db, repo.dir)).resolves.toBeDefined();

    expect(count(repo.db, "SELECT COUNT(*) AS c FROM files WHERE path = 'b.ts'")).toBe(0);
    const survivingImport = repo.db
      .prepare(
        `SELECT i.resolved, i.resolved_file_id, i.external
           FROM imports i JOIN files f ON f.id = i.file_id
          WHERE f.path = 'a.ts' AND i.source = './b.js'`
      )
      .get() as { resolved: number; resolved_file_id: number | null; external: number } | undefined;
    expect(survivingImport).toEqual({ resolved: 0, resolved_file_id: null, external: 0 });
    // The call in the surviving file re-resolves to nothing.
    const ref = repo.db
      .prepare("SELECT target_symbol_id, confidence FROM symbol_refs WHERE name = 'b'")
      .get() as { target_symbol_id: number | null; confidence: string };
    expect(ref.target_symbol_id).toBeNull();
    expect(ref.confidence).toBe('unresolved');
  });

  it('advances checked_at for an unchanged file without re-parsing it', async () => {
    const repo = makeRepo({ 'a.ts': 'export function stable() { return 1; }\n' });
    await buildGraph(repo.db, repo.dir);

    const before = repo.db
      .prepare("SELECT parsed_at, checked_at FROM files WHERE path = 'a.ts'")
      .get() as { parsed_at: number; checked_at: number };
    expect(before.parsed_at).toBeGreaterThan(0);

    // Make the assertion independent of wall-clock resolution: force the old value low.
    repo.db.prepare("UPDATE files SET checked_at = 1 WHERE path = 'a.ts'").run();
    await buildGraph(repo.db, repo.dir);

    const after = repo.db
      .prepare("SELECT parsed_at, checked_at FROM files WHERE path = 'a.ts'")
      .get() as { parsed_at: number; checked_at: number };
    expect(after.parsed_at).toBe(before.parsed_at);
    expect(after.checked_at).toBeGreaterThan(1);
  });

  it('sweeps plain references in unchanged files when a symbol name appears later', async () => {
    const repo = makeRepo({ 'use.ts': 'export const alias = Later;\n' });
    await buildGraph(repo.db, repo.dir);

    // `Later` has no definition yet, so the name-filtered plain occurrence is dropped.
    expect(count(repo.db, "SELECT COUNT(*) AS c FROM symbol_refs WHERE name = 'Later'")).toBe(0);

    repo.write('later.ts', 'export class Later {}\n');
    await buildGraph(repo.db, repo.dir);

    const later = repo.db
      .prepare(
        `SELECT s.id FROM symbols s JOIN files f ON f.id = s.file_id
          WHERE f.path = 'later.ts' AND s.name = 'Later'`
      )
      .get() as { id: number } | undefined;
    expect(later).toBeDefined();

    const ref = repo.db
      .prepare(
        `SELECT kind, confidence, target_symbol_id
           FROM symbol_refs WHERE name = 'Later' ORDER BY id LIMIT 1`
      )
      .get() as
      | { kind: string; confidence: string; target_symbol_id: number | null }
      | undefined;
    expect(ref, 'reference-only sweep should capture the plain usage').toBeDefined();
    expect(['reference', 'type']).toContain(ref!.kind);
    expect(ref!.target_symbol_id).toBe(later!.id);
    expect(ref!.confidence).not.toBe('unresolved');
  });

  it('keeps and resolves a call in an unchanged file when the callee appears later', async () => {
    const repo = makeRepo({ 'use.ts': 'export function caller() { return later(); }\n' });
    await buildGraph(repo.db, repo.dir);

    const initial = repo.db
      .prepare(
        `SELECT target_symbol_id, confidence FROM symbol_refs
          WHERE name = 'later' AND kind = 'call' ORDER BY id LIMIT 1`
      )
      .get() as { target_symbol_id: number | null; confidence: string } | undefined;
    expect(initial).toBeDefined();
    expect(initial!.target_symbol_id).toBeNull();
    expect(initial!.confidence).toBe('unresolved');

    repo.write('later.ts', 'export function later() { return 1; }\n');
    await buildGraph(repo.db, repo.dir);

    const later = repo.db
      .prepare(
        `SELECT s.id FROM symbols s JOIN files f ON f.id = s.file_id
          WHERE f.path = 'later.ts' AND s.name = 'later'`
      )
      .get() as { id: number } | undefined;
    expect(later).toBeDefined();

    const ref = repo.db
      .prepare(
        `SELECT target_symbol_id, confidence FROM symbol_refs
          WHERE name = 'later' AND kind = 'call' ORDER BY id LIMIT 1`
      )
      .get() as { target_symbol_id: number | null; confidence: string } | undefined;
    expect(ref).toBeDefined();
    expect(ref!.target_symbol_id).toBe(later!.id);
    expect(ref!.confidence).not.toBe('unresolved');
    // Call occurrences are name-independent: exactly one row, not a duplicate from the sweep.
    expect(
      count(repo.db, "SELECT COUNT(*) AS c FROM symbol_refs WHERE name = 'later' AND kind = 'call'")
    ).toBe(1);
  });

  it('repopulates references after a v7 -> v8 upgrade even with unchanged hashes', async () => {
    const repo = makeRepo({
      'a.ts': [
        'export function helper() { return 1; }',
        'export function caller() { return helper(); }',
      ].join('\n'),
    });
    await buildGraph(repo.db, repo.dir);
    expect(count(repo.db, 'SELECT COUNT(*) AS c FROM symbol_refs')).toBeGreaterThan(0);
    const hashesBefore = repo.db.prepare('SELECT path, hash FROM files ORDER BY path').all();

    repo.db.prepare('DELETE FROM symbol_refs').run();
    repo.db.pragma('user_version = 7');
    repo.db.close();
    repo.db = initDb(repo.dbPath);

    await buildGraph(repo.db, repo.dir);

    expect(count(repo.db, 'SELECT COUNT(*) AS c FROM symbol_refs')).toBeGreaterThan(0);
    const hashesAfter = repo.db.prepare('SELECT path, hash FROM files ORDER BY path').all();
    expect(hashesAfter).toEqual(hashesBefore);
  });

  it('marks extraction complete and does not re-sweep a zero-reference repo', async () => {
    const repo = makeRepo({ 'a.ts': 'export function declarationOnly() { return 1; }\n' });

    const buildAndDetectSweep = async (): Promise<boolean> => {
      const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
      let swept = false;
      try {
        await buildGraph(repo.db, repo.dir);
        swept = spy.mock.calls.some((call) =>
          String(call[0]).includes('re-extracted references')
        );
      } finally {
        spy.mockRestore();
      }
      return swept;
    };

    // Fresh build: every walked file is parsed, so the normal path already wrote occurrences.
    expect(await buildAndDetectSweep()).toBe(false);
    expect(count(repo.db, 'SELECT COUNT(*) AS c FROM symbol_refs')).toBe(0);
    expect(
      repo.db
        .prepare("SELECT value FROM metadata WHERE key = 'references_extracted_at'")
        .get()
    ).toBeDefined();

    // Unchanged rebuild: the marker, not the raw row count, suppresses a pointless sweep.
    expect(await buildAndDetectSweep()).toBe(false);
  });

  it('sweeps when the extraction marker is missing even if symbol names are unchanged', async () => {
    const repo = makeRepo({
      'a.ts': [
        'export function helper() { return 1; }',
        'export function caller() { return helper(); }',
      ].join('\n'),
    });
    await buildGraph(repo.db, repo.dir);
    expect(count(repo.db, 'SELECT COUNT(*) AS c FROM symbol_refs')).toBeGreaterThan(0);

    // Simulate an interrupted/older store: file hashes are current, but refs and the marker
    // never landed. No forced reparse, so only the marker can trigger the sweep.
    repo.db.prepare('DELETE FROM symbol_refs').run();
    repo.db.prepare("DELETE FROM metadata WHERE key = 'references_extracted_at'").run();
    await buildGraph(repo.db, repo.dir);

    expect(count(repo.db, 'SELECT COUNT(*) AS c FROM symbol_refs')).toBeGreaterThan(0);
    expect(
      repo.db
        .prepare("SELECT value FROM metadata WHERE key = 'references_extracted_at'")
        .get()
    ).toBeDefined();
  });

  it('refuses to prune an existing store when the walk finds no files', async () => {
    const repo = makeRepo({ 'a.ts': 'export function keep() { return 1; }\n' });
    await buildGraph(repo.db, repo.dir);
    const filesBefore = count(repo.db, 'SELECT COUNT(*) AS c FROM files');
    const symbolsBefore = count(repo.db, 'SELECT COUNT(*) AS c FROM symbols');
    expect(filesBefore).toBe(1);

    const emptyDir = mkdtempSync(join(tmpdir(), 'deepindex-empty-walk-'));
    cleanup.push(() => rmSync(emptyDir, { recursive: true, force: true }));

    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    let warned = false;
    try {
      await buildGraph(repo.db, emptyDir);
      warned = errSpy.mock.calls.some((call) => String(call[0]).includes('refusing to prune'));
    } finally {
      // mockRestore() also clears the recorded calls, so read them first.
      errSpy.mockRestore();
    }

    expect(count(repo.db, 'SELECT COUNT(*) AS c FROM files')).toBe(filesBefore);
    expect(count(repo.db, 'SELECT COUNT(*) AS c FROM symbols')).toBe(symbolsBefore);
    expect(warned).toBe(true);
  });
});
