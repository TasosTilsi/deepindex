import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type Database from 'better-sqlite3';
import type { ExplainResult } from '../src/types.js';
import {
  makeRefDb,
  addFile,
  addSymbol,
  addRef,
  addImport,
  addEdge,
  addCommitFile,
} from './helpers/ref-db.js';
import { createGitFixture } from './helpers/git-fixture.js';
import { explain } from '../src/explain.js';
import { buildGraph } from '../src/graph/build.js';
import { initDb } from '../src/graph/db.js';

/** Insert one SQL query for a file and return its id. */
function addQuery(db: Database.Database, fileId: number, sql: string): number {
  const info = db
    .prepare('INSERT INTO sql_queries (query_text, file_id) VALUES (?, ?)')
    .run(sql, fileId);
  return Number(info.lastInsertRowid);
}

/** The real approximate response cost, excluding the `budget` field itself. */
function responseTokens(result: ExplainResult): number {
  const { budget, ...withoutBudget } = result;
  void budget;
  return Math.ceil(JSON.stringify(withoutBudget).length / 4);
}

/** A target with `callers` distinct direct (and therefore transitive) callers. */
function fanInDb(callers: number): Database.Database {
  const db = makeRefDb();
  const targetFile = addFile(db, 'src/lib/target.ts');
  const targetId = addSymbol(db, targetFile, 'target', {
    exported: false,
    startLine: 0,
    endLine: 0,
  });
  const callerFile = addFile(db, 'src/app/callers.ts');
  for (let i = 0; i < callers; i++) {
    const callerId = addSymbol(db, callerFile, `caller-${i}`, {
      startLine: i,
      endLine: i,
    });
    addRef(db, callerFile, targetId, {
      name: 'target',
      kind: 'call',
      fromSymbolId: callerId,
      line: i + 1,
    });
  }
  return db;
}

describe('explain', () => {
  let db: Database.Database;
  let tempDirs: string[];

  beforeEach(() => {
    db = makeRefDb();
    tempDirs = [];
  });

  afterEach(() => {
    db.close();
    for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
  });

  function tempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  it('builds every section in the fixed order', () => {
    const repo = createGitFixture();
    tempDirs.push(repo);

    const mathFile = addFile(db, 'src/math.ts');
    const mathContent = readFileSync(join(repo, 'src/math.ts'));
    db.prepare('UPDATE files SET hash = ? WHERE id = ?').run(
      createHash('sha256').update(mathContent).digest('hex'),
      mathFile
    );
    const addId = addSymbol(db, mathFile, 'add', { startLine: 0, endLine: 0 });
    const helperId = addSymbol(db, mathFile, 'helper', { startLine: 3, endLine: 3 });

    // A same-name symbol in another file exercises `definitions` while the
    // path-qualified target still resolves unambiguously.
    const otherFile = addFile(db, 'src/other.ts');
    addSymbol(db, otherFile, 'add', { startLine: 0, endLine: 0 });

    const useFile = addFile(db, 'src/app/use.ts');
    const useId = addSymbol(db, useFile, 'use');
    addRef(db, useFile, addId, { name: 'add', kind: 'call', fromSymbolId: useId, line: 5 });
    addRef(db, mathFile, helperId, { name: 'helper', kind: 'call', fromSymbolId: addId, line: 4 });

    const usersQuery = addQuery(db, mathFile, 'SELECT * FROM users');
    const ordersQuery = addQuery(db, mathFile, 'SELECT * FROM orders');
    const link = db.prepare('INSERT INTO query_tables (query_id, table_name) VALUES (?, ?)');
    link.run(usersQuery, 'users');
    link.run(usersQuery, 'accounts');
    link.run(ordersQuery, 'orders');
    link.run(ordersQuery, 'users');

    db.prepare('INSERT INTO requirement_code_links (symbol_id, req_id) VALUES (?, ?)').run(
      addId,
      'REQ-2'
    );
    db.prepare('INSERT INTO requirement_code_links (symbol_id, req_id) VALUES (?, ?)').run(
      addId,
      'REQ-1'
    );

    const result = explain(db, repo, 'src/math.ts:add');

    expect(result).not.toBeNull();
    expect('target' in result!).toBe(true);
    const r = result as ExplainResult;

    // Fixed section order, history included by default.
    expect(Object.keys(r)).toEqual([
      'target',
      'definitions',
      'definitionsTotal',
      'usages',
      'callers',
      'callees',
      'impact',
      'history',
      'dataflow',
      'requirements',
      'risk',
      'confidence',
      'budget',
    ]);

    expect(r.target).toMatchObject({ id: addId, name: 'add', path: 'src/math.ts' });
    expect(r.definitions.map((d) => d.path)).toEqual(['src/math.ts', 'src/other.ts']);
    expect(r.definitionsTotal).toBe(2);

    expect(r.usages.total).toBe(1);
    expect(r.usages.items[0]).toMatchObject({
      path: 'src/app/use.ts',
      line: 5,
      kind: 'call',
      confidence: 'exact',
    });
    expect(r.usages.items[0]!.enclosing?.name).toBe('use');
    expect(r.usages.omitted).toBe(0);

    expect(r.callers.total).toBe(1);
    expect(r.callers.items[0]!.symbol.name).toBe('use');
    expect(r.callers.omitted).toBe(0);

    expect(r.callees.total).toBe(1);
    expect(r.callees.items[0]!.symbol.name).toBe('helper');
    expect(r.callees.omitted).toBe(0);

    expect(r.impact.breakingChange).toBe('likely');
    expect(r.impact.directCallers.map((c) => c.symbol.name)).toEqual(['use']);

    expect(r.history).toBeDefined();
    expect(r.history!.symbol.id).toBe(addId);
    expect(r.history!.commits.length).toBeGreaterThanOrEqual(1);
    expect(r.history!.commits.some((c) => c.message.includes('initial'))).toBe(true);
    expect(r.history!.commits.every((c) => c.confidence === 'exact')).toBe(true);

    expect(r.dataflow).toEqual({ tables: ['accounts', 'orders', 'users'], queries: 2 });
    expect(r.requirements).toEqual(['REQ-1', 'REQ-2']);

    expect(r.risk.level).toBe('high');
    expect(r.risk.reasons).toContain('breaking change likely');
    expect(r.confidence).toBe('exact');
    expect(r.budget.truncated).toBe(false);
    expect(r.budget.usedTokens).toBe(responseTokens(r));
    expect(r.budget.usedTokens).toBeGreaterThan(0);
  });

  it('omits history (and never needs a git repo) when history is false', () => {
    const file = addFile(db, 'src/a.ts');
    addSymbol(db, file, 'solo');
    addCommitFile(db, 'a'.repeat(40), file, '2024-01-01T00:00:00Z');

    const missingRepo = join(tmpdir(), `deepindex-explain-no-git-${process.pid}-${Date.now()}`);

    const result = explain(db, missingRepo, 'solo', { history: false });

    expect(result).not.toBeNull();
    expect('history' in result!).toBe(false);
    expect(JSON.stringify(result)).not.toContain('"history"');
  });

  it('reports the whole response cost and truncates against a tiny budget', () => {
    const file = addFile(db, 'src/a.ts');
    const targetId = addSymbol(db, file, 'hot', { startLine: 0, endLine: 0 });

    // Eight extra same-name definitions.
    for (let i = 0; i < 8; i++) {
      const extra = addFile(db, `src/def-${i}.ts`);
      addSymbol(db, extra, 'hot', { startLine: 0, endLine: 0 });
    }

    // Thirty usages, all from one caller file.
    const useFile = addFile(db, 'src/use.ts');
    const callerId = addSymbol(db, useFile, 'use');
    for (let i = 0; i < 30; i++) {
      addRef(db, useFile, targetId, {
        name: 'hot',
        kind: 'call',
        fromSymbolId: callerId,
        line: i + 1,
      });
    }

    // Fifteen callees.
    for (let i = 0; i < 15; i++) {
      const calleeId = addSymbol(db, file, `callee-${i}`, { startLine: i + 10, endLine: i + 10 });
      addRef(db, file, calleeId, { name: `callee-${i}`, kind: 'call', fromSymbolId: targetId, line: i + 1 });
    }

    const result = explain(db, tempDir('deepindex-explain-budget-'), targetId, {
      budgetTokens: 80,
      history: false,
    });
    expect(result).not.toBeNull();
    const r = result as ExplainResult;

    // 80 tokens cannot hold the mandatory skeleton, so everything optional is cut
    // and the reported cost is the truthful (larger) serialized size.
    expect(r.budget.truncated).toBe(true);
    expect(r.budget.usedTokens).toBe(responseTokens(r));
    expect(r.budget.usedTokens).toBeGreaterThan(80);

    expect(r.usages.total).toBe(30);
    expect(r.usages.items).toHaveLength(0);
    expect(r.usages.omitted).toBe(30);

    expect(r.callers.total).toBe(30);
    expect(r.callers.items).toHaveLength(0);
    expect(r.callers.omitted).toBe(30);

    expect(r.callees.total).toBe(15);
    expect(r.callees.items).toHaveLength(0);
    expect(r.callees.omitted).toBe(15);

    expect(r.definitions).toHaveLength(0);
    expect(r.impact.directCallers).toHaveLength(0);
    expect(r.impact.transitiveCallers.byDepth).toEqual([]);
    expect(r.impact.transitiveCallers.total).toBe(1);

    // Silent truncation has an explicit signal.
    expect(r.budget.dropped).toBeDefined();
    expect(r.budget.dropped!.usages).toBeGreaterThan(0);
    expect(r.budget.dropped!.callers).toBeGreaterThan(0);
    expect(r.budget.dropped!.callees).toBeGreaterThan(0);
    expect(r.budget.dropped!.impactTransitive).toBeGreaterThan(0);
  });

  it('fits the real serialized response when the budget is comfortably larger', () => {
    const file = addFile(db, 'src/a.ts');
    const targetId = addSymbol(db, file, 'small', { startLine: 0, endLine: 0 });
    const useFile = addFile(db, 'src/use.ts');
    const useId = addSymbol(db, useFile, 'use');
    addRef(db, useFile, targetId, { name: 'small', fromSymbolId: useId, line: 1 });

    const repo = tempDir('deepindex-explain-roomy-');
    const result = explain(db, repo, targetId, {
      budgetTokens: 4_000,
      history: false,
    }) as ExplainResult;

    expect(result.budget.truncated).toBe(false);
    expect(result.budget.dropped).toBeUndefined();
    expect(result.budget.usedTokens).toBe(responseTokens(result));
    expect(result.budget.usedTokens).toBeLessThanOrEqual(4_000);

    // A negative budget falls back to the 4,000 default.
    const fallback = explain(db, repo, targetId, {
      budgetTokens: -1,
      history: false,
    }) as ExplainResult;
    expect(fallback.budget.truncated).toBe(false);
    expect(fallback.budget.usedTokens).toBe(responseTokens(fallback));
  });

  it('treats budget 0 as the minimal skeleton with a truthful cost', () => {
    const file = addFile(db, 'src/a.ts');
    const targetId = addSymbol(db, file, 'zero', { startLine: 0, endLine: 0 });
    const useFile = addFile(db, 'src/use.ts');
    const useId = addSymbol(db, useFile, 'use');
    addRef(db, useFile, targetId, { name: 'zero', fromSymbolId: useId, line: 1 });

    const result = explain(db, tempDir('deepindex-explain-zero-'), targetId, {
      budgetTokens: 0,
      history: false,
    }) as ExplainResult;

    expect(result.budget.truncated).toBe(true);
    expect(result.budget.usedTokens).toBe(responseTokens(result));
    expect(result.budget.usedTokens).toBeGreaterThan(0);
    expect(result.usages.items).toHaveLength(0);
    expect(result.usages.omitted).toBe(result.usages.total);
    expect(result.callers.items).toHaveLength(0);
    expect(result.budget.dropped).toBeDefined();
  });

  it('keeps transitiveCallers.omitted consistent after budget trimming', async () => {
    const files: Record<string, string> = {
      'src/target.ts': 'export function target() { return 1; }\n',
    };
    const callers = Array.from(
      { length: 30 },
      (_, i) => `export function caller${i}() { return target(); }`
    );
    files['src/callers.ts'] = `import { target } from './target.js';\n${callers.join('\n')}\n`;
    const dir = mkdtempSync(join(tmpdir(), 'deepindex-explain-budget-'));
    const db = initDb(join(dir, 'test.db'));
    try {
      for (const [rel, source] of Object.entries(files)) {
        mkdirSync(dirname(join(dir, rel)), { recursive: true });
        writeFileSync(join(dir, rel), source);
      }
      await buildGraph(db, dir);

      for (const budgetTokens of [0, 4_000]) {
        const outcome = explain(db, dir, 'target', { history: false, budgetTokens });
        expect(outcome).not.toBeNull();
        if (outcome === null || 'error' in outcome) throw new Error('unexpected outcome');
        // Non-vacuous: the omitted invariant below would hold trivially at total 0.
        expect(outcome.impact.transitiveCallers.total).toBe(30);
        const returned = outcome.impact.transitiveCallers.byDepth.reduce(
          (sum, group) => sum + group.symbols.length,
          0
        );
        expect(outcome.impact.transitiveCallers.omitted).toBe(
          outcome.impact.transitiveCallers.total - returned
        );
      }
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('uses distinct transitive callers for the fan-in thresholds', () => {
    const cases: { callers: number; level: 'low' | 'medium' | 'high'; reason: string | null }[] = [
      { callers: 4, level: 'low', reason: null },
      { callers: 5, level: 'medium', reason: 'fan-in 5 >= 5' },
      { callers: 19, level: 'medium', reason: 'fan-in 19 >= 5' },
      { callers: 20, level: 'high', reason: 'fan-in 20 >= 20' },
    ];

    for (const testCase of cases) {
      const local = fanInDb(testCase.callers);
      try {
        const result = explain(local, tempDir('deepindex-explain-fanin-'), 'target', {
          history: false,
        }) as ExplainResult;

        expect(result.impact.transitiveCallers.total).toBe(testCase.callers);
        expect(result.risk.level).toBe(testCase.level);
        if (testCase.reason === null) {
          expect(result.risk.reasons).toEqual([]);
        } else {
          expect(result.risk.reasons).toContain(testCase.reason);
        }
      } finally {
        local.close();
      }
    }
  });

  it('raises risk for a top hotspot with a positive score', () => {
    const targetFile = addFile(db, 'src/lib/cold.ts');
    const targetId = addSymbol(db, targetFile, 'cold', {
      exported: false,
      startLine: 0,
      endLine: 0,
    });
    const helperFile = addFile(db, 'src/other.ts');
    const helperId = addSymbol(db, helperFile, 'helper', { startLine: 0, endLine: 0 });
    // Complexity alone is not enough: the edge gives the hotspot a positive score.
    addEdge(db, helperId, targetId, 'calls');
    db.prepare('UPDATE symbols SET complexity = 100 WHERE id = ?').run(targetId);

    const result = explain(db, tempDir('deepindex-explain-hotspot-'), 'cold', {
      history: false,
    }) as ExplainResult;

    expect(result.risk.level).toBe('high');
    expect(result.risk.reasons).toContain('top 10% hotspot');
    expect(result.risk.reasons).not.toContain('breaking change likely');
  });

  it('budgets transitive callers, affected files and affected tests', () => {
    const targetFile = addFile(db, 'src/lib/hub.ts');
    const targetId = addSymbol(db, targetFile, 'hub', { startLine: 0, endLine: 0 });
    const callerFile = addFile(db, 'src/app/callers.ts');
    for (let i = 0; i < 30; i++) {
      const callerId = addSymbol(db, callerFile, `caller-${i}`, {
        startLine: i,
        endLine: i,
      });
      addRef(db, callerFile, targetId, {
        name: 'hub',
        kind: 'call',
        fromSymbolId: callerId,
        line: i + 1,
      });
    }
    for (let i = 0; i < 10; i++) {
      const importer = addFile(db, `src/importers/i-${i}.ts`);
      addImport(db, importer, targetFile);
      const testFile = addFile(db, `tests/hub-${i}.test.ts`);
      addImport(db, testFile, targetFile);
    }

    const repo = tempDir('deepindex-explain-hub-');
    const full = explain(db, repo, targetId, {
      history: false,
      budgetTokens: 20_000,
    }) as ExplainResult;
    const fullTransitive = full.impact.transitiveCallers.byDepth.reduce(
      (count, group) => count + group.symbols.length,
      0
    );

    const skeleton = explain(db, repo, targetId, {
      history: false,
      budgetTokens: 0,
    }) as ExplainResult;

    const result = explain(db, repo, targetId, {
      history: false,
      budgetTokens: skeleton.budget.usedTokens + 20,
    }) as ExplainResult;

    expect(fullTransitive).toBe(30);
    expect(full.impact.affectedFiles.length).toBeGreaterThan(10);
    expect(full.impact.affectedTests.length).toBe(10);

    expect(result.budget.truncated).toBe(true);
    expect(result.budget.usedTokens).toBe(responseTokens(result));
    expect(result.budget.usedTokens).toBeLessThanOrEqual(skeleton.budget.usedTokens + 20);

    // Totals stay truthful even when the lists are cut.
    expect(result.impact.transitiveCallers.total).toBe(30);

    const keptTransitive = result.impact.transitiveCallers.byDepth.reduce(
      (count, group) => count + group.symbols.length,
      0
    );
    expect(keptTransitive).toBeLessThan(fullTransitive);
    expect(result.impact.affectedFiles.length).toBeLessThan(
      full.impact.affectedFiles.length
    );
    expect(result.impact.affectedTests.length).toBeLessThan(
      full.impact.affectedTests.length
    );

    expect(result.budget.dropped?.impactTransitive).toBeGreaterThan(0);
    expect(result.budget.dropped?.affectedFiles).toBeGreaterThan(0);
    expect(result.budget.dropped?.affectedTests).toBeGreaterThan(0);
  });

  it('caps history at ten commits by default', () => {
    const file = addFile(db, 'src/a.ts');
    addSymbol(db, file, 'timed', { startLine: 0, endLine: 0 });
    for (let i = 0; i < 12; i++) {
      addCommitFile(
        db,
        String(i).padStart(40, '0'),
        file,
        `2024-01-${String(i + 1).padStart(2, '0')}T00:00:00Z`
      );
    }

    const result = explain(db, tempDir('deepindex-explain-history-cap-'), 'timed', {
      budgetTokens: 20_000,
    }) as ExplainResult;

    expect(result.history).toBeDefined();
    expect(result.history!.commits).toHaveLength(10);
  });

  it('returns null for unknown targets and reports ambiguity instead of guessing', () => {
    const a = addFile(db, 'src/a.ts');
    addSymbol(db, a, 'dup');
    const b = addFile(db, 'src/b.ts');
    addSymbol(db, b, 'dup');

    const missingRepo = tempDir('deepindex-explain-missing-');

    expect(explain(db, missingRepo, 'nope')).toBeNull();
    expect(explain(db, missingRepo, 9999)).toBeNull();

    const ambiguous = explain(db, missingRepo, 'dup');
    expect(ambiguous).toMatchObject({ error: 'ambiguous' });
    expect((ambiguous as { candidates: unknown[] }).candidates).toHaveLength(2);
  });

  it('is deterministic: two calls produce identical JSON', () => {
    const file = addFile(db, 'src/a.ts');
    const targetId = addSymbol(db, file, 'thing', { startLine: 0, endLine: 0 });
    const useFile = addFile(db, 'src/use.ts');
    const useId = addSymbol(db, useFile, 'use');
    addRef(db, useFile, targetId, { name: 'thing', fromSymbolId: useId, line: 3 });
    addCommitFile(db, 'b'.repeat(40), file, '2024-02-02T00:00:00Z');

    const repo = tempDir('deepindex-explain-determinism-');
    const first = JSON.stringify(explain(db, repo, targetId, { budgetTokens: 500, history: false }));
    const second = JSON.stringify(explain(db, repo, targetId, { budgetTokens: 500, history: false }));

    expect(first).not.toBe('null');
    expect(second).toBe(first);
  });

  it('classifies risk from breaking-change signal and fan-in', () => {
    // Exported helper called across modules: likely breaking change → high.
    const helperFile = addFile(db, 'src/lib/helper.ts');
    const helperId = addSymbol(db, helperFile, 'helper', { startLine: 0, endLine: 0 });
    const useFile = addFile(db, 'src/app/use.ts');
    const useId = addSymbol(db, useFile, 'use');
    addRef(db, useFile, helperId, { name: 'helper', fromSymbolId: useId, line: 1 });

    const high = explain(db, tempDir('deepindex-explain-risk-hi-'), 'helper', {
      history: false,
    }) as ExplainResult;
    expect(high.risk.level).toBe('high');
    expect(high.risk.reasons).toContain('breaking change likely');

    // Unexported same-file helper: unlikely and low fan-in → low.
    const local = addFile(db, 'src/lib/local.ts');
    const hiddenId = addSymbol(db, local, 'hidden', {
      exported: false,
      startLine: 0,
      endLine: 0,
    });
    const callerId = addSymbol(db, local, 'caller', { startLine: 2, endLine: 2 });
    addRef(db, local, hiddenId, { name: 'hidden', fromSymbolId: callerId, line: 3 });

    const low = explain(db, tempDir('deepindex-explain-risk-lo-'), 'hidden', {
      history: false,
    }) as ExplainResult;
    expect(low.risk.level).toBe('low');
    expect(low.risk.reasons).toEqual([]);
    expect(low.impact.breakingChange).toBe('unlikely');
  });

  it('reports unresolved as the weakest confidence', () => {
    const file = addFile(db, 'src/a.ts');
    const targetId = addSymbol(db, file, 'risky', { startLine: 0, endLine: 0 });
    addRef(db, file, targetId, {
      name: 'risky',
      kind: 'call',
      confidence: 'unresolved',
      line: 2,
    });

    const result = explain(db, tempDir('deepindex-explain-confidence-'), targetId, {
      history: false,
    }) as ExplainResult;

    expect(result.usages.items[0]!.confidence).toBe('unresolved');
    expect(result.confidence).toBe('unresolved');
  });

  it('omits snippets by default and adds at most three line-anchored lines when asked', () => {
    const repo = tempDir('deepindex-explain-snippets-');
    mkdirSync(join(repo, 'src'), { recursive: true });
    const source = Array.from({ length: 10 }, (_, i) => `line ${i + 1}`).join('\n') + '\n';
    writeFileSync(join(repo, 'src', 'a.ts'), source);

    const file = addFile(db, 'src/a.ts');
    const targetId = addSymbol(db, file, 'thing', { startLine: 0, endLine: 0 });
    addRef(db, file, targetId, { name: 'thing', kind: 'call', line: 4 });

    const off = explain(db, repo, targetId, { history: false }) as ExplainResult;
    expect(off.usages.items[0]).toBeDefined();
    expect(off.usages.items[0]!.snippet).toBeUndefined();

    const on = explain(db, repo, targetId, { history: false, includeSnippets: true }) as ExplainResult;
    const hit = on.usages.items[0]!;
    expect(hit.snippet).toBeDefined();
    expect(hit.snippet!.length).toBeLessThanOrEqual(3);
    expect(hit.snippet!.length).toBeGreaterThan(0);
    for (const line of hit.snippet!) expect(line).toMatch(/^\d+: /);
    expect(hit.snippet!.some((line) => line.startsWith('4: '))).toBe(true);
    expect(hit.snippet!.some((line) => line === '4: line 4')).toBe(true);
  });

  it('reports the symbol file SQL tables and query count', () => {
    const file = addFile(db, 'src/db.ts');
    const targetId = addSymbol(db, file, 'queryUser', { startLine: 0, endLine: 0 });
    const first = addQuery(db, file, 'SELECT * FROM users');
    const second = addQuery(db, file, 'SELECT * FROM orders');
    const link = db.prepare('INSERT INTO query_tables (query_id, table_name) VALUES (?, ?)');
    link.run(first, 'users');
    link.run(first, 'accounts');
    link.run(second, 'orders');
    link.run(second, 'users');
    // Another file's query must not leak in.
    const other = addFile(db, 'src/other.ts');
    addQuery(db, other, 'SELECT * FROM unrelated');

    const result = explain(db, tempDir('deepindex-explain-dataflow-'), targetId, {
      history: false,
    }) as ExplainResult;

    expect(result.dataflow).toEqual({ tables: ['accounts', 'orders', 'users'], queries: 2 });
  });

  it('includes requirement links for the symbol', () => {
    const file = addFile(db, 'src/a.ts');
    const targetId = addSymbol(db, file, 'feature', { startLine: 0, endLine: 0 });
    const link = db.prepare('INSERT INTO requirement_code_links (symbol_id, req_id) VALUES (?, ?)');
    link.run(targetId, 'REQ-2');
    link.run(targetId, 'REQ-10');
    link.run(targetId, 'REQ-1');

    const result = explain(db, tempDir('deepindex-explain-reqs-'), targetId, {
      history: false,
    }) as ExplainResult;

    expect(result.requirements).toEqual(['REQ-1', 'REQ-10', 'REQ-2']);
  });
});
