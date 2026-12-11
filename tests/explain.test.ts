import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type Database from 'better-sqlite3';
import type { ExplainResult, UsageHit } from '../src/types.js';
import {
  makeRefDb,
  addFile,
  addSymbol,
  addRef,
  addEdge,
  addCommitFile,
} from './helpers/ref-db.js';
import { createGitFixture } from './helpers/git-fixture.js';
import { explain } from '../src/explain.js';

type UsageWithSnippet = UsageHit & { snippet?: string[] };

/** Insert one SQL query for a file and return its id. */
function addQuery(db: Database.Database, fileId: number, sql: string): number {
  const info = db
    .prepare('INSERT INTO sql_queries (query_text, file_id) VALUES (?, ?)')
    .run(sql, fileId);
  return Number(info.lastInsertRowid);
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

  it('truncates list sections to the token budget and keeps totals truthful', () => {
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

    expect(r.budget.truncated).toBe(true);
    expect(r.budget.usedTokens).toBeLessThanOrEqual(80);

    expect(r.usages.total).toBe(30);
    expect(r.usages.items.length).toBeLessThan(20);
    expect(r.usages.omitted).toBe(r.usages.total - r.usages.items.length);

    expect(r.callers.total).toBe(30);
    expect(r.callers.omitted).toBe(r.callers.total - r.callers.items.length);

    expect(r.callees.total).toBe(15);
    expect(r.callees.omitted).toBe(r.callees.total - r.callees.items.length);

    // Definitions are truncated at item boundaries too.
    expect(r.definitions.length).toBeLessThan(9);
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

    // Make a different symbol the sole top-10% hotspot.
    const dummyFile = addFile(db, 'src/aaa/dummy.ts');
    const dummyId = addSymbol(db, dummyFile, 'dummy', { startLine: 0, endLine: 0 });
    db.prepare('UPDATE symbols SET complexity = 100 WHERE id = ?').run(dummyId);
    addEdge(db, callerId, dummyId, 'calls');

    const low = explain(db, tempDir('deepindex-explain-risk-lo-'), 'hidden', {
      history: false,
    }) as ExplainResult;
    expect(low.risk.level).toBe('low');
    expect(low.risk.reasons).toEqual([]);
    expect(low.impact.breakingChange).toBe('unlikely');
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
    const plain = off.usages.items[0] as UsageWithSnippet;
    expect(plain).toBeDefined();
    expect('snippet' in plain).toBe(false);

    const on = explain(db, repo, targetId, { history: false, includeSnippets: true }) as ExplainResult;
    const hit = on.usages.items[0] as UsageWithSnippet;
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
