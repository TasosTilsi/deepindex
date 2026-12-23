import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { initDb, closeDb } from '../src/graph/db.js';
import { gitIndex } from '../src/git/indexer.js';
import { createMcpServer } from '../src/mcp/server.js';
import {
  searchKnowledge,
  semanticSearch,
  getEntity,
  getBacklinks,
  getDecisions,
  getBugs,
  getPatterns,
  findSymbol,
  findUsages,
  callGraph,
  impactTool,
  explainSymbol,
  symbolHistoryTool,
  findSymbolSchema,
  findUsagesSchema,
  callGraphSchema,
  impactSchema,
  explainSymbolSchema,
  symbolHistorySchema,
} from '../src/mcp/tools.js';
import type { HybridHit } from '../src/semantic/search-hybrid.js';
import type { ExplainResult, Page, SymbolCommit, SymbolHistory } from '../src/types.js';
import { createGitFixture } from './helpers/git-fixture.js';
import { makeRefDb, addFile, addSymbol, addRef, addCommitFile } from './helpers/ref-db.js';
import { z } from 'zod';
import type Database from 'better-sqlite3';

describe('mcp', () => {
  let db: Database.Database;
  let tmpDir: string;
  let FIXTURE: string;
  let savedTools: string | undefined;

  beforeAll(() => {
    // This suite exercises the pre-0.4.0 menu: the symbol and entity tools are
    // behind DEEPINDEX_MCP_TOOLS now, and `mcp-surface.test.ts` owns the default.
    savedTools = process.env.DEEPINDEX_MCP_TOOLS;
    process.env.DEEPINDEX_MCP_TOOLS = 'all';
    tmpDir = mkdtempSync(join(tmpdir(), 'deepindex-mcp-'));
    db = initDb(join(tmpDir, 'test.db'));
    FIXTURE = createGitFixture();
    gitIndex(db, FIXTURE);
  });

  afterAll(() => {
    if (savedTools === undefined) delete process.env.DEEPINDEX_MCP_TOOLS;
    else process.env.DEEPINDEX_MCP_TOOLS = savedTools;
    closeDb();
    rmSync(tmpDir, { recursive: true, force: true });
    rmSync(FIXTURE, { recursive: true, force: true });
  });

  /** One in-memory server/client pair, closed on every path. */
  async function withMcpClient(
    name: string,
    run: (client: import('@modelcontextprotocol/sdk/client/index.js').Client) => Promise<void>
  ): Promise<void> {
    const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
    const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
    const server = createMcpServer(db);
    const client = new Client({ name, version: '0.0.1' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    try {
      await run(client);
    } finally {
      await client.close();
      await server.close();
    }
  }

  it('createMcpServer registers 14 read-only tools (recall + 7 existing + 6 symbol intelligence)', () => {
    const server = createMcpServer(db);
    const tools = (server as unknown as {
      _registeredTools: Record<string, { description?: string }>;
    })._registeredTools;
    const names = Object.keys(tools);
    expect(names).toEqual(
      expect.arrayContaining([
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
        'deepindex_recall',
      ])
    );
    expect(names.length).toBe(14);
    // Every new tool advertises read-only behavior and the sync-on-read caveat.
    for (const name of [
      'find_symbol',
      'find_usages',
      'call_graph',
      'impact',
      'explain_symbol',
      'symbol_history',
    ]) {
      expect(tools[name]?.description).toMatch(/read-only/i);
      expect(tools[name]?.description).toMatch(/sync/i);
    }
  });

  it('semantic_search is registered (SRSR-02) and semanticSearch degrades to lexical-shaped hits', async () => {
    const server = createMcpServer(db);
    const tools = (server as unknown as { _registeredTools: Record<string, unknown> })._registeredTools;
    expect(tools).toHaveProperty('semantic_search');
    // No vec tables / no [semantic] config in this fixture db → semantic mode
    // degrades to lexical fallback hits (source 'lexical', SRSR-03).
    const r = await semanticSearch(db, { query: 'error', mode: 'semantic' });
    expect(r.results.length).toBeGreaterThan(0);
    for (const key of ['kind', 'id', 'label', 'score', 'source']) {
      expect(r.results[0]).toHaveProperty(key);
    }
    const first = r.results[0] as HybridHit;
    expect(first.source).toBe('lexical');
    expect(first.kind).toBe('entity');
    expect(r.mode).toBe('semantic');
    expect(r.degraded).toBe(true);
    expect(r.degraded_reason).toMatch(/semantic|model|embedded/);
  });

  it('semantic_search reports degraded flags without isError', async () => {
    const server = createMcpServer(db);
    const tools = (server as unknown as {
      _registeredTools: Record<
        string,
        { handler: (args: unknown, extra: unknown) => Promise<unknown> }
      >;
    })._registeredTools;
    const res = (await tools['semantic_search']!.handler(
      { query: 'error', mode: 'semantic' },
      {}
    )) as { isError?: boolean; content: { type: string; text: string }[] };

    // Degradation is a successful answer: the envelope must not be an error.
    expect(res.isError).toBeUndefined();
    const payload = JSON.parse(res.content[0]!.text) as {
      mode: string;
      degraded: boolean;
      degraded_reason?: string;
    };
    expect(payload.mode).toBe('semantic');
    expect(payload.degraded).toBe(true);
    expect(payload.degraded_reason).toMatch(/semantic|model|embedded/);
  });

  it('semanticSearch default mode returns HybridHit-shaped results', async () => {
    const r = await semanticSearch(db, { query: 'error' });
    expect(r.results.length).toBeGreaterThan(0);
    expect(r.mode).toBe('hybrid');
    expect(r.degraded).toBe(true);
    for (const key of ['kind', 'id', 'label', 'score', 'source']) {
      expect(r.results[0]).toHaveProperty(key);
    }
  });

  it('search_knowledge returns typed entities via FTS5', () => {
    const r = searchKnowledge(db, { query: 'error' });
    expect(r.results.length).toBeGreaterThan(0);
    expect(r.results[0].type).toBe('bug_fix');
  });

  it('get_entity by name returns entity with merged-store context (D-11)', () => {
    const r = getEntity(db, { entity_id: 'off-by-one-error-in-counter-loop' });
    expect((r as { type?: string }).type).toBe('bug_fix');
    expect(r).toHaveProperty('symbols');
    expect(r).toHaveProperty('dataFlow');
  });

  it('get_entity by UUID works', () => {
    const byName = getEntity(db, { entity_id: 'off-by-one-error-in-counter-loop' });
    const byId = getEntity(db, { entity_id: byName.id });
    expect(byId.id).toBe(byName.id);
  });

  it('get_entity returns error for unknown id', () => {
    const r = getEntity(db, { entity_id: 'nonexistent' });
    expect((r as { error?: string }).error).toBeTruthy();
  });

  it('get_backlinks traverses relationships', () => {
    const r = getBacklinks(db, { entity_id: 'off-by-one-error-in-counter-loop', hops: 1 });
    const related = (r as { related?: { relationship: string }[] }).related ?? [];
    expect(related.length).toBeGreaterThan(0);
    expect(related[0]?.relationship).toBeTruthy();
  });

  it('get_decisions/get_bugs/get_patterns filter by type', () => {
    const decisions = getDecisions(db, {});
    const bugs = getBugs(db, {});
    const patterns = getPatterns(db, {});
    for (const d of decisions.results) expect(d.type).toBe('decision');
    for (const b of bugs.results) expect(b.type).toBe('bug_fix');
    for (const p of patterns.results) expect(p.type).toBe('pattern');
  });

  // N-01: serverInfo used to hardcode '0.1.0' while --version read
  // package.json — an MCP client saw a stale version. The handshake must
  // report the real package version.
  it('initialize handshake reports the package.json version in serverInfo (N-01)', async () => {
    const PKG_VERSION = JSON.parse(
      readFileSync(join(process.cwd(), 'package.json'), 'utf8')
    ).version;
    await withMcpClient('version-test', async (client) => {
      // connect() auto-runs the initialize handshake; getServerVersion() then
      // holds what the server reported.
      const info = client.getServerVersion();
      expect(info?.name).toBe('deepindex');
      expect(info?.version).toBe(PKG_VERSION);
    });
  });

  // Docs correction (#23.10): the server is read-only, but its query handlers do
  // run an incremental git-sync first. The instructions a client receives must
  // say both, or a user may reasonably believe the tool mutates the repo.
  it('instructions name recall as the entry point and how to restore the menu', async () => {
    await withMcpClient('instructions-test', async (client) => {
      const instructions = client.getInstructions() ?? '';
      expect(instructions).toMatch(/read-only/i);
      expect(instructions).toMatch(/sync/i);
      expect(instructions).toMatch(/index metadata/i);
      // 0.4.0: the handshake points at the one default tool and at the escape
      // hatch that restores the previous menu.
      expect(instructions).toContain('deepindex_recall');
      expect(instructions).toContain('DEEPINDEX_MCP_TOOLS');
    });
  });

  // Tool payloads that carry an explicit `error` object are failures, and the
  // protocol result must say so (`isError: true`) instead of looking like a
  // successful call. Successful payload shapes stay unchanged.
  it('sets isError on tool payloads that carry an error object', async () => {
    await withMcpClient('error-test', async (client) => {
      const missing = await client.callTool({
        name: 'find_usages',
        arguments: { symbol: 'definitely-not-a-symbol' },
      });
      expect(missing.isError).toBe(true);
      // The SDK's compatibility union types `content` as `{}`; the payload is the text block.
      const first = (missing.content as unknown as Array<{ type: string }> | undefined)?.[0];
      expect(first).toMatchObject({ type: 'text' });

      const ok = await client.callTool({
        name: 'find_symbol',
        arguments: { query: 'error' },
      });
      expect(ok.isError).toBeFalsy();
    });
  });

  // DI-06: MCP tool handlers must git-sync before querying. Long-lived MCP
  // sessions otherwise serve a stale knowledge graph — decisions/bugfixes
  // from commits made AFTER `mcp serve` started are invisible. The CLI
  // retrieve/search verbs already sync; the MCP seam must do the same.
  it('searchKnowledge sees commits made AFTER the initial index (DI-06)', () => {
    const repo = createGitFixture();
    const staleDir = mkdtempSync(join(tmpdir(), 'deepindex-mcp-stale-'));
    const staleDb = initDb(join(staleDir, 'stale.db'));
    gitIndex(staleDb, repo);
    // Post-index commit: a new bug_fix entity the DB has not seen.
    writeFileSync(
      join(repo, 'src', 'mod.ts'),
      'export function mod(a: number): number { return a % 2; }\n'
    );
    execFileSync('git', ['add', '-A'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-q', '-m', 'fix: modulo truncation in mod helper'], {
      cwd: repo,
      stdio: 'ignore',
    });
    const prevCwd = process.cwd();
    process.chdir(repo); // handlers resolve the repo via process.cwd()
    try {
      const r = searchKnowledge(staleDb, { query: 'modulo truncation' });
      expect(r.results.length).toBeGreaterThan(0);
      expect(r.results.some((h) => h.content.includes('modulo truncation'))).toBe(true);
    } finally {
      process.chdir(prevCwd);
      staleDb.close();
      rmSync(staleDir, { recursive: true, force: true });
      rmSync(repo, { recursive: true, force: true });
    }
  });
});

// Task 6.1: symbol intelligence handlers. These run against a deterministic
// synthetic store (tests/helpers/ref-db.ts) with the working directory moved to
// a non-git temp dir, so `syncSafe` is a cheap no-op and history falls back to
// the indexed commit graph.
describe('mcp symbol intelligence tools', () => {
  let db: Database.Database;
  let workdir: string;
  let previousCwd: string;

  beforeAll(() => {
    workdir = mkdtempSync(join(tmpdir(), 'deepindex-mcp-symbols-'));
    // A tiny real repo keeps `syncSafe` quiet and cheap (one commit, no paths
    // that collide with the synthetic files), so history stays synthetic.
    writeFileSync(join(workdir, 'README.txt'), 'synthetic workdir\n');
    for (const args of [
      ['init', '-q', '-b', 'main'],
      ['config', 'user.email', 'test@example.com'],
      ['config', 'user.name', 'Test'],
      ['add', '-A'],
      ['commit', '-q', '-m', 'chore: synthetic workdir'],
    ]) {
      execFileSync('git', args, { cwd: workdir, stdio: 'ignore' });
    }
  });

  afterAll(() => {
    rmSync(workdir, { recursive: true, force: true });
  });

  beforeEach(() => {
    db = makeRefDb();
    const math = addFile(db, 'src/math.ts');
    const add = addSymbol(db, math, 'add');
    addSymbol(db, math, 'count');
    const use = addFile(db, 'src/use.ts');
    const useSymbol = addSymbol(db, use, 'use');
    // Three call occurrences from one caller symbol: paging must report a
    // truthful total while returning only the requested rows.
    for (const line of [3, 4, 5]) {
      addRef(db, use, add, { name: 'add', kind: 'call', fromSymbolId: useSymbol, line });
    }
    // Two definitions with the same bare name → ambiguous, never guessed.
    const dupA = addFile(db, 'src/dup-a.ts');
    const dupB = addFile(db, 'src/dup-b.ts');
    addSymbol(db, dupA, 'dup');
    addSymbol(db, dupB, 'dup');
    addCommitFile(db, 'a'.repeat(40), math, '2026-01-01T00:00:00Z');
    addCommitFile(db, 'b'.repeat(40), math, '2026-02-01T00:00:00Z');

    previousCwd = process.cwd();
    process.chdir(workdir);
  });

  afterEach(() => {
    process.chdir(previousCwd);
    db.close();
  });

  it('findSymbol returns bounded definitions and filters by kind', () => {
    const all = findSymbol(db, { query: 'add' });
    expect(all.definitions).toHaveLength(1);
    expect(all.definitions[0]!.name).toBe('add');
    expect(JSON.parse(JSON.stringify(all))).toEqual(all);

    const bounded = findSymbol(db, { query: 'a', limit: 1 });
    expect(bounded.definitions).toHaveLength(1);
    expect(findSymbol(db, { query: 'add', kind: 'class' }).definitions).toEqual([]);
    expect(findSymbol(db, { query: 'add', kind: 'function' }).definitions).toHaveLength(1);
  });

  it('findUsages returns symbol + a truthful usage page', () => {
    const result = findUsages(db, { symbol: 'add', limit: 2 });
    expect('error' in result).toBe(false);
    if ('error' in result) return;
    expect(result.symbol.name).toBe('add');
    expect(result.usages.total).toBe(3);
    expect(result.usages.items).toHaveLength(2);
    expect(result.usages.omitted).toBe(1);
    expect(result.usages.items[0]).toMatchObject({ path: 'src/use.ts', kind: 'call' });
  });

  it('findUsages reports unknown and ambiguous targets explicitly', () => {
    expect(findUsages(db, { symbol: 'missing' })).toEqual({
      error: 'not found',
      symbol: 'missing',
    });
    const ambiguous = findUsages(db, { symbol: 'dup' });
    expect(ambiguous).toHaveProperty('error', 'ambiguous');
    if (!('candidates' in ambiguous)) throw new Error('expected candidates');
    expect(ambiguous.candidates).toHaveLength(2);
  });

  it('callGraph returns caller/callee pages and never hides resolution errors', () => {
    const callersOnly = callGraph(db, { symbol: 'add', direction: 'callers', limit: 2 });
    expect('error' in callersOnly).toBe(false);
    if ('error' in callersOnly) return;
    expect(callersOnly.callees).toBeUndefined();
    expect(callersOnly.callers).toMatchObject({ total: 3, omitted: 1 });
    expect(callersOnly.callers!.items).toHaveLength(2);
    // A caller's call site is in the caller's own file.
    expect(callersOnly.callers!.items[0]).toMatchObject({ callSitePath: 'src/use.ts' });

    const both = callGraph(db, { symbol: 'use' });
    expect('error' in both).toBe(false);
    if ('error' in both) return;
    expect(both.callers).toMatchObject({ total: 0, omitted: 0 });
    expect(both.callees).toMatchObject({ total: 3, omitted: 0 });
    // Callees report the call site's file separately from the definition's file.
    for (const hit of both.callees!.items) {
      expect(hit.callSitePath).toBe('src/use.ts');
      expect(hit.symbol.path).toBe('src/math.ts');
    }

    expect(callGraph(db, { symbol: 'missing' })).toEqual({
      error: 'not found',
      symbol: 'missing',
    });
    expect(callGraph(db, { symbol: 'dup' })).toHaveProperty('error', 'ambiguous');
  });

  it('impactTool returns a blast-radius report or an explicit error', () => {
    const report = impactTool(db, { symbol: 'add', depth: 2 });
    expect('error' in report).toBe(false);
    if ('error' in report) return;
    expect(report.symbol.name).toBe('add');
    expect(report.directCallers).toHaveLength(1);
    expect(report.transitiveCallers.total).toBe(1);
    expect(report.affectedFiles).toContainEqual({ path: 'src/use.ts', reason: 'caller' });

    expect(impactTool(db, { symbol: 'missing' })).toEqual({
      error: 'not found',
      symbol: 'missing',
    });
    expect(impactTool(db, { symbol: 'dup' })).toHaveProperty('error', 'ambiguous');
  });

  it('explainSymbol honors the budget and defaults history on', () => {
    const generous = explainSymbol(db, { symbol: 'add', budget: 20_000 });
    expect('error' in generous).toBe(false);
    if ('error' in generous) return;
    expect(generous.budget.usedTokens).toBeLessThanOrEqual(20_000);
    expect(generous.history).toBeDefined();
    expect(generous.budget.truncated).toBe(false);

    const tiny = explainSymbol(db, { symbol: 'add', budget: 1 }) as ExplainResult;
    expect(tiny.budget.truncated).toBe(true);

    const noHistory = explainSymbol(db, { symbol: 'add', history: false }) as ExplainResult;
    expect(noHistory.history).toBeUndefined();

    expect(explainSymbol(db, { symbol: 'missing' })).toEqual({
      error: 'not found',
      symbol: 'missing',
    });
    expect(explainSymbol(db, { symbol: 'dup' })).toHaveProperty('error', 'ambiguous');
  });

  it('symbolHistoryTool works with path or symbol and rejects neither/both', () => {
    const byPath = symbolHistoryTool(db, { path: 'src/math.ts', limit: 1 });
    expect('error' in byPath).toBe(false);
    if ('error' in byPath) return;
    const page = byPath.history as Page<SymbolCommit>;
    expect(page.total).toBe(2);
    expect(page.items).toHaveLength(1);
    expect(page.omitted).toBe(1);

    const bySymbol = symbolHistoryTool(db, { symbol: 'add' });
    expect('error' in bySymbol).toBe(false);
    if ('error' in bySymbol) return;
    const history = bySymbol.history as SymbolHistory;
    expect(history.symbol.name).toBe('add');
    expect(history.commits.length).toBeGreaterThan(0);

    expect(symbolHistoryTool(db, {})).toEqual({ error: 'missing argument' });
    // Both supplied is a different mistake from neither: say which one it is.
    expect(symbolHistoryTool(db, { symbol: 'add', path: 'src/math.ts' })).toEqual({
      error: 'pass exactly one of symbol or path',
    });
    expect(symbolHistoryTool(db, { symbol: 'missing' })).toEqual({
      error: 'not found',
      symbol: 'missing',
    });
    expect(symbolHistoryTool(db, { symbol: 'dup' })).toHaveProperty('error', 'ambiguous');
  });

  it('exports zod schemas with bounded defaults', () => {
    expect(findSymbolSchema.limit.parse(undefined)).toBe(20);
    expect(findUsagesSchema.limit.parse(undefined)).toBe(20);
    expect(findUsagesSchema.offset.parse(undefined)).toBe(0);
    expect(callGraphSchema.limit.parse(undefined)).toBe(20);
    expect(callGraphSchema.direction.parse(undefined)).toBe('both');
    expect(impactSchema.depth.parse(undefined)).toBe(3);
    expect(explainSymbolSchema.budget.parse(undefined)).toBe(4000);
    expect(explainSymbolSchema.history.parse(undefined)).toBe(true);
    expect(explainSymbolSchema.include_snippets.parse(undefined)).toBe(false);
    expect(symbolHistorySchema.limit.parse(undefined)).toBe(50);
    expect(z.object(findUsagesSchema).parse({ symbol: 7 })).toMatchObject({ symbol: 7 });
  });
});

// DI-06 analogue for symbol history: a commit made after the initial index must
// be visible to a tool that syncs on read.
describe('mcp symbol history sync-on-read', () => {
  it('symbolHistoryTool observes a commit made after the initial index', async () => {
    const repo = createGitFixture();
    const dir = mkdtempSync(join(tmpdir(), 'deepindex-mcp-sync-'));
    const syncDb = initDb(join(dir, 'sync.db'));
    const { buildGraph } = await import('../src/graph/build.js');
    await buildGraph(syncDb, repo);
    gitIndex(syncDb, repo);

    writeFileSync(
      join(repo, 'src', 'math.ts'),
      'export function add(a: number, b: number): number { return a + b; }\n' +
        'export function sub(a: number, b: number): number { return a - b; }\n'
    );
    execFileSync('git', ['add', '-A'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-q', '-m', 'feat: add sub helper'], {
      cwd: repo,
      stdio: 'ignore',
    });

    const previousCwd = process.cwd();
    process.chdir(repo);
    try {
      const result = symbolHistoryTool(syncDb, { path: 'src/math.ts' });
      if (!('history' in result)) {
        throw new Error(`unexpected symbol_history result: ${JSON.stringify(result)}`);
      }
      const page = result.history as Page<SymbolCommit>;
      expect(page.items.some((commit) => commit.message.includes('add sub helper'))).toBe(true);
    } finally {
      process.chdir(previousCwd);
      syncDb.close();
      rmSync(dir, { recursive: true, force: true });
      rmSync(repo, { recursive: true, force: true });
    }
  });
});
