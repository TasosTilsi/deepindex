import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type Database from 'better-sqlite3';
import { buildGraph } from '../src/graph/build.js';
import { initDb, closeDb } from '../src/graph/db.js';

// Simulate a parse failure (issue #28, P4) without a real unparseable grammar. The builder must
// treat `failed` as "keep the file's old rows and old hash" rather than an empty success.
const parseControl = vi.hoisted(() => ({ failNext: false }));

vi.mock('../src/graph/parse.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/graph/parse.js')>();
  return {
    ...actual,
    parseFile: (async (...args: Parameters<typeof actual.parseFile>) => {
      if (parseControl.failNext) {
        parseControl.failNext = false;
        return {
          symbols: [],
          imports: [],
          references: [],
          referencesTruncated: false,
          bindings: [],
          bindingsTruncated: false,
          failed: true,
        };
      }
      return actual.parseFile(...args);
    }) as typeof actual.parseFile,
  };
});

function repoWithFile(): { dir: string; dbPath: string; file: string } {
  const dir = mkdtempSync(join(tmpdir(), 'deepindex-atomic-'));
  const file = join(dir, 'a.ts');
  writeFileSync(file, 'export function alpha() { return 1; }\n');
  return { dir, dbPath: join(dir, '.deepindex.db'), file };
}

function hashOf(db: Database.Database, path: string): string {
  const row = db.prepare('SELECT hash FROM files WHERE path = ?').get(path) as
    | { hash: string }
    | undefined;
  expect(row, `${path} must have a files row`).toBeDefined();
  return row!.hash;
}

function names(db: Database.Database): string[] {
  return (
    db.prepare('SELECT name FROM symbols ORDER BY name').all() as Array<{ name: string }>
  ).map((row) => row.name);
}

describe('per-file rebuild atomicity', () => {
  beforeEach(() => {
    parseControl.failNext = false;
  });

  afterEach(() => {
    closeDb();
  });

  it('keeps the old rows and old hash when a re-parse fails, then retries', async () => {
    const { dir, dbPath, file } = repoWithFile();
    try {
      const db = initDb(dbPath);
      await buildGraph(db, dir);
      const oldHash = hashOf(db, 'a.ts');
      expect(names(db)).toEqual(['alpha']);

      writeFileSync(file, 'export function alpha() { return 1; }\nexport function beta() { return 2; }\n');
      parseControl.failNext = true;
      const failed = await buildGraph(db, dir);

      // Nothing was deleted and the hash was not advanced, so the file still looks changed.
      expect(failed.fileCount).toBe(0);
      expect(failed.changedFiles).toEqual([]);
      expect(names(db)).toEqual(['alpha']);
      expect(hashOf(db, 'a.ts')).toBe(oldHash);

      // The next build retries the file and commits the new rows and hash together.
      const retried = await buildGraph(db, dir);
      expect(retried.fileCount).toBe(1);
      expect(retried.changedFiles).toEqual(['a.ts']);
      expect(names(db)).toEqual(['alpha', 'beta']);
      expect(hashOf(db, 'a.ts')).not.toBe(oldHash);

      const incremental = await buildGraph(db, dir);
      expect(incremental.fileCount).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('leaves a sentinel hash on a new file that failed to parse', async () => {
    const { dir, dbPath } = repoWithFile();
    try {
      const db = initDb(dbPath);
      await buildGraph(db, dir);

      const added = join(dir, 'broken.ts');
      writeFileSync(added, 'export function gamma() { return 3; }\n');
      parseControl.failNext = true;
      const failed = await buildGraph(db, dir);
      expect(failed.fileCount).toBe(0);
      // The row exists so imports can resolve to it, but no symbols were written.
      expect(hashOf(db, 'broken.ts')).toBe('__pending__');
      expect(names(db)).toEqual(['alpha']);

      const retried = await buildGraph(db, dir);
      expect(retried.fileCount).toBe(1);
      expect(names(db)).toEqual(['alpha', 'gamma']);
      expect(hashOf(db, 'broken.ts')).not.toBe('__pending__');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
