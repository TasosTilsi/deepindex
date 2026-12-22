import { describe, it, expect, afterEach, vi } from 'vitest';
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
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

    // The first build sweeps because the symbol-name set changes from empty, then records the
    // marker. The repo legitimately has no occurrences.
    await buildGraph(repo.db, repo.dir);
    expect(count(repo.db, 'SELECT COUNT(*) AS c FROM symbol_refs')).toBe(0);
    expect(
      repo.db
        .prepare("SELECT value FROM metadata WHERE key = 'references_extracted_at'")
        .get()
    ).toBeDefined();

    // Unchanged rebuild: the marker, not the raw row count, suppresses a pointless sweep.
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    let swept = false;
    try {
      await buildGraph(repo.db, repo.dir);
      swept = spy.mock.calls.some((call) => String(call[0]).includes('re-extracted references'));
    } finally {
      spy.mockRestore();
    }
    expect(swept).toBe(false);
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

  it('captures plain and type usages on a fresh build, including declarations walked later', async () => {
    const repo = makeRepo({
      'use.ts': [
        'export const alias = Later;',
        'export function make(): Later { return alias; }',
        'Later;',
      ].join('\n'),
      // Root files are walked before subdirectories, so `Later` is declared after `use.ts`
      // is parsed and cannot be in the initial (empty) name filter.
      'later/later.ts': 'export class Later {}\n',
      // An in-file usage of a name declared later in the same file is also missing from the
      // initial global name set; the sweep must recover it.
      'self.ts': ['export const early = Local;', 'export class Local {}'].join('\n'),
    });
    await buildGraph(repo.db, repo.dir);

    const later = repo.db
      .prepare(
        `SELECT s.id FROM symbols s JOIN files f ON f.id = s.file_id
          WHERE f.path = 'later/later.ts' AND s.name = 'Later'`
      )
      .get() as { id: number } | undefined;
    expect(later).toBeDefined();

    const useFileId = (
      repo.db.prepare("SELECT id FROM files WHERE path = 'use.ts'").get() as { id: number }
    ).id;
    const refs = repo.db
      .prepare(
        `SELECT kind, target_symbol_id, confidence FROM symbol_refs
          WHERE file_id = ? AND name = 'Later' ORDER BY id`
      )
      .all(useFileId) as Array<{ kind: string; target_symbol_id: number | null; confidence: string }>;
    expect(refs.map((ref) => ref.kind).sort()).toEqual(['reference', 'reference', 'type']);
    for (const ref of refs) {
      expect(ref.target_symbol_id).toBe(later!.id);
      expect(ref.confidence).not.toBe('unresolved');
    }

    const local = repo.db
      .prepare(
        `SELECT s.id FROM symbols s JOIN files f ON f.id = s.file_id
          WHERE f.path = 'self.ts' AND s.name = 'Local'`
      )
      .get() as { id: number } | undefined;
    expect(local).toBeDefined();
    const selfFileId = (
      repo.db.prepare("SELECT id FROM files WHERE path = 'self.ts'").get() as { id: number }
    ).id;
    const inFileRef = repo.db
      .prepare(
        `SELECT target_symbol_id, confidence FROM symbol_refs
          WHERE file_id = ? AND name = 'Local' ORDER BY id LIMIT 1`
      )
      .get(selfFileId) as { target_symbol_id: number | null; confidence: string } | undefined;
    expect(inFileRef).toBeDefined();
    expect(inFileRef!.target_symbol_id).toBe(local!.id);
    expect(inFileRef!.confidence).not.toBe('unresolved');
  });

  it('drops plain references to a definition removed with its deleted file', async () => {
    const repo = makeRepo({
      'use.ts': 'export const alias = Old;\n',
      'old.ts': 'export class Old {}\n',
    });
    await buildGraph(repo.db, repo.dir);

    const initial = repo.db
      .prepare("SELECT target_symbol_id FROM symbol_refs WHERE name = 'Old' ORDER BY id LIMIT 1")
      .get() as { target_symbol_id: number | null } | undefined;
    expect(initial).toBeDefined();
    expect(initial!.target_symbol_id).not.toBeNull();

    repo.remove('old.ts');
    await buildGraph(repo.db, repo.dir);

    // The deleted definition is a name-set removal (the snapshot is taken before pruning), so
    // the sweep re-extracts the unchanged file with the post-prune filter and drops the stale
    // plain usage.
    expect(count(repo.db, "SELECT COUNT(*) AS c FROM symbol_refs WHERE name = 'Old'")).toBe(0);
    expect(count(repo.db, "SELECT COUNT(*) AS c FROM symbols WHERE name = 'Old'")).toBe(0);
    expect(count(repo.db, "SELECT COUNT(*) AS c FROM files WHERE path = 'old.ts'")).toBe(0);
  });

  it('refuses to prune most of a 19-file store, and --rebuild overrides', async () => {
    const initial: Record<string, string> = {};
    for (let i = 0; i < 19; i++) {
      initial[`f${i}.ts`] = `export function fn${i}() { return ${i}; }\n`;
    }
    const repo = makeRepo(initial);
    await buildGraph(repo.db, repo.dir);
    expect(count(repo.db, 'SELECT COUNT(*) AS c FROM files')).toBe(19);

    // 15 of 19 files vanish at once (79%): the guard must protect a store this small too.
    for (let i = 4; i < 19; i++) repo.remove(`f${i}.ts`);

    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    let warned = false;
    try {
      await buildGraph(repo.db, repo.dir);
      warned = spy.mock.calls.some((call) => String(call[0]).includes('partial or transient walk'));
    } finally {
      spy.mockRestore();
    }

    expect(warned).toBe(true);
    expect(count(repo.db, 'SELECT COUNT(*) AS c FROM files')).toBe(19);

    // --rebuild states the intent and prunes.
    await buildGraph(repo.db, repo.dir, { force: true });
    expect(count(repo.db, 'SELECT COUNT(*) AS c FROM files')).toBe(4);
  });

  it('still prunes a few deliberate deletions in a small store', async () => {
    const initial: Record<string, string> = {};
    for (let i = 0; i < 19; i++) {
      initial[`f${i}.ts`] = `export function fn${i}() { return ${i}; }\n`;
    }
    const repo = makeRepo(initial);
    await buildGraph(repo.db, repo.dir);

    for (let i = 16; i < 19; i++) repo.remove(`f${i}.ts`);
    await buildGraph(repo.db, repo.dir);
    expect(count(repo.db, 'SELECT COUNT(*) AS c FROM files')).toBe(16);
  });

  it('refuses to prune 19 of 20 files on a partial walk (over 50%, floor 3)', async () => {
    const initial: Record<string, string> = {};
    for (let i = 0; i < 20; i++) {
      initial[`f${i}.ts`] = `export function fn${i}() { return ${i}; }\n`;
    }
    const repo = makeRepo(initial);
    await buildGraph(repo.db, repo.dir);
    expect(count(repo.db, 'SELECT COUNT(*) AS c FROM files')).toBe(20);

    // 19 of 20 files vanish at once: 95% of the store, which looks like a partial walk.
    for (let i = 1; i < 20; i++) repo.remove(`f${i}.ts`);

    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    let warned = false;
    try {
      await buildGraph(repo.db, repo.dir);
      warned = spy.mock.calls.some((call) => String(call[0]).includes('partial or transient walk'));
    } finally {
      spy.mockRestore();
    }

    expect(warned).toBe(true);
    expect(count(repo.db, 'SELECT COUNT(*) AS c FROM files')).toBe(20);
  });

  it('refuses to prune when the repository root is not an existing directory', async () => {
    const repo = makeRepo({ 'a.ts': 'export function keep() { return 1; }\n' });
    await buildGraph(repo.db, repo.dir);
    const filesBefore = count(repo.db, 'SELECT COUNT(*) AS c FROM files');
    // The same root path is gone. Indexing a *different* root is refused by the root
    // guard (root-switch.test.ts); this test is about the transient missing-root prune guard.
    const gone = `${repo.dir}-gone`;
    renameSync(repo.dir, gone);
    cleanup.push(() => rmSync(gone, { recursive: true, force: true }));

    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    let warned = false;
    try {
      await buildGraph(repo.db, repo.dir);
      warned = spy.mock.calls.some((call) =>
        String(call[0]).includes('not an existing directory')
      );
    } finally {
      spy.mockRestore();
    }

    expect(warned).toBe(true);
    expect(count(repo.db, 'SELECT COUNT(*) AS c FROM files')).toBe(filesBefore);
  });

  it('refuses to prune an existing store when the walk finds no files', async () => {
    const repo = makeRepo({ 'a.ts': 'export function keep() { return 1; }\n' });
    await buildGraph(repo.db, repo.dir);
    const filesBefore = count(repo.db, 'SELECT COUNT(*) AS c FROM files');
    const symbolsBefore = count(repo.db, 'SELECT COUNT(*) AS c FROM symbols');
    expect(filesBefore).toBe(1);

    // Empty the same root: a transient walk of zero files, not a deliberate root switch.
    repo.remove('a.ts');

    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    let warned = false;
    try {
      await buildGraph(repo.db, repo.dir);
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

describe('prune threshold boundary', () => {
  it('allows 3 deletions from a 4-file store but refuses 11 of 20', async () => {
    // The implemented rule is `missing > max(3, 50% of stored)`. The floor of 3 lets a
    // deliberate handful through; the percentage catches a partial walk of a larger store.
    const small: Record<string, string> = {};
    for (let i = 0; i < 4; i++) small[`f${i}.ts`] = `export function fn${i}() { return ${i}; }\n`;
    const smallRepo = makeRepo(small);
    await buildGraph(smallRepo.db, smallRepo.dir);
    for (let i = 1; i < 4; i++) smallRepo.remove(`f${i}.ts`);
    await buildGraph(smallRepo.db, smallRepo.dir);
    expect(count(smallRepo.db, 'SELECT COUNT(*) AS c FROM files')).toBe(1);

    const large: Record<string, string> = {};
    for (let i = 0; i < 20; i++) large[`g${i}.ts`] = `export function gn${i}() { return ${i}; }\n`;
    const largeRepo = makeRepo(large);
    await buildGraph(largeRepo.db, largeRepo.dir);
    for (let i = 9; i < 20; i++) largeRepo.remove(`g${i}.ts`);
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    let warned = false;
    try {
      await buildGraph(largeRepo.db, largeRepo.dir);
      warned = errSpy.mock.calls.some((call) => String(call[0]).includes('refusing to prune'));
    } finally {
      errSpy.mockRestore();
    }
    expect(warned).toBe(true);
    expect(count(largeRepo.db, 'SELECT COUNT(*) AS c FROM files')).toBe(20);
  });
});
