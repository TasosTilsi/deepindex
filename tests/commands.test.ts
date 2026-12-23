// In-process tests for the extracted CLI command modules. Each command is pure over
// an already-open read-only database and returns a CommandResult, so these tests
// exercise the verb logic without spawning a process.

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type Database from 'better-sqlite3';
import { makeRefDb, addFile, addSymbol, addRef, addImport, addCommitFile } from './helpers/ref-db.js';
import { runRetrieve } from '../src/commands/retrieve.js';
import { runSearch } from '../src/commands/search.js';
import { runFind } from '../src/commands/find.js';
import { runUsages } from '../src/commands/usages.js';
import { runCall } from '../src/commands/callgraph.js';
import { runImpact } from '../src/commands/impact.js';
import { runExplain } from '../src/commands/explain.js';
import { runHistory } from '../src/commands/history.js';
import { runAnalyze } from '../src/commands/analyze.js';
import { formatCandidates } from '../src/commands/result.js';
import { embed } from '../src/semantic/embed.js';
import { topicEmbedder } from './helpers/semantic-mock.js';

/** A non-git directory: syncSafe fails silently and never touches the test repo. */
let repoPath: string;

beforeAll(() => {
  repoPath = mkdtempSync(join(tmpdir(), 'deepindex-commands-'));
});

afterAll(() => {
  rmSync(repoPath, { recursive: true, force: true });
});

describe('formatCandidates', () => {
  it('formats same-file ambiguous candidates with their 1-based line', () => {
    expect(
      formatCandidates([
        { id: 1, name: 'render', kind: 'method', path: 'src/a.ts', startLine: 4, endLine: 6, startCol: 0, endCol: 0, exported: false },
        { id: 2, name: 'render', kind: 'method', path: 'src/a.ts', startLine: 9, endLine: 11, startCol: 0, endCol: 0, exported: false },
      ])
    ).toBe('src/a.ts:render (line 5), src/a.ts:render (line 10)');
  });
});

describe('runRetrieve', () => {
  let db: Database.Database;

  beforeEach(() => {
    db = makeRefDb();
    const file = addFile(db, 'src/auth.ts');
    addSymbol(db, file, 'login', { startLine: 0, endLine: 10 });
  });

  afterEach(() => {
    db.close();
  });

  it('emits the API hits as JSON', () => {
    const result = runRetrieve(db, { query: 'auth', json: true, repoPath });
    expect(result.exitCode).toBe(0);
    expect(result.error).toBeUndefined();
    const parsed = JSON.parse(result.output) as Array<{ path: string; score: number }>;
    expect(parsed.length).toBeGreaterThan(0);
    expect(parsed[0]).toHaveProperty('path');
    expect(parsed[0]).toHaveProperty('score');
    expect(parsed[0]!.path).toBe('src/auth.ts');
  });

  it('emits one deterministic text line per hit', () => {
    const result = runRetrieve(db, { query: 'auth', topK: 5, repoPath });
    expect(result.exitCode).toBe(0);
    expect(result.output).toContain('src/auth.ts');
    expect(result.output).toMatch(/score=\d+\.\d{3}/);
    expect(result.output.split('\n')).toHaveLength(1);
  });

  it('rejects a non-positive or non-numeric --top-k with exit 2', () => {
    for (const topK of ['0', '-1', 'nope']) {
      const result = runRetrieve(db, { query: 'auth', topK, repoPath });
      expect(result.exitCode).toBe(2);
      expect(result.output).toBe('');
      expect(result.error).toMatch(/invalid --top-k/);
    }
  });
});

describe('runSearch', () => {
  let db: Database.Database;

  beforeEach(() => {
    db = makeRefDb();
    db.prepare(
      'INSERT INTO entities (id, type, name, content) VALUES (?, ?, ?, ?)'
    ).run('entity-1', 'decision', 'auth decision', 'we chose auth tokens');
  });

  afterEach(() => {
    db.close();
  });

  it('--lexical emits lexical entity hits in the existing text shape', async () => {
    const result = await runSearch(db, {
      query: 'auth',
      limit: 10,
      lexical: true,
      repoPath,
    });
    expect(result.exitCode).toBe(0);
    expect(result.output).toContain('[decision] auth decision');
    expect(result.output).toMatch(/rank -?\d+\.\d{2}/);
  });

  it('--lexical emits the API hits as JSON with the mode envelope', async () => {
    const result = await runSearch(db, {
      query: 'auth',
      limit: 10,
      lexical: true,
      json: true,
      repoPath,
    });
    expect(result.exitCode).toBe(0);
    const parsed = JSON.parse(result.output) as {
      mode: string;
      degraded: boolean;
      results: Array<{ type: string; name: string }>;
    };
    expect(parsed.mode).toBe('lexical');
    expect(parsed.degraded).toBe(false);
    expect(parsed.results[0]!.name).toBe('auth decision');
  });

  it('defaults to lexical when the vector layer is not ready, with a degraded reason', async () => {
    // "Not cached" is a property of the test, not of the developer's machine.
    const emptyCache = mkdtempSync(join(tmpdir(), 'deepindex-search-empty-'));
    const savedCache = process.env.DEEPINDEX_MODEL_CACHE_DIR;
    const savedPath = process.env.DEEPINDEX_MODEL_PATH;
    process.env.DEEPINDEX_MODEL_CACHE_DIR = emptyCache;
    delete process.env.DEEPINDEX_MODEL_PATH;
    try {
      const result = await runSearch(db, {
        query: 'auth',
        limit: 10,
        json: true,
        repoPath,
      });
      expect(result.exitCode).toBe(0);
      const parsed = JSON.parse(result.output) as {
        mode: string;
        degraded: boolean;
        degraded_reason?: string;
        results: unknown[];
      };
      expect(parsed.mode).toBe('lexical');
      expect(parsed.degraded).toBe(true);
      expect(parsed.degraded_reason).toMatch(/semantic setup|model/);
      expect(parsed.results.length).toBeGreaterThan(0);
    } finally {
      if (savedCache === undefined) delete process.env.DEEPINDEX_MODEL_CACHE_DIR;
      else process.env.DEEPINDEX_MODEL_CACHE_DIR = savedCache;
      if (savedPath !== undefined) process.env.DEEPINDEX_MODEL_PATH = savedPath;
      rmSync(emptyCache, { recursive: true, force: true });
    }
  });

  it('defaults to hybrid when vectors are ready', async () => {
    const readyRepo = mkdtempSync(join(tmpdir(), 'deepindex-search-ready-'));
    const modelDir = join(readyRepo, 'models', 'minilm');
    for (const rel of ['config.json', 'tokenizer.json', 'onnx/model.onnx']) {
      mkdirSync(join(modelDir, rel, '..'), { recursive: true });
      writeFileSync(join(modelDir, rel), '{}');
    }
    const savedPath = process.env.DEEPINDEX_MODEL_PATH;
    process.env.DEEPINDEX_MODEL_PATH = modelDir;
    const readyDb = makeRefDb();
    try {
      readyDb
        .prepare('INSERT INTO entities (id, type, name, content) VALUES (?, ?, ?, ?)')
        .run('e-ready', 'decision', 'auth decision', 'we chose auth tokens');
      await embed(readyDb, { rootDir: readyRepo, embedder: topicEmbedder() });

      const result = await runSearch(readyDb, {
        query: 'auth',
        limit: 10,
        repoPath: readyRepo,
        embedder: topicEmbedder(),
      });
      expect(result.exitCode).toBe(0);
      expect(result.output).toContain('[entity] auth decision');
      expect(result.output).toMatch(/score -?\d+\.\d{3}/);
    } finally {
      readyDb.close();
      if (savedPath === undefined) delete process.env.DEEPINDEX_MODEL_PATH;
      else process.env.DEEPINDEX_MODEL_PATH = savedPath;
      rmSync(readyRepo, { recursive: true, force: true });
    }
  });

  it('rejects an invalid --limit with exit 2', async () => {
    for (const limit of ['0', '-3', 'abc']) {
      const result = await runSearch(db, { query: 'auth', limit, repoPath });
      expect(result.exitCode).toBe(2);
      expect(result.error).toMatch(/invalid --limit/);
    }
  });
});

// ---------------------------------------------------------------------------
// Task 7.2: symbol query and impact verbs.

/**
 * Fixture shared by the query verbs.
 *
 * src/a.ts   foo (duplicated in src/c.ts → ambiguous), uniqueFn, Widget
 * src/b.ts   bar — calls foo and uniqueFn, plus a non-call reference to uniqueFn
 * tests/foo.test.ts — calls foo
 */
function buildCodeDb(): Database.Database {
  const db = makeRefDb();
  const a = addFile(db, 'src/a.ts');
  const fooA = addSymbol(db, a, 'foo', { kind: 'function', startLine: 0, endLine: 4 });
  const uniqueFn = addSymbol(db, a, 'uniqueFn', { kind: 'function', startLine: 6, endLine: 9 });
  addSymbol(db, a, 'Widget', { kind: 'class', startLine: 11, endLine: 21 });

  const b = addFile(db, 'src/b.ts');
  const bar = addSymbol(db, b, 'bar', { kind: 'function', startLine: 0, endLine: 20 });
  addRef(db, b, fooA, { name: 'foo', kind: 'call', fromSymbolId: bar, line: 12 });
  addRef(db, b, uniqueFn, { name: 'uniqueFn', kind: 'call', fromSymbolId: bar, line: 13 });
  addRef(db, b, uniqueFn, { name: 'uniqueFn', kind: 'reference', fromSymbolId: bar, line: 14 });

  const testFile = addFile(db, 'tests/foo.test.ts');
  const testFn = addSymbol(db, testFile, 'testsFoo', { kind: 'function', startLine: 0, endLine: 8 });
  addRef(db, testFile, fooA, { name: 'foo', kind: 'call', fromSymbolId: testFn, line: 3 });

  const c = addFile(db, 'src/c.ts');
  addSymbol(db, c, 'foo', { kind: 'function', startLine: 0, endLine: 4 });
  return db;
}

describe('runFind', () => {
  let db: Database.Database;

  beforeEach(() => {
    db = buildCodeDb();
  });

  afterEach(() => {
    db.close();
  });

  it('emits the API symbol definitions as JSON', () => {
    const result = runFind(db, { query: 'foo', json: true });
    expect(result.exitCode).toBe(0);
    const parsed = JSON.parse(result.output) as Array<{ name: string; path: string; startLine: number }>;
    // `foo` matches both exact declarations plus the `testsFoo` substring, ranked after them.
    expect(parsed).toHaveLength(3);
    expect(parsed.map((row) => row.path)).toEqual(['src/a.ts', 'src/c.ts', 'tests/foo.test.ts']);
    expect(parsed[0]).toHaveProperty('startLine');
  });

  it('emits one deterministic path:line line per hit', () => {
    const result = runFind(db, { query: 'uniqueFn' });
    expect(result.exitCode).toBe(0);
    expect(result.output).toBe('[function] uniqueFn  src/a.ts:7');
  });

  it('returns success with empty output for an unknown query', () => {
    const result = runFind(db, { query: 'nothing-matches-this' });
    expect(result.exitCode).toBe(0);
    expect(result.output).toBe('');
    expect(result.error).toBeUndefined();
  });

  it('rejects an invalid --limit with exit 2', () => {
    const result = runFind(db, { query: 'foo', limit: '0' });
    expect(result.exitCode).toBe(2);
    expect(result.error).toMatch(/invalid --limit/);
  });
});

describe('runUsages', () => {
  let db: Database.Database;

  beforeEach(() => {
    db = buildCodeDb();
  });

  afterEach(() => {
    db.close();
  });

  it('emits the symbol context as JSON with a truthful usage page', () => {
    const result = runUsages(db, { symbol: 'uniqueFn', json: true });
    expect(result.exitCode).toBe(0);
    const parsed = JSON.parse(result.output) as {
      symbol: { name: string };
      usages: { total: number; items: Array<{ path: string; line: number; kind: string }> };
    };
    expect(parsed.symbol.name).toBe('uniqueFn');
    expect(parsed.usages.total).toBe(2);
    expect(parsed.usages.items[0]).toMatchObject({ path: 'src/b.ts', line: 13, kind: 'call' });
  });

  it('filters to call/new/jsx kinds with --calls-only', () => {
    const result = runUsages(db, { symbol: 'uniqueFn', callsOnly: true, json: true });
    const parsed = JSON.parse(result.output) as { usages: { total: number } };
    expect(parsed.usages.total).toBe(1);
  });

  it('emits path:line:col with kind and confidence as text', () => {
    const result = runUsages(db, { symbol: 'uniqueFn', callsOnly: true });
    expect(result.exitCode).toBe(0);
    expect(result.output).toBe('src/b.ts:13:0  call  exact');
  });

  it('reports an ambiguous target as exit 2 with candidates', () => {
    const result = runUsages(db, { symbol: 'foo' });
    expect(result.exitCode).toBe(2);
    expect(result.error).toMatch(/ambiguous symbol: foo/);
    expect(result.error).toContain('src/a.ts:foo');
    expect(result.error).toContain('src/c.ts:foo');
  });

  it('reports an unknown target as exit 2', () => {
    const result = runUsages(db, { symbol: 'no-such-symbol' });
    expect(result.exitCode).toBe(2);
    expect(result.error).toMatch(/symbol not found/);
  });
});

describe('runCall', () => {
  let db: Database.Database;

  beforeEach(() => {
    db = buildCodeDb();
  });

  afterEach(() => {
    db.close();
  });

  it('emits the callers API page as JSON', () => {
    const result = runCall(db, 'callers', { symbol: 'uniqueFn', json: true });
    expect(result.exitCode).toBe(0);
    const parsed = JSON.parse(result.output) as {
      total: number;
      items: Array<{
        symbol: { name: string; path: string };
        callSitePath: string;
        line: number;
        via: string;
      }>;
    };
    expect(parsed.total).toBe(1);
    expect(parsed.items[0]).toMatchObject({
      symbol: { name: 'bar', path: 'src/b.ts' },
      callSitePath: 'src/b.ts',
      line: 13,
      via: 'call',
    });
  });

  it('emits the callees API page as JSON', () => {
    const result = runCall(db, 'callees', { symbol: 'bar', json: true });
    expect(result.exitCode).toBe(0);
    const parsed = JSON.parse(result.output) as {
      items: Array<{ symbol: { name: string }; callSitePath: string }>;
    };
    expect(parsed.items.map((hit) => hit.symbol.name)).toEqual(['foo', 'uniqueFn']);
    expect(parsed.items.map((hit) => hit.callSitePath)).toEqual(['src/b.ts', 'src/b.ts']);
  });

  it('renders callees as call-site -> definition lines', () => {
    const result = runCall(db, 'callees', { symbol: 'bar' });
    expect(result.exitCode).toBe(0);
    expect(result.output).toBe(
      'src/b.ts:12 -> src/a.ts:foo  call  exact\n' +
        'src/b.ts:13 -> src/a.ts:uniqueFn  call  exact'
    );
  });

  it('renders callers as path:line kind confidence lines', () => {
    const result = runCall(db, 'callers', { symbol: 'uniqueFn' });
    expect(result.output).toBe('src/b.ts:13  bar  call  exact');
  });

  it('rejects ambiguous targets with exit 2', () => {
    for (const direction of ['callers', 'callees'] as const) {
      const result = runCall(db, direction, { symbol: 'foo' });
      expect(result.exitCode).toBe(2);
      expect(result.error).toMatch(/ambiguous symbol/);
    }
  });

  it('rejects unknown targets with exit 2', () => {
    const result = runCall(db, 'callers', { symbol: 'no-such-symbol' });
    expect(result.exitCode).toBe(2);
    expect(result.error).toMatch(/symbol not found/);
  });
});

describe('runImpact', () => {
  let db: Database.Database;

  beforeEach(() => {
    db = buildCodeDb();
  });

  afterEach(() => {
    db.close();
  });

  it('emits the impact API report as JSON', () => {
    const result = runImpact(db, { symbol: 'uniqueFn', json: true });
    expect(result.exitCode).toBe(0);
    const parsed = JSON.parse(result.output) as {
      symbol: { name: string };
      directCallers: Array<{ symbol: { name: string } }>;
      affectedFiles: Array<{ path: string; reason: string }>;
      breakingChange: string;
      confidence: string;
    };
    expect(parsed.symbol.name).toBe('uniqueFn');
    expect(parsed.directCallers[0]!.symbol.name).toBe('bar');
    expect(parsed.affectedFiles).toContainEqual({ path: 'src/b.ts', reason: 'caller' });
    expect(parsed.breakingChange).toBe('possible');
    expect(parsed.confidence).toBe('exact');
  });

  it('emits a deterministic summary plus affected rows', () => {
    const result = runImpact(db, { symbol: 'uniqueFn', depth: 2 });
    expect(result.exitCode).toBe(0);
    expect(result.output).toContain('symbol: src/a.ts:uniqueFn (function)');
    expect(result.output).toContain('breaking change: possible');
    expect(result.output).toContain('direct callers: 1');
    expect(result.output).toContain('caller src/b.ts:13  bar');
    expect(result.output).toContain('affected src/b.ts (caller)');
  });

  it('rejects an invalid --depth with exit 2', () => {
    const result = runImpact(db, { symbol: 'uniqueFn', depth: 'nope' });
    expect(result.exitCode).toBe(2);
    expect(result.error).toMatch(/invalid --depth/);
  });

  it('rejects an unknown target with exit 2', () => {
    const result = runImpact(db, { symbol: 'no-such-symbol' });
    expect(result.exitCode).toBe(2);
    expect(result.error).toMatch(/symbol not found/);
  });
});

// ---------------------------------------------------------------------------
// Task 7.3: explain, history and analysis verbs.

describe('runExplain', () => {
  let db: Database.Database;

  beforeEach(() => {
    db = buildCodeDb();
  });

  afterEach(() => {
    db.close();
  });

  it('emits the explain API result as JSON', () => {
    const result = runExplain(db, {
      symbol: 'uniqueFn',
      repoPath,
      history: false,
      json: true,
    });
    expect(result.exitCode).toBe(0);
    const parsed = JSON.parse(result.output) as {
      target: { name: string };
      risk: { level: string };
      budget: { usedTokens: number; truncated: boolean };
      usages: { total: number };
    };
    expect(parsed.target.name).toBe('uniqueFn');
    expect(parsed.risk.level).toBe('medium');
    expect(parsed.usages.total).toBe(2);
    expect(parsed.budget).toHaveProperty('usedTokens');
    expect(parsed.budget.truncated).toBe(false);
  });

  it('emits a deterministic summary as text', () => {
    const result = runExplain(db, {
      symbol: 'uniqueFn',
      repoPath,
      history: false,
    });
    expect(result.exitCode).toBe(0);
    expect(result.output).toContain('symbol: src/a.ts:uniqueFn (function)');
    expect(result.output).toContain('risk: medium (breaking change possible)');
    expect(result.output).toContain('confidence: exact');
    expect(result.output).toContain('usages: 2');
    expect(result.output).toContain('impact: breaking=possible files=1 tests=0');
    expect(result.output).toContain('budget: used=');
  });

  it('reports a truncated response when the budget is zero', () => {
    const result = runExplain(db, {
      symbol: 'uniqueFn',
      repoPath,
      history: false,
      budget: 0,
      json: true,
    });
    const parsed = JSON.parse(result.output) as { budget: { truncated: boolean } };
    expect(parsed.budget.truncated).toBe(true);
  });

  it('reports ambiguous and unknown targets as exit 2', () => {
    const ambiguous = runExplain(db, { symbol: 'foo', repoPath, history: false });
    expect(ambiguous.exitCode).toBe(2);
    expect(ambiguous.error).toMatch(/ambiguous symbol/);

    const missing = runExplain(db, { symbol: 'no-such-symbol', repoPath, history: false });
    expect(missing.exitCode).toBe(2);
    expect(missing.error).toMatch(/symbol not found/);
  });

  it('rejects an invalid --budget with exit 2', () => {
    const result = runExplain(db, { symbol: 'uniqueFn', budget: 'nope', history: false });
    expect(result.exitCode).toBe(2);
    expect(result.error).toMatch(/invalid --budget/);
  });
});

describe('runHistory', () => {
  let db: Database.Database;
  const sha = 'a'.repeat(40);

  beforeEach(() => {
    db = buildCodeDb();
    const file = db
      .prepare('SELECT id FROM files WHERE path = ?')
      .get('src/a.ts') as { id: number };
    addCommitFile(db, sha, file.id, '2026-01-01T00:00:00Z');
  });

  afterEach(() => {
    db.close();
  });

  it('emits a file history page for --path', () => {
    const result = runHistory(db, {
      target: 'src/a.ts',
      path: true,
      repoPath,
      json: true,
    });
    expect(result.exitCode).toBe(0);
    const parsed = JSON.parse(result.output) as {
      total: number;
      items: Array<{ sha: string; confidence: string }>;
    };
    expect(parsed.total).toBe(1);
    expect(parsed.items[0]!.sha).toBe(sha);
    expect(parsed.items[0]!.confidence).toBe('file-level');
  });

  it('emits a symbol timeline (file-level fallback) as JSON', () => {
    const result = runHistory(db, { target: 'uniqueFn', repoPath, json: true });
    expect(result.exitCode).toBe(0);
    const parsed = JSON.parse(result.output) as {
      symbol: { name: string };
      commits: Array<{ sha: string; confidence: string }>;
    };
    expect(parsed.symbol.name).toBe('uniqueFn');
    expect(parsed.commits[0]!.sha).toBe(sha);
    expect(parsed.commits[0]!.confidence).toBe('file-level');
  });

  it('renders one deterministic line per commit', () => {
    const result = runHistory(db, { target: 'src/a.ts', path: true, repoPath });
    expect(result.exitCode).toBe(0);
    expect(result.output).toBe(`aaaaaaaa  ${'2026-01-01T00:00:00Z'}  test  commit ${sha}`);
  });

  it('reports ambiguous and unknown symbols as exit 2', () => {
    const ambiguous = runHistory(db, { target: 'foo', repoPath });
    expect(ambiguous.exitCode).toBe(2);
    expect(ambiguous.error).toMatch(/ambiguous symbol/);

    const missing = runHistory(db, { target: 'no-such-symbol', repoPath });
    expect(missing.exitCode).toBe(2);
    expect(missing.error).toMatch(/symbol not found/);
  });

  it('rejects an invalid --limit with exit 2', () => {
    const result = runHistory(db, { target: 'src/a.ts', path: true, limit: '0' });
    expect(result.exitCode).toBe(2);
    expect(result.error).toMatch(/invalid --limit/);
  });
});

describe('runAnalyze', () => {
  let db: Database.Database;

  beforeEach(() => {
    db = buildCodeDb();
    const fileId = (path: string): number =>
      (db.prepare('SELECT id FROM files WHERE path = ?').get(path) as { id: number }).id;
    const a = fileId('src/a.ts');
    const b = fileId('src/b.ts');
    addImport(db, b, a);
    addImport(db, a, b);

    const symbolId = (name: string): number =>
      (db.prepare('SELECT id FROM symbols WHERE name = ? ORDER BY id ASC LIMIT 1').get(name) as {
        id: number;
      }).id;
    const insertPrint = db.prepare(
      'INSERT INTO symbol_fingerprints (symbol_id, hash, token_count) VALUES (?, ?, ?)'
    );
    insertPrint.run(symbolId('uniqueFn'), '0000000000000001', 10);
    insertPrint.run(symbolId('Widget'), '0000000000000001', 10);
  });

  afterEach(() => {
    db.close();
  });

  it('finds dead exported symbols', () => {
    const result = runAnalyze(db, { kind: 'dead-code', json: true });
    expect(result.exitCode).toBe(0);
    const parsed = JSON.parse(result.output) as {
      total: number;
      items: Array<{ symbols: Array<{ name: string }> }>;
    };
    // Widget (src/a.ts) and bar (src/b.ts) are exported, unreferenced, and in imported files.
    expect(parsed.total).toBe(2);
    expect(parsed.items[0]!.symbols[0]!.name).toBe('Widget');

    const text = runAnalyze(db, { kind: 'dead-code' });
    expect(text.output).toContain('src/a.ts:Widget');
  });

  it('lists import cycles', () => {
    const result = runAnalyze(db, { kind: 'cycles', json: true });
    const parsed = JSON.parse(result.output) as Array<{ files: string[]; kind: string }>;
    expect(parsed).toHaveLength(1);
    expect(parsed[0]).toEqual({ files: ['src/a.ts', 'src/b.ts'], kind: 'import' });

    const text = runAnalyze(db, { kind: 'cycles' });
    expect(text.output).toContain('import cycle: src/a.ts -> src/b.ts');
  });

  it('pages import cycles by offset beyond the 200-cycle limit', () => {
    db.prepare('DELETE FROM imports').run();
    for (let i = 0; i < 250; i++) {
      const dir = `src/cycle${String(i).padStart(3, '0')}`;
      const a = addFile(db, `${dir}/a.ts`);
      const b = addFile(db, `${dir}/b.ts`);
      addImport(db, a, b);
      addImport(db, b, a);
    }

    const result = runAnalyze(db, { kind: 'cycles', limit: 20, offset: 200, json: true });

    expect(result.exitCode).toBe(0);
    const parsed = JSON.parse(result.output) as Array<{ files: string[] }>;
    expect(parsed).toHaveLength(20);
    expect(parsed[0]!.files[0]).toBe('src/cycle200/a.ts');
  });

  it('ranks hotspots', () => {
    const result = runAnalyze(db, { kind: 'hotspots', json: true, limit: 5 });
    const parsed = JSON.parse(result.output) as {
      total: number;
      items: Array<{ symbol: { name: string }; score: number; fanIn: number }>;
    };
    expect(parsed.total).toBe(6);
    expect(parsed.items[0]).toHaveProperty('score');
    expect(parsed.items[0]).toHaveProperty('fanIn');

    const text = runAnalyze(db, { kind: 'hotspots', limit: 5 });
    expect(text.output).toMatch(/score=\d+/);
  });

  it('reports module architecture', () => {
    const result = runAnalyze(db, { kind: 'architecture', json: true });
    const parsed = JSON.parse(result.output) as {
      files: Array<{ path: string; imports: string[] }>;
      modules: Array<{ name: string }>;
    };
    expect(parsed.files).toContainEqual({ path: 'src/a.ts', imports: ['src/b.ts'] });
    expect(parsed.modules.map((module) => module.name)).toEqual(['src', 'tests']);

    const text = runAnalyze(db, { kind: 'architecture' });
    expect(text.output).toContain('files: 2');
    expect(text.output).toContain('modules: 2');
    expect(text.output).toContain('entry points:');
  });

  it('finds similar symbols by fingerprint', () => {
    const result = runAnalyze(db, { kind: 'similar', target: 'uniqueFn', json: true });
    const parsed = JSON.parse(result.output) as {
      items: Array<{ symbol: { name: string }; similarity: number }>;
    };
    expect(parsed.items[0]!.symbol.name).toBe('Widget');
    expect(parsed.items[0]!.similarity).toBe(1);

    const text = runAnalyze(db, { kind: 'similar', target: 'uniqueFn' });
    expect(text.output).toBe('src/a.ts:Widget  similarity=1.000');
  });

  it('requires a target for similar and rejects unknown kinds', () => {
    const missing = runAnalyze(db, { kind: 'similar' });
    expect(missing.exitCode).toBe(2);
    expect(missing.error).toMatch(/requires a target symbol/);

    const ambiguous = runAnalyze(db, { kind: 'similar', target: 'foo' });
    expect(ambiguous.exitCode).toBe(2);
    expect(ambiguous.error).toMatch(/ambiguous symbol/);

    const unknown = runAnalyze(db, { kind: 'vibes' });
    expect(unknown.exitCode).toBe(2);
    expect(unknown.error).toMatch(/unknown kind: vibes/);
  });

  it('rejects an invalid --limit with exit 2', () => {
    const result = runAnalyze(db, { kind: 'hotspots', limit: '0' });
    expect(result.exitCode).toBe(2);
    expect(result.error).toMatch(/invalid --limit/);
  });
});
