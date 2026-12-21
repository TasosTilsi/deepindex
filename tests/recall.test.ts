// 0.4.0 `deepindex_recall`: one task-scoped call that answers "what do I need to
// know about this task?" — matched symbols, verbatim line-numbered source, call
// paths and blast radius, and the knowledge tied to them.
//
// Golden output is pinned on the committed sample repo; knowledge fusion is
// pinned on a real git fixture. Budget accounting is asserted against the same
// approximate-token formula the existing composite tool reports.

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { cpSync, mkdtempSync, rmSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type Database from 'better-sqlite3';
import { initDb, closeDb } from '../src/graph/db.js';
import { buildGraph } from '../src/graph/build.js';
import { gitIndex } from '../src/git/indexer.js';
import { explain } from '../src/explain.js';
import { recall } from '../src/recall.js';
import { createMcpServer } from '../src/mcp/server.js';
import { createGitFixture } from './helpers/git-fixture.js';

const SAMPLE = resolve(process.cwd(), 'fixtures/sample-repo');

/** The exact formula both composite surfaces must report. */
function tokenCost(value: unknown): number {
  return Math.ceil(JSON.stringify(value).length / 4);
}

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
    expect(Array.isArray(decision.related)).toBe(true);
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
});

describe('recall: MCP surface', () => {
  it('registers deepindex_recall in addition to the existing 13 tools', () => {
    const db = initDb(join(mkdtempSync(join(tmpdir(), 'deepindex-recall-mcp-')), 'mcp.db'));
    try {
      const server = createMcpServer(db);
      const names = Object.keys(
        (server as unknown as { _registeredTools: Record<string, unknown> })._registeredTools
      );
      expect(names).toContain('deepindex_recall');
      expect(names).toHaveLength(14);
      for (const name of [
        'search_knowledge',
        'semantic_search',
        'get_entity',
        'get_backlinks',
        'get_decisions',
        'get_bugs',
        'get_patterns',
        'find_symbol',
        'find_usages',
        'call_graph',
        'impact',
        'explain_symbol',
        'symbol_history',
      ]) {
        expect(names).toContain(name);
      }
    } finally {
      db.close();
    }
  });
});
