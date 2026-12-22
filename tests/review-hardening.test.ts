// Hardening regressions from the 0.4.0 review pass. Each case pins one behaviour that was wrong
// or absent on the reviewed tree: a repo-config size cap, LIKE metacharacters in retrieval, the
// import-edge fan-out cap, commit-message sanitisation, and paging on the MCP call graph.

import { describe, it, expect } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { initDb } from '../src/graph/db.js';
import { buildGraph } from '../src/graph/build.js';
import { maxFileBytes } from '../src/graph/ignore.js';
import { retrieve } from '../src/retrieve.js';
import { buildBatchPrompt } from '../src/git/extract.js';
import { callGraph } from '../src/mcp/tools.js';
import { runAnalyze } from '../src/commands/analyze.js';
import { withPageFooter } from '../src/commands/result.js';
import { addFile, addRef, addSymbol, makeRefDb } from './helpers/ref-db.js';

describe('review hardening', () => {
  it('caps a repository-configured max_file_bytes at 64 MiB', () => {
    const dir = mkdtempSync(join(tmpdir(), 'deepindex-cap-'));
    try {
      mkdirSync(join(dir, 'src'), { recursive: true });
      writeFileSync(join(dir, '.deepindex.toml'), '[index]\nmax_file_bytes = 999999999999\n');
      expect(maxFileBytes(dir)).toBeLessThanOrEqual(64 * 1024 * 1024);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('treats LIKE metacharacters in a query literally', () => {
    // `_` is a single-character wildcard unless escaped: without ESCAPE, "a_b" also matched
    // "axb", so a task term could pull in unrelated files.
    const dir = mkdtempSync(join(tmpdir(), 'deepindex-like-'));
    const db = initDb(join(dir, 'like.db'));
    try {
      writeFileSync(join(dir, 'a_b.ts'), 'export const underscore = 1;\n');
      writeFileSync(join(dir, 'axb.ts'), 'export const wildcard = 1;\n');
      db.prepare('INSERT INTO files (path, hash, mtime, size) VALUES (?, ?, ?, ?)').run(
        'a_b.ts',
        'h1',
        1,
        1
      );
      db.prepare('INSERT INTO files (path, hash, mtime, size) VALUES (?, ?, ?, ?)').run(
        'axb.ts',
        'h2',
        1,
        1
      );
      const paths = retrieve(db, 'a_b', { repoPath: dir }).map((hit) => hit.path);
      expect(paths).toContain('a_b.ts');
      expect(paths).not.toContain('axb.ts');
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('caps the import-edge fan-out per imported file', async () => {
    // One edge per exported symbol, per import, with no bound: a generated file with
    // thousands of exports times its importers is an M*N row explosion.
    const dir = mkdtempSync(join(tmpdir(), 'deepindex-edges-'));
    const db = initDb(join(dir, 'edges.db'));
    try {
      const exports = Array.from({ length: 1500 }, (_, index) => `export const v${index} = ${index};`);
      writeFileSync(join(dir, 'target.ts'), `${exports.join('\n')}\n`);
      writeFileSync(join(dir, 'importer.ts'), "import { v1 } from './target';\nexport const use = v1;\n");
      await buildGraph(db, dir);
      const edges = db
        .prepare("SELECT COUNT(*) AS c FROM edges WHERE kind = 'imports'")
        .get() as { c: number };
      expect(edges.c).toBeLessThanOrEqual(1000);
      expect(edges.c).toBeGreaterThan(0);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('sanitizes a commit message before it is stored or prompted', () => {
    const prompt = buildBatchPrompt([
      {
        sha: 'a'.repeat(40),
        shortSha: 'aaaaaaa',
        author: 'dev',
        authorDate: '2026-12-23T00:00:00Z',
        committerDate: '2026-12-23T00:00:00Z',
        message: 'add key AKIAIOSFODNN7EXAMPLE to config',
        diff: '+const x = 1;',
        filesChanged: ['config.ts'],
        insertions: 1,
        deletions: 0,
        parentSha: null,
      },
    ]);
    expect(prompt).not.toContain('AKIAIOSFODNN7EXAMPLE');
    expect(prompt).toMatch(/\[REDACTED/);
  });

  it('refuses --offset for the unpaged architecture report', () => {
    const dir = mkdtempSync(join(tmpdir(), 'deepindex-arch-offset-'));
    const db = initDb(join(dir, 'arch.db'));
    try {
      const result = runAnalyze(db, { kind: 'architecture', offset: '5' });
      expect(result.exitCode).toBe(2);
      expect(result.error).toMatch(/not paged/);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('appends the omitted-rows line to a paged text body', () => {
    expect(withPageFooter('row', { total: 12, items: [1], omitted: 11 })).toMatch(/11 more/);
    expect(withPageFooter('row', { total: 1, items: [1], omitted: 0 })).toBe('row');
  });

  it('pages the MCP call graph with an offset', () => {
    const db = makeRefDb();
    const targetFile = addFile(db, 'target.ts');
    const callersFile = addFile(db, 'callers.ts');
    const target = addSymbol(db, targetFile, 'target');
    const first = addSymbol(db, callersFile, 'first', { startLine: 1, endLine: 2 });
    const second = addSymbol(db, callersFile, 'second', { startLine: 3, endLine: 4 });
    addRef(db, callersFile, target, { name: 'target', kind: 'call', fromSymbolId: first, line: 2 });
    addRef(db, callersFile, target, { name: 'target', kind: 'call', fromSymbolId: second, line: 4 });

    const page1 = callGraph(db, { symbol: 'target', direction: 'callers', limit: 1 });
    const page2 = callGraph(db, { symbol: 'target', direction: 'callers', limit: 1, offset: 1 });
    expect('callers' in page1).toBe(true);
    if (!('callers' in page1) || !('callers' in page2)) throw new Error('unexpected error shape');
    expect(page1.callers?.total).toBe(2);
    expect(page1.callers?.items.length).toBe(1);
    expect(page2.callers?.items.length).toBe(1);
    expect(page2.callers?.items[0]?.symbol.id).not.toBe(page1.callers?.items[0]?.symbol.id);
    db.close();
  });
});
