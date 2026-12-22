// 0.4.0 `deepindex_recall`: one task-scoped call that answers "what do I need to
// know about this task?" — matched symbols, verbatim line-numbered source, call
// paths and blast radius, and the knowledge tied to them.
//
// Golden output is pinned on the committed sample repo; knowledge fusion is
// pinned on a real git fixture. Budget accounting is asserted against the same
// approximate-token formula the existing composite tool reports.

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type Database from 'better-sqlite3';
import { initDb, closeDb } from '../src/graph/db.js';
import { buildGraph } from '../src/graph/build.js';
import { gitIndex } from '../src/git/indexer.js';
import { explain } from '../src/explain.js';
import { embed } from '../src/semantic/embed.js';
import type { Embedder } from '../src/semantic/embedder.js';
import { recall, recallHybrid } from '../src/recall.js';
import { recallTool } from '../src/mcp/tools.js';
import { createMcpServer } from '../src/mcp/server.js';
import { createGitFixture } from './helpers/git-fixture.js';
import { addFile, addSymbol, makeRefDb } from './helpers/ref-db.js';

const SAMPLE = resolve(process.cwd(), 'fixtures/sample-repo');

// The shared measurement, imported from the existing composite surface: if
// explain.ts changes how it counts tokens, these assertions fail.
import { tokenCost } from '../src/explain.js';

describe('recall: golden output on fixtures/sample-repo', () => {
  const root = mkdtempSync(join(tmpdir(), 'deepindex-recall-sample-'));
  const dbPath = join(root, 'sample.db');
  let db: Database.Database;

  beforeAll(async () => {
    db = initDb(dbPath);
    await buildGraph(db, SAMPLE);
  });

  afterAll(() => {
    closeDb();
    rmSync(root, { recursive: true, force: true });
  });

  it('returns coverage, symbols, source, paths in that order', () => {
    const r = recall(db, SAMPLE, 'foo bar baz', { budgetTokens: 8000 });
    expect(Object.keys(r)).toEqual(
      expect.arrayContaining(['coverage', 'symbols', 'source'])
    );
    const order = Object.keys(r).filter((key) =>
      ['coverage', 'symbols', 'source', 'paths', 'knowledge', 'fallback'].includes(key)
    );
    expect(order.slice(0, 3)).toEqual(['coverage', 'symbols', 'source']);
    expect(r.coverage.files).toBeGreaterThanOrEqual(3);
    expect(r.coverage.symbols).toBeGreaterThanOrEqual(3);
    expect(r.coverage.confidence).toBe('exact');
    expect(r.symbols?.map((symbol) => symbol.name)).toEqual(
      expect.arrayContaining(['foo', 'bar', 'baz'])
    );
  });

  it('emits verbatim, line-numbered source grouped by file', () => {
    const r = recall(db, SAMPLE, 'foo', { budgetTokens: 8000 });
    const group = r.source?.find((entry) => entry.path === 'src/a.ts');
    expect(group).toBeDefined();
    // `foo` starts on 0-based row 2 and ends on row 3: lines 3 and 4, verbatim.
    expect(group?.lines[0]).toBe('3: export function foo(): string {');
    expect(group?.lines[1]).toBe('4:   return bar();');
    expect(group?.lines[2]).toBe('5: }');
    for (const entry of r.source ?? []) {
      for (const line of entry.lines) expect(line).toMatch(/^\d+: /);
    }
  });

  it('returns call paths between the matched symbols', () => {
    const r = recall(db, SAMPLE, 'foo bar', { budgetTokens: 8000 });
    expect(r.paths?.callPaths.length).toBeGreaterThan(0);
    expect(r.paths?.callPaths).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ from: 'foo', to: 'bar' }),
      ])
    );
    for (const path of r.paths?.callPaths ?? []) {
      expect(path.nodes[0]).toBe(path.from);
      expect(path.nodes[path.nodes.length - 1]).toBe(path.to);
    }
  });

  it('signs each symbol with its own declaration line, not the file first line', () => {
    const r = recall(db, SAMPLE, 'baz', { budgetTokens: 8000 });
    const baz = r.symbols?.find((symbol) => symbol.name === 'baz');
    const answer = r.symbols?.find((symbol) => symbol.name === 'ANSWER');
    expect(baz?.signature).toContain('export function baz');
    // ANSWER is the second declaration in the same file: it used to inherit
    // baz's line because the signature came from the file's first source line.
    expect(answer?.signature).toContain('export const ANSWER');
  });

  it('leaves vendored and generated files out unless the path asks for them', () => {
    const dir = mkdtempSync(join(tmpdir(), 'deepindex-recall-noise-'));
    const scratch = makeRefDb();
    try {
      const source = addFile(scratch, 'src/thing.ts');
      addSymbol(scratch, source, 'thing');
      const vendored = addFile(scratch, 'vendor/thing.min.js');
      for (let index = 0; index < 10; index++) addSymbol(scratch, vendored, `thing${index}`);
      const generated = addFile(scratch, 'dist/thing.js');
      addSymbol(scratch, generated, 'thingCompiled');

      const generic = recall(scratch, dir, 'thing', { budgetTokens: 8000 });
      const paths = generic.symbols?.map((symbol) => symbol.path) ?? [];
      expect(paths).toContain('src/thing.ts');
      expect(paths.some((path) => path.startsWith('vendor/') || path.startsWith('dist/'))).toBe(false);

      const explicit = recall(scratch, dir, 'thing', { path: 'vendor/', budgetTokens: 8000 });
      expect(explicit.symbols?.every((symbol) => symbol.path.startsWith('vendor/'))).toBe(true);
    } finally {
      scratch.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('prefers source files over test files for the symbol section', () => {
    const dir = mkdtempSync(join(tmpdir(), 'deepindex-recall-tests-'));
    const scratch = makeRefDb();
    try {
      // Six test files outrank the implementation, enough to fill the whole
      // retrieval window; a recall answer still leads with the source.
      for (let file = 0; file < 6; file++) {
        const testFile = addFile(scratch, `tests/thing-${file}.test.ts`);
        for (let index = 0; index < 30; index++) addSymbol(scratch, testFile, `thing${file}_${index}`);
      }
      const source = addFile(scratch, 'src/impl.ts');
      addSymbol(scratch, source, 'thing');

      const r = recall(scratch, dir, 'thing', { budgetTokens: 8000 });
      expect(r.symbols?.[0]?.path).toBe('src/impl.ts');
      expect(r.symbols?.map((symbol) => symbol.path)).toContain('tests/thing-0.test.ts');
    } finally {
      scratch.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('spreads the symbol budget across matched files instead of filling it from the first', () => {
    const dir = mkdtempSync(join(tmpdir(), 'deepindex-recall-spread-'));
    const scratch = makeRefDb();
    try {
      const first = addFile(scratch, 'src/a.ts');
      for (let index = 0; index < 20; index++) addSymbol(scratch, first, `big${index}`);
      const second = addFile(scratch, 'src/b.ts');
      addSymbol(scratch, second, 'bigTarget');

      const r = recall(scratch, dir, 'big', { budgetTokens: 8000 });
      const names = r.symbols?.map((symbol) => symbol.name) ?? [];
      expect(names).toContain('bigTarget');
      expect(names).toContain('big0');
    } finally {
      scratch.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('scopes matches to a path when asked', () => {
    const r = recall(db, SAMPLE, 'foo bar baz', { path: 'src/b.ts', budgetTokens: 8000 });
    expect(r.symbols?.every((symbol) => symbol.path === 'src/b.ts')).toBe(true);
    expect(r.symbols?.map((symbol) => symbol.name)).toContain('bar');
  });

  it('falls back instead of failing when nothing matches', () => {
    const r = recall(db, SAMPLE, 'zzz_no_such_term', { budgetTokens: 8000 });
    expect(r.coverage.files).toBe(0);
    expect(r.coverage.symbols).toBe(0);
    expect(r.coverage.confidence).toBe('unresolved');
    expect(r.fallback).toMatch(/deepindex_recall|search/i);
    expect(r.symbols).toBeUndefined();
    expect(r.source).toBeUndefined();
  });

  it('honours a confidence floor: a heuristic match below it carries fallback', () => {
    const exact = recall(db, SAMPLE, 'foo', { budgetTokens: 8000 });
    expect(exact.coverage.confidence).toBe('exact');
    expect(exact.fallback).toBeUndefined();

    // A heuristic match (only the file path matched) has no fallback at the
    // default floor, but does once the caller demands exact confidence.
    const heuristic = recall(db, SAMPLE, 'counter zzz', { budgetTokens: 8000 });
    expect(heuristic.coverage.confidence).toBe('heuristic');
    expect(heuristic.fallback).toBeUndefined();
    const strict = recall(db, SAMPLE, 'counter zzz', {
      budgetTokens: 8000,
      confidenceFloor: 'exact',
    });
    expect(strict.coverage.confidence).toBe('heuristic');
    expect(strict.fallback).toBeTruthy();
  });

  it('returns zeroed coverage plus fallback for an empty store', () => {
    const empty = initDb(join(root, 'empty.db'));
    try {
      const r = recall(empty, SAMPLE, 'anything at all', { budgetTokens: 8000 });
      expect(r.coverage).toMatchObject({
        files: 0,
        symbols: 0,
        decisions: 0,
        confidence: 'unresolved',
      });
      expect(r.fallback).toBeTruthy();
      expect(r.symbols).toBeUndefined();
    } finally {
      empty.close();
    }
  });

  it('records a symbol whose source cannot be read instead of throwing', () => {
    const copy = join(root, 'copy');
    cpSync(SAMPLE, copy, { recursive: true });
    return (async () => {
      const scratch = initDb(join(root, 'copy.db'));
      try {
        await buildGraph(scratch, copy);
        unlinkSync(join(copy, 'src', 'a.ts'));
        const r = recall(scratch, copy, 'foo bar baz', { budgetTokens: 8000 });
        expect(r.symbols?.some((symbol) => symbol.name === 'foo')).toBe(true);
        expect(r.source?.some((entry) => entry.path === 'src/a.ts')).toBeFalsy();
        expect(r.coverage.dropped?.source ?? 0).toBeGreaterThan(0);
      } finally {
        scratch.close();
      }
    })();
  });
});

describe('recall: knowledge fusion and budget accounting', () => {
  const root = mkdtempSync(join(tmpdir(), 'deepindex-recall-knowledge-'));
  const fixture = createGitFixture();
  const dbPath = join(root, 'memory.db');
  let db: Database.Database;

  beforeAll(async () => {
    db = initDb(dbPath);
    gitIndex(db, fixture);
    await buildGraph(db, fixture);
  });

  afterAll(() => {
    closeDb();
    rmSync(root, { recursive: true, force: true });
    rmSync(fixture, { recursive: true, force: true });
  });

  it('fuses the decision tied to the matched files, with its backlinks', () => {
    const r = recall(db, fixture, 'esm version', { budgetTokens: 8000 });
    const decisions = r.knowledge?.filter((item) => item.type === 'decision') ?? [];
    expect(decisions.length).toBeGreaterThan(0);
    expect(r.coverage.decisions).toBe(decisions.length);
    const decision = decisions[0];
    expect(decision.summary.length).toBeGreaterThan(0);
    expect(decision.summary).not.toContain('\n');
    // The fixture carries a real backlink from the decision; the fused item
    // must expose it with a relationship, not just an empty array.
    expect(decision.related.length).toBeGreaterThan(0);
    for (const related of decision.related) {
      expect(related).toMatchObject({
        id: expect.any(String),
        type: expect.any(String),
        name: expect.any(String),
        relationship: expect.any(String),
      });
    }
    const stored = db
      .prepare('SELECT id, type FROM entities WHERE id = ?')
      .get(decision.id) as { id: string; type: string } | undefined;
    expect(stored).toMatchObject({ id: decision.id, type: 'decision' });
  });

  it('reports usedTokens with the same formula as explain_symbol', () => {
    const r = recall(db, fixture, 'esm version', { budgetTokens: 8000 });
    const { coverage, ...sections } = r;
    const { usedTokens, ...coverageRest } = coverage;
    expect(usedTokens).toBe(tokenCost({ coverage: coverageRest, ...sections }));
    expect(usedTokens).toBeGreaterThan(0);

    // The existing composite surface reports through the identical formula.
    const ex = explain(db, fixture, 'VERSION', { budgetTokens: 8000 });
    expect(ex).not.toBeNull();
    if (ex === null || 'error' in ex) throw new Error('expected a resolved symbol');
    const { budget, ...withoutBudget } = ex;
    expect(budget.usedTokens).toBe(tokenCost(withoutBudget));
  });

  it('truncates under a tight budget and names what it dropped', () => {
    const full = recall(db, fixture, 'esm version', { budgetTokens: 8000 });
    // A budget that cannot even fit the optional sections: everything but
    // coverage must go, and `dropped` must say so.
    const tight = recall(db, fixture, 'esm version', { budgetTokens: 1 });
    expect(tight.coverage.usedTokens).toBeLessThanOrEqual(600);
    expect(tight.coverage.dropped).toBeDefined();
    expect(Object.keys(tight.coverage.dropped ?? {}).length).toBeGreaterThan(0);
    expect(full.coverage.usedTokens).toBeGreaterThan(tight.coverage.usedTokens);
  });

  it('drops sections last-to-first: knowledge, then paths, then source, then symbols', () => {
    const full = recall(db, fixture, 'esm version', { budgetTokens: 8000 });
    expect(full.knowledge).toBeDefined();
    expect(full.paths).toBeDefined();
    expect(full.source).toBeDefined();
    expect(full.symbols).toBeDefined();

    /** Largest budget under `from` whose response satisfies the boundary. */
    const firstBudget = (
      from: number,
      boundary: (result: ReturnType<typeof recall>) => boolean
    ): number | null => {
      for (let budget = from; budget >= 1; budget--) {
        if (boundary(recall(db, fixture, 'esm version', { budgetTokens: budget }))) return budget;
      }
      return null;
    };

    // Each boundary must be reachable: the section is gone while the next one
    // in the drop order is still present. A proportional or reversed trimmer
    // cannot satisfy all three.
    const afterKnowledge = firstBudget(
      full.coverage.usedTokens - 1,
      (result) => result.knowledge === undefined && result.paths !== undefined
    );
    expect(afterKnowledge).not.toBeNull();
    const afterPaths = firstBudget(
      (afterKnowledge ?? 1) - 1,
      (result) => result.paths === undefined && result.source !== undefined
    );
    expect(afterPaths).not.toBeNull();
    const afterSource = firstBudget(
      (afterPaths ?? 1) - 1,
      (result) => result.source === undefined && result.symbols !== undefined
    );
    expect(afterSource).not.toBeNull();

    const tight = recall(db, fixture, 'esm version', { budgetTokens: 1 });
    expect(Object.keys(tight.coverage.dropped ?? {}).sort()).toEqual([
      'knowledge',
      'paths',
      'source',
      'symbols',
    ]);
  });

  it('passes minConfidence through the MCP handler to the confidence floor', async () => {
    const relaxed = await recallTool(db, { task: 'counter zzz' });
    expect(relaxed.fallback).toBeUndefined();
    const strict = await recallTool(db, { task: 'counter zzz', minConfidence: 'exact' });
    expect(strict.coverage.confidence).toBe('heuristic');
    expect(strict.fallback).toBeTruthy();
  });

  it("measures through explain's exported tokenCost, not a private copy", () => {
    const harness = readFileSync(resolve(process.cwd(), 'scripts/measure-recall.ts'), 'utf8');
    expect(harness).toMatch(/import \{ tokenCost as tokens \} from '\.\.\/src\/explain\.js'/);
    // A second formula in the harness would drift silently from the surface it
    // claims to measure.
    expect(harness).not.toContain('Math.ceil(JSON.stringify');
  });
});

describe('recall: MCP surface', () => {
  it('lists deepindex_recall as the only default tool', () => {
    const db = initDb(join(mkdtempSync(join(tmpdir(), 'deepindex-recall-mcp-')), 'mcp.db'));
    const saved = process.env.DEEPINDEX_MCP_TOOLS;
    try {
      delete process.env.DEEPINDEX_MCP_TOOLS;
      const server = createMcpServer(db);
      const names = Object.keys(
        (server as unknown as { _registeredTools: Record<string, unknown> })._registeredTools
      );
      expect(names).toEqual(['deepindex_recall']);
    } finally {
      if (saved === undefined) delete process.env.DEEPINDEX_MCP_TOOLS;
      else process.env.DEEPINDEX_MCP_TOOLS = saved;
      db.close();
    }
  });
});

/** Deterministic bag-of-words embedder: cosine similarity follows token overlap,
 *  so a semantic hit is provable without a native model. */
function bowEmbedder(): Embedder {
  const encode = (text: string): number[] => {
    const vec = new Array<number>(384).fill(0);
    for (const word of text.toLowerCase().split(/[^a-z0-9]+/)) {
      if (word.length <= 1) continue;
      let hash = 0;
      for (const ch of word) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
      vec[hash % 384]! += 1;
    }
    const norm = Math.sqrt(vec.reduce((sum, value) => sum + value * value, 0)) || 1;
    return vec.map((value) => value / norm);
  };
  return { model: 'bow-fake', dim: 384, embed: async (texts) => texts.map(encode) };
}

describe('recall: semantic candidates and code requests', () => {
  it('falls back to the exact lexical answer when the semantic layer is disabled', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'deepindex-recall-fallback-'));
    try {
      cpSync(SAMPLE, dir, { recursive: true });
      writeFileSync(join(dir, '.deepindex.toml'), '[semantic]\nenabled = false\n');
      const db = initDb(join(dir, 'fallback.db'));
      try {
        await buildGraph(db, dir);
        const lexical = recall(db, dir, 'foo bar', { budgetTokens: 8000 });
        const hybrid = await recallHybrid(db, dir, 'foo bar', { budgetTokens: 8000 });
        expect(hybrid).toEqual(lexical);
      } finally {
        db.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('uses vector hits to find a symbol lexical search cannot reach', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'deepindex-recall-hybrid-'));
    mkdirSync(join(dir, 'src'), { recursive: true });
    writeFileSync(
      join(dir, 'src', 'vault.ts'),
      [
        '/** rotate cipher material safely for the vault */',
        'export function rekey(secret: string): string {',
        '  return secret;',
        '}',
        '',
      ].join('\n')
    );
    const db = initDb(join(dir, 'hybrid.db'));
    const embedder = bowEmbedder();
    try {
      await buildGraph(db, dir);
      const lexical = recall(db, dir, 'rotate cipher material', { budgetTokens: 8000 });
      expect(lexical.symbols?.some((symbol) => symbol.name === 'rekey') ?? false).toBe(false);

      await embed(db, { rootDir: dir, embedder, full: true });
      const hybrid = await recallHybrid(db, dir, 'rotate cipher material', {
        budgetTokens: 8000,
        embedder,
      });
      const rekey = hybrid.symbols?.find((symbol) => symbol.name === 'rekey');
      expect(rekey).toBeDefined();
      expect(rekey?.path).toBe('src/vault.ts');
      expect(hybrid.source?.some((group) => group.path === 'src/vault.ts')).toBe(true);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps verbatim source under a code request even when the budget is tiny', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'deepindex-recall-code-'));
    const codeDb = initDb(join(dir, 'code.db'));
    try {
      await buildGraph(codeDb, SAMPLE);
      const r = recall(codeDb, SAMPLE, 'foo', { budgetTokens: 1, includeCode: true });
      expect(r.source?.length).toBeGreaterThan(0);
      expect(r.source?.[0]?.lines[0]).toMatch(/^\d+: /);
      // The source is present, so it must not also be reported as dropped: the
      // restore block used to run before `coverage.dropped` was assigned.
      expect(r.coverage.dropped?.source).toBeUndefined();
    } finally {
      codeDb.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
