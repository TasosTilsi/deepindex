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

      expect(parallel.prepare('SELECT path FROM files ORDER BY path').all()).toEqual(
        sequential.prepare('SELECT path FROM files ORDER BY path').all()
      );
      // GRAPH-18: counts and names are not enough. Compare spans, kinds, exported
      // flags and resolved references (target identity + confidence) row for row.
      const symbolRows = (db: Database.Database): unknown[] =>
        db
          .prepare(
            `SELECT f.path, s.name, s.kind, s.start_line, s.end_line, s.start_col,
                    s.end_col, s.exported, s.complexity
               FROM symbols s JOIN files f ON f.id = s.file_id
              ORDER BY f.path, s.start_line, s.start_col, s.name`
          )
          .all();
      expect(symbolRows(parallel)).toEqual(symbolRows(sequential));

      const refRows = (db: Database.Database): unknown[] =>
        db
          .prepare(
            `SELECT cf.path AS caller_path, r.name, r.kind, r.start_line, r.start_col,
                    r.receiver, r.receiver_type, r.confidence,
                    tf.path AS target_path, ts.name AS target_name
               FROM symbol_refs r
               JOIN files cf ON cf.id = r.file_id
               LEFT JOIN symbols ts ON ts.id = r.target_symbol_id
               LEFT JOIN files tf ON tf.id = ts.file_id
              ORDER BY cf.path, r.start_line, r.start_col, r.name`
          )
          .all();
      expect(refRows(parallel)).toEqual(refRows(sequential));
      const bindingRows = (db: Database.Database): unknown[] =>
        db.prepare('SELECT symbol_id, name, start_line, end_line FROM local_bindings ORDER BY symbol_id, name, start_line').all();
      expect(bindingRows(parallel)).toEqual(bindingRows(sequential));
    } finally {
      sequential.close();
      parallel.close();
      rmSync(repo, { recursive: true, force: true });
    }
  });
});
