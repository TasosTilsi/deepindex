// Performance guard for the parser collectors. A regression like the ones fixed in
// 0.4.0 (per-node `.text`, ancestor walks through WASM parent getters, per-occurrence
// descendant rescans) turned a 100 KB file into tens of seconds. The ceiling is
// deliberately generous: this test exists to catch a return of that behaviour, not to
// benchmark the machine it runs on.

import { describe, it, expect } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseFile } from '../src/graph/parse.js';
import { initDb } from '../src/graph/db.js';
import { resolveReferences } from '../src/graph/reference-graph.js';

function syntheticSource(functions: number): string {
  const parts: string[] = ['import { helper } from "./helper.js";'];
  for (let index = 0; index < functions; index++) {
    parts.push(
      `export function compute${index}(input${index}: Record<string, number>): number {`,
      `  const local${index} = helper(input${index}.value, "label${index}");`,
      `  return local${index} + input${index}.value * ${index + 1};`,
      `}`
    );
  }
  return parts.join('\n');
}

describe('parser performance guard', () => {
  it('parses a ~2,500-declaration file within a generous ceiling', async () => {
    const content = syntheticSource(2_500);
    expect(content.length).toBeGreaterThan(100_000);
    const started = performance.now();
    const result = await parseFile('src/synthetic.ts', content, '.ts');
    const elapsed = performance.now() - started;
    expect(result.symbols.length).toBeGreaterThanOrEqual(2_500);
    // Sequential parse of this size is well under a second locally; the CI=1 v8
    // coverage run slows it several-fold, so the ceiling is wider there. Either
    // value only fires on an algorithmic regression, not on a slow machine.
    expect(elapsed).toBeLessThan(process.env.CI ? 10_000 : 4_000);
  });
});

describe('resolve-phase performance guard', () => {
  it('resolves 2,000 symbols and references within a generous ceiling', () => {
    const dir = mkdtempSync(join(tmpdir(), 'deepindex-resolve-perf-'));
    const db = initDb(join(dir, 'perf.db'));
    try {
      const fileId = Number(
        db
          .prepare("INSERT INTO files (path, hash, mtime, size) VALUES ('src/w.ts', 'h', 1, 1)")
          .run().lastInsertRowid
      );
      const insertSymbol = db.prepare(
        'INSERT INTO symbols (file_id, name, kind, start_line, end_line, exported) VALUES (?, ?, ?, ?, ?, 1)'
      );
      const insertRef = db.prepare(
        `INSERT INTO symbol_refs (file_id, name, kind, start_line, start_col, end_line, end_col, confidence)
         VALUES (?, ?, 'call', ?, 1, ?, 2, 'unresolved')`
      );
      db.transaction(() => {
        for (let index = 0; index < 2_000; index++) {
          insertSymbol.run(fileId, `fn${index}`, 'function', index * 3, index * 3 + 2);
          insertRef.run(fileId, `fn${index}`, index * 3 + 1, index * 3 + 1);
        }
      })();

      const started = performance.now();
      const counts = resolveReferences(db);
      const elapsed = performance.now() - started;
      expect(counts.exact).toBeGreaterThan(0);
      // Measured well under a second; 5 s only fires on a return of the superlinear
      // container scan (15 s on an 8k-symbol file before GRAPH-02).
      expect(elapsed).toBeLessThan(5_000);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
