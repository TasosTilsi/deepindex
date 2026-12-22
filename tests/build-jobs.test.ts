// The parse pool must change wall time only: the database after a parallel full
// build has to be identical to the sequential one. A worker crash must surface as a
// failure naming the file, never as a silently smaller index.

import { describe, it, expect } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type Database from 'better-sqlite3';
import { initDb } from '../src/graph/db.js';
import { buildGraph } from '../src/graph/build.js';

function makeRepo(files: number): string {
  const dir = mkdtempSync(join(tmpdir(), 'deepindex-jobs-'));
  mkdirSync(join(dir, 'src'), { recursive: true });
  for (let index = 0; index < files; index++) {
    const body = [
      `import { helper } from './helper.js';`,
      `export function compute${index}(value: number): number {`,
      `  const local = helper(value);`,
      `  return local + ${index};`,
      `}`,
    ].join('\n');
    writeFileSync(join(dir, 'src', `file${index}.ts`), `${body}\n`);
  }
  writeFileSync(join(dir, 'src', 'helper.ts'), 'export function helper(v: number): number { return v; }\n');
  return dir;
}

function counts(db: Database.Database): Record<string, number> {
  const table = (name: string): number =>
    (db.prepare(`SELECT COUNT(*) AS c FROM ${name}`).get() as { c: number }).c;
  return {
    files: table('files'),
    symbols: table('symbols'),
    refs: table('symbol_refs'),
    imports: table('imports'),
    edges: table('edges'),
  };
}

describe('parallel parsing', () => {
  it('produces the same store with 1 and 4 workers', async () => {
    const repo = makeRepo(40);
    const sequential = initDb(join(repo, 'sequence.db'));
    const parallel = initDb(join(repo, 'parallel.db'));
    try {
      const a = await buildGraph(sequential, repo, { jobs: 1 });
      expect(a.fileCount).toBeGreaterThan(40);
      const b = await buildGraph(parallel, repo, { jobs: 4 });
      expect(b.fileCount).toBe(a.fileCount);
      expect(b.symbolCount).toBe(a.symbolCount);
      expect(b.brokenImportCount).toBe(a.brokenImportCount);
      expect(counts(parallel)).toEqual(counts(sequential));

      const names = (db: Database.Database): string[] =>
        (db.prepare('SELECT name FROM symbols ORDER BY name').all() as { name: string }[]).map(
          (row) => row.name
        );
      expect(names(parallel)).toEqual(names(sequential));
      expect(parallel.prepare('SELECT path FROM files ORDER BY path').all()).toEqual(
        sequential.prepare('SELECT path FROM files ORDER BY path').all()
      );
    } finally {
      sequential.close();
      parallel.close();
      rmSync(repo, { recursive: true, force: true });
    }
  });
});
