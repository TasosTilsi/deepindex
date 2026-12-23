import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { initDb, closeDb } from '../src/graph/db.js';
import { gitIndex } from '../src/git/indexer.js';
import { buildGraph } from '../src/graph/build.js';
import {
  apiOverview,
  apiEntities,
  apiDataflow,
  apiSearch,
  apiSymbols,
  apiProjects,
  apiHealth,
  apiCommits,
  apiRelations,
  apiEntity,
  apiActivity,
  apiSymbolSearch,
  apiSymbol,
  apiImpact,
  apiArchitecture,
  apiHotspots,
  apiHistory,
  handleApi,
} from '../src/dashboard/api.js';
import { registerProject } from '../src/registry.js';
import { createGitFixture } from './helpers/git-fixture.js';
import type Database from 'better-sqlite3';

const SAMPLE_FIXTURE = resolve(process.cwd(), 'fixtures/sample-repo');

describe('dashboard api', () => {
  let db: Database.Database;
  let tmpDir: string;
  let GIT_FIXTURE: string;
  let sampleSymbol: { id: number; name: string };

  beforeAll(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), 'deepindex-dash-'));
    db = initDb(join(tmpDir, 'test.db'));
    GIT_FIXTURE = createGitFixture();
    gitIndex(db, GIT_FIXTURE);
    await buildGraph(db, SAMPLE_FIXTURE);
    sampleSymbol = db
      .prepare('SELECT id, name FROM symbols ORDER BY id LIMIT 1')
      .get() as { id: number; name: string };
  });

  afterAll(() => {
    closeDb();
    rmSync(tmpDir, { recursive: true, force: true });
    rmSync(GIT_FIXTURE, { recursive: true, force: true });
  });

  it('apiOverview returns counts + entity types', () => {
    const ov = apiOverview(db);
    expect(ov.entities).toBeGreaterThan(0);
    expect(ov.commits).toBeGreaterThan(0);
    expect(Array.isArray(ov.entityTypes)).toBe(true);
    expect(ov.entityTypes[0]).toHaveProperty('type');
    expect(ov.entityTypes[0]).toHaveProperty('c');
  });

  it('apiEntities returns entities + backlinks bounded to them', () => {
    const r = apiEntities(db);
    expect(r.entities.length).toBeGreaterThan(0);
    expect(r.backlinks.length).toBeGreaterThan(0);
    expect(r.entities[0]).toHaveProperty('type');
    expect(r.backlinks[0]).toHaveProperty('relationship');
    // Backlinks may only reference returned entities.
    const ids = new Set(r.entities.map((e) => e.id));
    for (const b of r.backlinks) {
      expect(ids.has(b.from_id)).toBe(true);
      expect(ids.has(b.to_id)).toBe(true);
    }
  });

  it('apiEntities respects limit and snippets content', () => {
    const r = apiEntities(db, 1);
    expect(r.entities.length).toBeLessThanOrEqual(1);
    if (r.entities[0]) expect(r.entities[0].content.length).toBeLessThanOrEqual(160);
    const ids = new Set(r.entities.map((e) => e.id));
    for (const b of r.backlinks) {
      expect(ids.has(b.from_id)).toBe(true);
      expect(ids.has(b.to_id)).toBe(true);
    }
  });

  it('apiDataflow returns tables, queries, services', () => {
    const r = apiDataflow(db);
    expect(r).toHaveProperty('tables');
    expect(r).toHaveProperty('queries');
    expect(r).toHaveProperty('services');
  });

  it('apiDataflow caps each category and drops edges to excluded queries', () => {
    const r = apiDataflow(db, 1);
    expect(r.tables.length).toBeLessThanOrEqual(1);
    expect(r.queries.length).toBeLessThanOrEqual(1);
    expect(r.services.length).toBeLessThanOrEqual(1);
    const qids = new Set(r.queries.map((q) => q.id));
    for (const t of r.tables) {
      for (const id of t.queryIds) expect(qids.has(id)).toBe(true);
    }
  });

  it('apiDataflow includes a service node for every included query file', () => {
    // The fixture has no SQL data — seed one query + table idempotently.
    const f = db.prepare('SELECT id FROM files LIMIT 1').get() as { id: number } | undefined;
    if (f) {
      db.prepare('INSERT OR IGNORE INTO sql_queries (id, query_text, file_id) VALUES (9999, ?, ?)').run('SELECT * FROM users', f.id);
      db.prepare('INSERT OR IGNORE INTO query_tables (query_id, table_name) VALUES (9999, ?)').run('users');
    }
    const r = apiDataflow(db, 50);
    expect(r.queries.length).toBeGreaterThan(0);
    const svcFiles = new Set(r.services.map((s) => s.file));
    for (const q of r.queries) expect(svcFiles.has(q.file)).toBe(true);
  });

  it('handleApi defaults the limit when the param is missing (regression: Number(null) is 0)', async () => {
    // The Data Flow view calls /api/dataflow with no limit — that used to
    // resolve to LIMIT 0 and render "No data-flow indexed".
    const f = db.prepare('SELECT id FROM files LIMIT 1').get() as { id: number } | undefined;
    if (f) {
      db.prepare('INSERT OR IGNORE INTO sql_queries (id, query_text, file_id) VALUES (9999, ?, ?)').run('SELECT * FROM users', f.id);
      db.prepare('INSERT OR IGNORE INTO query_tables (query_id, table_name) VALUES (9999, ?)').run('users');
    }
    const df = await handleApi(db, '/api/dataflow');
    expect(df.status).toBe(200);
    const dfBody = df.body as { tables: unknown[]; queries: unknown[]; services: unknown[] };
    expect(dfBody.tables.length).toBeGreaterThan(0);
    const ent = await handleApi(db, '/api/entities');
    expect(ent.status).toBe(200);
    const entBody = ent.body as { entities: unknown[] };
    expect(entBody.entities.length).toBeGreaterThan(0);
  });

  it('apiSearch returns typed entities', async () => {
    const r = await apiSearch(db, 'error');
    expect(r.length).toBeGreaterThan(0);
    // `apiSearch` returns the union of a lexical and a hybrid hit; only the lexical one carries a
    // type. The test was never typechecked (tests/ is outside tsconfig.json), so this went unseen.
    expect((r[0] as { type?: string }).type).toBe('bug_fix');
  });

  it('apiSymbols returns files + symbols', () => {
    const r = apiSymbols(db);
    expect(r.files.length).toBeGreaterThan(0);
    expect(r.symbols.length).toBeGreaterThan(0);
    expect(r.symbols[0]).toHaveProperty('name');
  });

  it('apiDataflow hides test-authored SQL unless includeTests is requested', async () => {
    const insertFile = db.prepare(
      'INSERT INTO files (path, hash, mtime, size) VALUES (?, ?, 1, 1)'
    );
    const srcId = Number(insertFile.run('src/flow-src.ts', 'h-src').lastInsertRowid);
    const testId = Number(insertFile.run('tests/flow.test.ts', 'h-test').lastInsertRowid);
    const insertQuery = db.prepare('INSERT INTO sql_queries (query_text, file_id) VALUES (?, ?)');
    const srcQuery = Number(insertQuery.run('SELECT * FROM flow_users', srcId).lastInsertRowid);
    const testQuery = Number(insertQuery.run('SELECT * FROM flow_users', testId).lastInsertRowid);
    const link = db.prepare('INSERT INTO query_tables (query_id, table_name) VALUES (?, ?)');
    link.run(srcQuery, 'flow_users');
    link.run(testQuery, 'flow_users');
    link.run(srcQuery, 'HEAD');
    try {
      const all = apiDataflow(db, 200);
      expect(all.queries.some((query) => query.file === 'tests/flow.test.ts')).toBe(true);

      const clean = apiDataflow(db, 200, { includeTests: false });
      expect(clean.queries.some((query) => query.file === 'tests/flow.test.ts')).toBe(false);
      expect(clean.queries.some((query) => query.file === 'src/flow-src.ts')).toBe(true);
      expect(clean.hidden?.queries).toBeGreaterThan(0);
      expect(clean.tables.some((table) => table.name === 'HEAD')).toBe(false);

      const routed = await handleApi(db, '/api/dataflow?includeTests=false');
      expect(routed.status).toBe(200);
      const body = routed.body as { queries: Array<{ file: string }> };
      expect(body.queries.some((query) => query.file === 'tests/flow.test.ts')).toBe(false);
    } finally {
      db.prepare('DELETE FROM sql_queries WHERE id IN (?, ?)').run(srcQuery, testQuery);
      db.prepare("DELETE FROM files WHERE path IN ('src/flow-src.ts', 'tests/flow.test.ts')").run();
    }
  });

  it('handleApi routes /api/overview and 404s unknown', async () => {
    const ov = await handleApi(db, '/api/overview');
    expect(ov.status).toBe(200);
    expect(ov.body).toHaveProperty('entities');
    const nf = await handleApi(db, '/api/nope');
    expect(nf.status).toBe(404);
  });

  it('handleApi clamps malformed limit params to defaults', async () => {
    // Regression: the dashboard used to build '?limit=500?project=x' (double
    // '?') — Number('500?project=x') is NaN, which better-sqlite3 rejects.
    const nan = await handleApi(db, '/api/entities?limit=500?project=x');
    expect(nan.status).toBe(200);
    const neg = await handleApi(db, '/api/symbols?limit=-1');
    expect(neg.status).toBe(200);
    const searchBad = await handleApi(db, '/api/search?q=error&limit=abc');
    expect(searchBad.status).toBe(200);
  });

  it('apiHealth returns score + dimensions + issues', () => {
    const h = apiHealth(db);
    expect(h).toHaveProperty('score');
    expect(h.dimensions).toHaveProperty('freshness');
    expect(h.dimensions).toHaveProperty('consistency');
    expect(Array.isArray(h.issues)).toBe(true);
  });

  it('apiCommits returns timeline with entity counts', () => {
    const r = apiCommits(db, 20);
    expect(r.commits.length).toBeGreaterThan(0);
    const c = r.commits[0];
    expect(c).toHaveProperty('sha');
    expect(c).toHaveProperty('message');
    expect(c).toHaveProperty('entityCount');
    expect(typeof c.entityCount).toBe('number');
    expect(Array.isArray(c.entities)).toBe(true);
    if (c.entityCount > 0) expect(c.entities.length).toBeGreaterThan(0);
  });

  it('apiActivity returns weekly series oldest-first', () => {
    const r = apiActivity(db, 12);
    expect(Array.isArray(r.activity)).toBe(true);
    for (let i = 1; i < r.activity.length; i++) {
      expect(r.activity[i - 1].week <= r.activity[i].week).toBe(true);
    }
    for (const w of r.activity) {
      expect(w).toHaveProperty('entities');
      expect(w).toHaveProperty('commits');
    }
  });

  it('apiRelations returns named endpoints', () => {
    const r = apiRelations(db, 100);
    expect(r.length).toBeGreaterThan(0);
    expect(r[0]).toHaveProperty('from_name');
    expect(r[0]).toHaveProperty('to_name');
    expect(r[0]).toHaveProperty('relationship');
  });

  it('apiEntity returns detail with related + tags; handleApi 404s unknown', async () => {
    const ent = apiEntities(db, 1).entities[0];
    expect(ent).toBeDefined();
    const d = apiEntity(db, ent.id);
    expect(d).not.toBeNull();
    expect(d?.entity).toHaveProperty('name');
    expect(d?.entity).toHaveProperty('tags');
    expect(Array.isArray(d?.related)).toBe(true);
    const nf = await handleApi(db, `/api/entity?id=${encodeURIComponent('no-such-id')}`);
    expect(nf.status).toBe(404);
    const ok = await handleApi(db, `/api/entity?id=${encodeURIComponent(ent.id)}`);
    expect(ok.status).toBe(200);
  });

  it('handleApi routes /api/health, /api/commits, /api/relations', async () => {
    expect((await handleApi(db, '/api/health')).status).toBe(200);
    expect((await handleApi(db, '/api/commits?limit=2')).status).toBe(200);
    expect((await handleApi(db, '/api/relations?limit=5')).status).toBe(200);
  });

  // --- Phase 8 semantic surface contracts (SRSR-02/SRSR-03, DASH-02) ---

  it('handleApi /api/search?mode=semantic returns HybridHit-shaped rows', async () => {
    const r = await handleApi(db, '/api/search?q=error&mode=semantic', undefined, tmpDir);
    expect(r.status).toBe(200);
    const rows = r.body as Array<Record<string, unknown>>;
    expect(rows.length).toBeGreaterThan(0);
    for (const key of ['kind', 'id', 'label', 'score', 'source']) {
      expect(rows[0]).toHaveProperty(key);
    }
  });

  it('handleApi /api/search without mode keeps the legacy SearchHit shape (byte-identical pin)', async () => {
    const r = await handleApi(db, '/api/search?q=error');
    expect(r.status).toBe(200);
    const rows = r.body as Array<Record<string, unknown>>;
    expect(rows.length).toBeGreaterThan(0);
    for (const key of ['id', 'type', 'name', 'rank']) {
      expect(rows[0]).toHaveProperty(key);
    }
    expect(rows[0]).not.toHaveProperty('kind');
    expect(rows[0]).not.toHaveProperty('source');
  });

  it('handleApi /api/embed-status returns the EmbedStatus contract (read-only)', async () => {
    const r = await handleApi(db, '/api/embed-status', undefined, tmpDir);
    expect(r.status).toBe(200);
    const body = r.body as Record<string, unknown>;
    for (const key of ['available', 'model', 'dim', 'coverage', 'staleCount', 'corpusCounts']) {
      expect(body).toHaveProperty(key);
    }
    expect(typeof body.available).toBe('boolean');
    expect(body.dim).toBe(384);
    // The dashboard shares the degradation contract with search/index: when
    // not ready, the hint names the same state (disabled / uncached / no rows).
    if (body.available === false) {
      expect(body.hint).toMatch(/semantic setup|semantic on|no index|embedded|model/);
    }
  });

  it('handleApi /api/search invalid mode behaves as omitted; malformed limits clamp to defaults', async () => {
    const badMode = await handleApi(db, '/api/search?q=error&mode=bogus');
    expect(badMode.status).toBe(200);
    const badRows = badMode.body as Array<Record<string, unknown>>;
    expect(badRows.length).toBeGreaterThan(0);
    expect(badRows[0]).not.toHaveProperty('kind'); // legacy shape — mode treated as absent
    const nan = await handleApi(db, '/api/search?q=error&limit=abc');
    expect(nan.status).toBe(200);
    expect((nan.body as unknown[]).length).toBeLessThanOrEqual(20);
    const neg = await handleApi(db, '/api/search?q=error&limit=-1');
    expect(neg.status).toBe(200);
    expect((neg.body as unknown[]).length).toBeLessThanOrEqual(20);
  });

  it('apiProjects lists registered projects', () => {
    const regPath = join(tmpDir, 'projects.json');
    registerProject({ name: 'p1', path: '/x/p1', dbPath: join(tmpDir, 'test.db') }, regPath);
    const r = apiProjects(regPath);
    expect(r.projects.length).toBeGreaterThan(0);
    expect(r.projects[0].name).toBe('p1');
  });

  // --- v0.4.0 code-intelligence surface (Task 8.1) ---

  it('apiSymbolSearch returns typed symbol defs; empty query is empty', () => {
    const r = apiSymbolSearch(db, sampleSymbol.name);
    expect(r.symbols.length).toBeGreaterThan(0);
    const s = r.symbols[0];
    expect(s).toHaveProperty('id');
    expect(s).toHaveProperty('path');
    expect(s).toHaveProperty('startLine');
    expect(typeof s.exported).toBe('boolean');
    expect(apiSymbolSearch(db, '   ')).toEqual({ symbols: [] });
    expect(apiSymbolSearch(db, sampleSymbol.name, 5000).symbols.length).toBeLessThanOrEqual(200);
  });

  it('apiSymbol returns context for a known id and null for unknown', () => {
    const ctx = apiSymbol(db, sampleSymbol.id);
    expect(ctx).not.toBeNull();
    expect(ctx && 'symbol' in ctx).toBe(true);
    if (ctx && 'symbol' in ctx) {
      expect(ctx.symbol.id).toBe(sampleSymbol.id);
      expect(Array.isArray(ctx.definitions)).toBe(true);
      expect(ctx.usages).toHaveProperty('items');
      expect(ctx.callers).toHaveProperty('items');
      expect(ctx.callees).toHaveProperty('items');
    }
    expect(apiSymbol(db, 99_999_999)).toBeNull();
  });

  it('apiImpact returns a report for a known id and null for unknown', () => {
    const r = apiImpact(db, sampleSymbol.id);
    expect(r).not.toBeNull();
    expect(r).toHaveProperty('breakingChange');
    expect(Array.isArray(r?.directCallers)).toBe(true);
    expect(apiImpact(db, 99_999_999)).toBeNull();
  });

  it('apiArchitecture merges the report with import cycles', () => {
    const r = apiArchitecture(db, 5);
    expect(Array.isArray(r.files)).toBe(true);
    expect(r.files.length).toBeLessThanOrEqual(5);
    expect(Array.isArray(r.entryPoints)).toBe(true);
    expect(Array.isArray(r.modules)).toBe(true);
    expect(Array.isArray(r.cycles)).toBe(true);
    for (const cycle of r.cycles) {
      expect(cycle.kind).toBeDefined();
      expect(Array.isArray(cycle.files)).toBe(true);
    }
  });

  it('apiArchitecture reports the true cycle total when the page is capped', () => {
    const dir = mkdtempSync(join(tmpdir(), 'deepindex-cycles-'));
    const cycleDb = initDb(join(dir, 'cycles.db'));
    try {
      const insertFile = cycleDb.prepare(
        'INSERT INTO files (path, hash, mtime, size, language, parsed_at) VALUES (?, ?, 0, 0, ?, 0)'
      );
      const insertImport = cycleDb.prepare(
        'INSERT INTO imports (file_id, source, resolved_file_id, resolved, external) VALUES (?, ?, ?, 1, 0)'
      );
      for (let i = 0; i < 21; i++) {
        const a = insertFile.run(`a${i}.ts`, `h${i}`, 'typescript').lastInsertRowid as number;
        const b = insertFile.run(`b${i}.ts`, `h${i}`, 'typescript').lastInsertRowid as number;
        insertImport.run(a, './b', b);
        insertImport.run(b, './a', a);
      }
      const r = apiArchitecture(cycleDb);
      expect(r.cycles).toHaveLength(20);
      expect(r.cyclesTotal).toBe(21);
    } finally {
      cycleDb.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('apiHotspots returns a bounded, scored page', () => {
    const r = apiHotspots(db, 3);
    expect(r.total).toBeGreaterThan(0);
    expect(r.items.length).toBeLessThanOrEqual(3);
    expect(r.items[0]).toHaveProperty('score');
    expect(r.items[0].symbol).toHaveProperty('path');
  });

  it('handleApi routes the symbol and architecture endpoints with 400/404 handling', async () => {
    const search = await handleApi(db, `/api/symbols/search?q=${encodeURIComponent(sampleSymbol.name)}`);
    expect(search.status).toBe(200);
    expect((search.body as { symbols: unknown[] }).symbols.length).toBeGreaterThan(0);
    const empty = await handleApi(db, '/api/symbols/search?q=');
    expect(empty.status).toBe(200);
    expect(empty.body).toEqual({ symbols: [] });

    const sym = await handleApi(db, `/api/symbol?id=${sampleSymbol.id}`);
    expect(sym.status).toBe(200);
    expect((await handleApi(db, '/api/symbol?id=not-a-number')).status).toBe(400);
    expect((await handleApi(db, '/api/symbol?id=99999999')).status).toBe(404);

    expect((await handleApi(db, `/api/impact?id=${sampleSymbol.id}`)).status).toBe(200);
    expect((await handleApi(db, '/api/impact?id=abc')).status).toBe(400);
    expect((await handleApi(db, '/api/impact?id=99999999')).status).toBe(404);

    expect((await handleApi(db, '/api/architecture?limit=2')).status).toBe(200);
    expect((await handleApi(db, '/api/hotspots?limit=2')).status).toBe(200);
  });

  it('handleApi clamps new-endpoint limits', async () => {
    const big = await handleApi(db, `/api/symbols/search?q=${encodeURIComponent(sampleSymbol.name)}&limit=9999`);
    expect(big.status).toBe(200);
    expect((big.body as { symbols: unknown[] }).symbols.length).toBeLessThanOrEqual(200);
    const hot = await handleApi(db, '/api/hotspots?limit=-1');
    expect(hot.status).toBe(200);
    expect((hot.body as { items: unknown[] }).items.length).toBeLessThanOrEqual(20);
    expect((await handleApi(db, '/api/architecture?limit=abc')).status).toBe(200);
  });

  // --- symbol history endpoint (dashboard review follow-up) ---

  it('apiHistory returns the SymbolHistory contract', () => {
    const r = apiHistory(db, SAMPLE_FIXTURE, sampleSymbol.id);
    expect(r).not.toBeNull();
    expect(r?.symbol.id).toBe(sampleSymbol.id);
    expect(Array.isArray(r?.commits)).toBe(true);
    expect(Array.isArray(r?.authors)).toBe(true);
    expect(r?.related).toHaveProperty('decisions');
    expect(r?.related).toHaveProperty('bugs');
    expect(r?.related).toHaveProperty('patterns');
    expect(Array.isArray(r?.related.requirements)).toBe(true);
    expect(r?.firstSeen === null || typeof r?.firstSeen === 'string').toBe(true);
    expect(apiHistory(db, SAMPLE_FIXTURE, 99_999_999)).toBeNull();
  });

  it('apiHistory clamps the commit limit to 200', () => {
    const r = apiHistory(db, SAMPLE_FIXTURE, sampleSymbol.id, 9999);
    expect(r).not.toBeNull();
    expect(r!.commits.length).toBeLessThanOrEqual(200);
  });

  it('handleApi /api/history 400s malformed ids, 404s unknown and 200s a valid id', async () => {
    expect(
      (await handleApi(db, `/api/history?id=${sampleSymbol.id}`, undefined, SAMPLE_FIXTURE)).status
    ).toBe(200);
    expect((await handleApi(db, '/api/history?id=abc', undefined, SAMPLE_FIXTURE)).status).toBe(400);
    expect((await handleApi(db, '/api/history?id=', undefined, SAMPLE_FIXTURE)).status).toBe(400);
    expect((await handleApi(db, '/api/history', undefined, SAMPLE_FIXTURE)).status).toBe(400);
    expect((await handleApi(db, '/api/history?id=99999999', undefined, SAMPLE_FIXTURE)).status).toBe(404);
  });

  it('handleApi /api/history clamps limits and degrades on a non-git repo root', async () => {
    const big = await handleApi(db, `/api/history?id=${sampleSymbol.id}&limit=9999`, undefined, SAMPLE_FIXTURE);
    expect(big.status).toBe(200);
    expect((big.body as { commits: unknown[] }).commits.length).toBeLessThanOrEqual(200);
    const neg = await handleApi(db, `/api/history?id=${sampleSymbol.id}&limit=-1`, undefined, SAMPLE_FIXTURE);
    expect(neg.status).toBe(200);
    // Non-git root: symbolHistory degrades to indexed file-level history and
    // never throws, so the endpoint still answers 200.
    const nonGit = await handleApi(db, `/api/history?id=${sampleSymbol.id}`, undefined, tmpDir);
    expect(nonGit.status).toBe(200);
  });

  it('symbol context, impact and history resolve independently for one id', async () => {
    const [sym, imp, hist] = await Promise.all([
      handleApi(db, `/api/symbol?id=${sampleSymbol.id}`, undefined, SAMPLE_FIXTURE),
      handleApi(db, `/api/impact?id=${sampleSymbol.id}`, undefined, SAMPLE_FIXTURE),
      handleApi(db, `/api/history?id=${sampleSymbol.id}`, undefined, SAMPLE_FIXTURE),
    ]);
    expect([sym.status, imp.status, hist.status]).toEqual([200, 200, 200]);
  });

  it('caps an oversized limit at MAX_LIMIT on every list endpoint', async () => {
    // `?limit=1000000000` used to return whole tables: the limit helper took an
    // infinite maximum by default, unlike the symbol and history endpoints.
    const limitDir = mkdtempSync(join(tmpdir(), 'deepindex-dash-limit-'));
    const limitDb = initDb(join(limitDir, 'limit.db'));
    try {
      const insert = limitDb.prepare('INSERT INTO entities (id, type, name, content) VALUES (?, ?, ?, ?)');
      for (let index = 0; index < 260; index++) {
        insert.run(`e-${index}`, 'decision', `entity ${index}`, 'body');
      }
      const r = await handleApi(limitDb, '/api/entities?limit=1000000000');
      expect(r.status).toBe(200);
      expect((r.body as { entities: unknown[] }).entities.length).toBe(200);
    } finally {
      limitDb.close();
      closeDb();
      rmSync(limitDir, { recursive: true, force: true });
    }
  });
});
