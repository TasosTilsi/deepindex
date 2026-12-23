import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { initDb, closeDb } from '../src/graph/db.js';
import { getDependents } from '../src/graph/symbol-graph.js';
import { tokenize, tfidf, retrieve, DEFAULT_TOP_K } from '../src/retrieve.js';
import type Database from 'better-sqlite3';

describe('retrieve', () => {
  describe('tokenize', () => {
    it('lowercases, splits on non-alphanum, dedupes, drops length<=1', () => {
      const t = tokenize('getUser ById_v2 alpha!beta');
      // camelCase is split first, then the text is lowercased and split on
      // non-alphanumerics: get User By Id_v2 alpha beta.
      expect(t).toEqual(['get', 'user', 'by', 'id_v2', 'alpha', 'beta']);
    });

    it('empty input -> []', () => {
      expect(tokenize('')).toEqual([]);
    });
  });

  describe('summary', () => {
    it('caps a summary built from one enormous minified line', () => {
      const dir = mkdtempSync(join(tmpdir(), 'deepindex-summary-'));
      const db = initDb(join(dir, 'summary.db'));
      try {
        // One 200 KB line: the whole file is a single source line, as a minified
        // bundle is. Joining every symbol's excerpt would exceed the JS string limit.
        const line = `export function huge() { return "${'x'.repeat(200_000)}"; }`;
        writeFileSync(join(dir, 'bundle.min.js'), `${line}\n`);
        const fileId = Number(
          db.prepare('INSERT INTO files (path, hash, mtime, size) VALUES (?, ?, ?, ?)').run(
            'bundle.min.js',
            'h',
            1,
            1
          ).lastInsertRowid
        );
        for (let index = 0; index < 5000; index++) {
          db.prepare(
            'INSERT INTO symbols (file_id, name, kind, start_line, end_line, exported) VALUES (?, ?, ?, 0, 0, 1)'
          ).run(fileId, `huge${index}`, 'function');
        }
        const hits = retrieve(db, 'huge', { repoPath: dir });
        expect(hits.length).toBeGreaterThan(0);
        expect((hits[0]!.summary ?? '').length).toBeLessThanOrEqual(260);
      } finally {
        db.close();
        closeDb();
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it('never reads a stored path that escapes the repository root', () => {
      // `files.path` comes from the database, and a cloned repository can ship a
      // `.deepindex.db` with `path = '../outside/secret.ts'`. The summary must go
      // through the same containment check explain/recall/history already use.
      const dir = mkdtempSync(join(tmpdir(), 'deepindex-summary-escape-'));
      const outside = mkdtempSync(join(tmpdir(), 'deepindex-summary-outside-'));
      try {
        writeFileSync(join(outside, 'secret.ts'), 'export const leaked = 1;\n');
        const escaping = relative(dir, join(outside, 'secret.ts'));
        const db = initDb(join(dir, 'escape.db'));
        try {
          const fileId = Number(
            db.prepare('INSERT INTO files (path, hash, mtime, size) VALUES (?, ?, ?, ?)').run(
              escaping,
              'h',
              1,
              1
            ).lastInsertRowid
          );
          db.prepare(
            'INSERT INTO symbols (file_id, name, kind, start_line, end_line, exported) VALUES (?, ?, ?, 0, 0, 1)'
          ).run(fileId, 'secret', 'const');
          const hits = retrieve(db, 'secret', { repoPath: dir });
          expect(hits.length).toBeGreaterThan(0);
          expect(hits[0]!.summary).toBe('');
        } finally {
          db.close();
          closeDb();
        }
        expect(escaping.startsWith('..')).toBe(true);
      } finally {
        rmSync(dir, { recursive: true, force: true });
        rmSync(outside, { recursive: true, force: true });
      }
    });
  });

  describe('tfidf', () => {
    it('computes smoothed tfidf with no NaN on df=0', () => {
      const docs = [['auth', 'login'], ['unrelated']];
      const scores = tfidf(['auth'], docs);
      // doc 0: tf=1 → (1+log(1)) = 1; df=1, N=2 → idf = log(1 + 2/(1+1)) = log(2)
      // score = 1 * log(2) ≈ 0.6931
      expect(scores[0]).toBeCloseTo(Math.log(2), 5);
      // doc 1: token not present
      expect(scores[1]).toBe(0);
    });

    it('handles a token missing from all docs without NaN', () => {
      const scores = tfidf(['nonexistent'], [['a', 'b'], ['c', 'd']]);
      expect(scores.every((s) => Number.isFinite(s))).toBe(true);
      expect(scores.every((s) => s === 0)).toBe(true);
    });
  });

  describe('retrieve', () => {
    let db: Database.Database;
    let tmpDir: string;

    beforeAll(() => {
      tmpDir = mkdtempSync(join(tmpdir(), 'deepindex-retrieve-'));
      const dbPath = join(tmpDir, 'test.db');
      db = initDb(dbPath);
      // Build a 3-file corpus: A (seed) imports B (depth 1) imports C (depth 2)
      db.exec(`INSERT INTO files (path, hash, mtime, size, language, parsed_at)
               VALUES ('a.ts', 'h1', 1, 1, 'ts', 1)`);
      db.exec(`INSERT INTO files (path, hash, mtime, size, language, parsed_at)
               VALUES ('b.ts', 'h2', 1, 1, 'ts', 1)`);
      db.exec(`INSERT INTO files (path, hash, mtime, size, language, parsed_at)
               VALUES ('c.ts', 'h3', 1, 1, 'ts', 1)`);
      const a = db.prepare(`SELECT id FROM files WHERE path = 'a.ts'`).get() as { id: number };
      const b = db.prepare(`SELECT id FROM files WHERE path = 'b.ts'`).get() as { id: number };
      const c = db.prepare(`SELECT id FROM files WHERE path = 'c.ts'`).get() as { id: number };
      db.prepare(`INSERT INTO symbols (file_id, name, kind, start_line, end_line, exported) VALUES (?, 'authenticate', 'function', 1, 2, 1)`).run(a.id);
      db.prepare(`INSERT INTO symbols (file_id, name, kind, start_line, end_line, exported) VALUES (?, 'helper', 'function', 1, 2, 1)`).run(b.id);
      db.prepare(`INSERT INTO symbols (file_id, name, kind, start_line, end_line, exported) VALUES (?, 'utility', 'function', 1, 2, 1)`).run(c.id);
      const sa = db.prepare(`SELECT id FROM symbols WHERE name = 'authenticate'`).get() as { id: number };
      const sh = db.prepare(`SELECT id FROM symbols WHERE name = 'helper'`).get() as { id: number };
      const su = db.prepare(`SELECT id FROM symbols WHERE name = 'utility'`).get() as { id: number };
      // A imports B (so helper is dependent of authenticate's file via edge).
      db.prepare(`INSERT INTO edges (from_symbol_id, to_symbol_id, kind) VALUES (?, ?, 'imports')`).run(sa.id, sh.id);
      // B imports C.
      db.prepare(`INSERT INTO edges (from_symbol_id, to_symbol_id, kind) VALUES (?, ?, 'imports')`).run(sh.id, su.id);
    });

    afterAll(() => {
      closeDb();
      rmSync(tmpDir, { recursive: true, force: true });
    });

    it('top result for query "auth" is the seed file (a.ts)', () => {
      const r = retrieve(db, 'auth', { topK: 3 });
      expect(r.length).toBeGreaterThan(0);
      // Top 3 includes a.ts, b.ts, c.ts.
      const paths = r.map((h) => h.path);
      expect(paths).toContain('a.ts');
      expect(r[0].path).toBe('a.ts');
      // Has auth-related symbol in top-3.
      const top3HasAuth = r.slice(0, 3).some((h) =>
        h.symbols.some((s) => s.name.toLowerCase().includes('auth'))
      );
      expect(top3HasAuth).toBe(true);
    });

    it('payload contains path/score/symbols/summary plus additive counts and no body/content', () => {
      const r = retrieve(db, 'auth');
      expect(r.length).toBeGreaterThan(0);
      const keys = Object.keys(r[0]).sort().join(',');
      expect(keys).toBe('callerCount,path,score,summary,symbols,usageCount');
    });

    it('keeps multi-hit path order and per-hit symbol order unchanged', () => {
      const dir = mkdtempSync(join(tmpdir(), 'deepindex-order-'));
      const localDb = initDb(join(dir, 'test.db'));
      localDb.exec(`INSERT INTO files (path, hash, mtime, size, language, parsed_at) VALUES ('a.ts','h',1,1,'ts',1)`);
      localDb.exec(`INSERT INTO files (path, hash, mtime, size, language, parsed_at) VALUES ('b.ts','h',1,1,'ts',1)`);
      const a = (localDb.prepare(`SELECT id FROM files WHERE path='a.ts'`).get() as { id: number }).id;
      const b = (localDb.prepare(`SELECT id FROM files WHERE path='b.ts'`).get() as { id: number }).id;
      // Insert authHelper before auth so the pre-existing per-file symbol order
      // (row insertion order) is observable in the result.
      localDb.prepare(`INSERT INTO symbols (file_id, name, kind, start_line, end_line, exported) VALUES (?, 'authHelper', 'function', 5, 6, 1)`).run(a);
      localDb.prepare(`INSERT INTO symbols (file_id, name, kind, start_line, end_line, exported) VALUES (?, 'auth', 'function', 1, 2, 1)`).run(a);
      localDb.prepare(`INSERT INTO symbols (file_id, name, kind, start_line, end_line, exported) VALUES (?, 'authB', 'function', 1, 2, 1)`).run(b);

      const r = retrieve(localDb, 'auth', { topK: 5 });

      // Two seed files at depth 0: a.ts wins on lexical tfidf, b.ts has proximity only.
      expect(r.map((h) => h.path)).toEqual(['a.ts', 'b.ts']);
      expect(r.map((h) => h.symbols.map((s) => s.name))).toEqual([
        ['authHelper', 'auth'],
        ['authB'],
      ]);
      expect(r[0]!.score).toBeGreaterThan(r[1]!.score);
      // authB now tokenises to `auth` + `b`, so b.ts is a real lexical match and
      // scores above pure proximity (0.4) rather than exactly at it.
      expect(r[1]!.score).toBeGreaterThan(0.4);
      expect(r[1]!.score).toBeLessThan(1);
      expect(r.map((h) => h.summary)).toEqual(['', '']);
      localDb.close();
      rmSync(dir, { recursive: true, force: true });
    });

    it('exposes zero usage and caller counts when the store has no references', () => {
      const r = retrieve(db, 'auth');

      expect(r.length).toBeGreaterThan(0);
      for (const hit of r) {
        expect(Number.isInteger(hit.usageCount)).toBe(true);
        expect(Number.isInteger(hit.callerCount)).toBe(true);
        expect(hit.usageCount).toBe(0);
        expect(hit.callerCount).toBe(0);
      }
    });

    it('exposes the real symbol id, additively, on each hit symbol', () => {
      const actual = db
        .prepare(`SELECT id FROM symbols WHERE name = 'authenticate'`)
        .get() as { id: number };
      const r = retrieve(db, 'auth');

      const symbol = r[0]!.symbols.find((s) => s.name === 'authenticate');
      expect(symbol!.id).toBe(actual.id);
      // The pre-existing fields keep their values.
      expect(symbol).toMatchObject({
        name: 'authenticate',
        kind: 'function',
        startLine: 1,
        endLine: 2,
        exported: true,
      });
    });

    it('empty DB -> []', () => {
      const dir = mkdtempSync(join(tmpdir(), 'deepindex-retrieve-empty-'));
      const localDb = initDb(join(dir, 'test.db'));
      expect(retrieve(localDb, 'anything')).toEqual([]);
      localDb.close();
      rmSync(dir, { recursive: true, force: true });
    });

    it('non-matching query returns [] (no seeds found)', () => {
      const r = retrieve(db, 'zzzzz_definitely_no_match', { topK: 10 });
      expect(r.length).toBe(0);
    });

    it('default topK is 10', () => {
      expect(DEFAULT_TOP_K).toBe(10);
    });
  });

  describe('graph BFS combined score', () => {
    it('seed file (depth 0) ranks higher than depth-1 and depth-2 dependents', () => {
      const dir = mkdtempSync(join(tmpdir(), 'deepindex-bfs-'));
      const db = initDb(join(dir, 'test.db'));
      db.exec(`INSERT INTO files (path, hash, mtime, size, language, parsed_at) VALUES ('a.ts','h',1,1,'ts',1)`);
      db.exec(`INSERT INTO files (path, hash, mtime, size, language, parsed_at) VALUES ('b.ts','h',1,1,'ts',1)`);
      db.exec(`INSERT INTO files (path, hash, mtime, size, language, parsed_at) VALUES ('c.ts','h',1,1,'ts',1)`);
      const a = (db.prepare(`SELECT id FROM files WHERE path='a.ts'`).get() as { id: number }).id;
      const b = (db.prepare(`SELECT id FROM files WHERE path='b.ts'`).get() as { id: number }).id;
      const c = (db.prepare(`SELECT id FROM files WHERE path='c.ts'`).get() as { id: number }).id;
      // Symbols that do NOT contain 'auth' as a substring, so the LIKE branch
      // does not accidentally make b/c depth-0 seeds.
      db.prepare(`INSERT INTO symbols (file_id, name, kind, start_line, end_line, exported) VALUES (?, 'auth', 'function', 1, 2, 1)`).run(a);
      db.prepare(`INSERT INTO symbols (file_id, name, kind, start_line, end_line, exported) VALUES (?, 'zzz_b', 'function', 1, 2, 1)`).run(b);
      db.prepare(`INSERT INTO symbols (file_id, name, kind, start_line, end_line, exported) VALUES (?, 'zzz_c', 'function', 1, 2, 1)`).run(c);
      const sa = (db.prepare(`SELECT id FROM symbols WHERE name='auth'`).get() as { id: number }).id;
      const sb = (db.prepare(`SELECT id FROM symbols WHERE name='zzz_b'`).get() as { id: number }).id;
      const sc = (db.prepare(`SELECT id FROM symbols WHERE name='zzz_c'`).get() as { id: number }).id;
      // b depends on a (b's symbol points to a's symbol); c depends on b.
      // getDependents(seed) walks edges WHERE to_symbol_id = seed, returning
      // from_symbol_id. So getDependents(sa, 1) -> [sb], getDependents(sa, 2) -> [sb, sc].
      db.prepare(`INSERT INTO edges (from_symbol_id, to_symbol_id, kind) VALUES (?, ?, 'imports')`).run(sb, sa);
      db.prepare(`INSERT INTO edges (from_symbol_id, to_symbol_id, kind) VALUES (?, ?, 'imports')`).run(sc, sb);
      const r = retrieve(db, 'auth', { topK: 5 });
      // a.ts is the seed file (depth 0); b.ts is depth-1; c.ts is depth-2.
      expect(r[0].path).toBe('a.ts');
      const byPath = new Map(r.map((h) => [h.path, h.score]));
      const aScore = byPath.get('a.ts')!;
      const bScore = byPath.get('b.ts')!;
      const cScore = byPath.get('c.ts')!;
      expect(aScore).toBeGreaterThan(bScore);
      expect(bScore).toBeGreaterThan(cScore);
      db.close();
      rmSync(dir, { recursive: true, force: true });
    });

    it('depth-1 file with the same keyword outranks a depth-2 file', () => {
      const dir = mkdtempSync(join(tmpdir(), 'deepindex-bfs2-'));
      const db = initDb(join(dir, 'test.db'));
      db.exec(`INSERT INTO files (path, hash, mtime, size, language, parsed_at) VALUES ('seed.ts','h',1,1,'ts',1)`);
      db.exec(`INSERT INTO files (path, hash, mtime, size, language, parsed_at) VALUES ('near.ts','h',1,1,'ts',1)`);
      db.exec(`INSERT INTO files (path, hash, mtime, size, language, parsed_at) VALUES ('far.ts','h',1,1,'ts',1)`);
      const seed = (db.prepare(`SELECT id FROM files WHERE path='seed.ts'`).get() as { id: number }).id;
      const near = (db.prepare(`SELECT id FROM files WHERE path='near.ts'`).get() as { id: number }).id;
      const far = (db.prepare(`SELECT id FROM files WHERE path='far.ts'`).get() as { id: number }).id;
      // Symbols: 'auth' for seed (exact match), 'near' for near (no match),
      // 'far' for far (no match). Use path tokens via 'auth' as a path token:
      // we use 'authx' as the keyword in 'near.ts' and 'authy' in 'far.ts'
      // file paths so that LIKE substring match doesn't promote them to depth 0.
      // We rely on path tokens for keyword matching here.
      db.prepare(`INSERT INTO symbols (file_id, name, kind, start_line, end_line, exported) VALUES (?, 'auth', 'function', 1, 2, 1)`).run(seed);
      db.prepare(`INSERT INTO symbols (file_id, name, kind, start_line, end_line, exported) VALUES (?, 'near', 'function', 1, 2, 1)`).run(near);
      db.prepare(`INSERT INTO symbols (file_id, name, kind, start_line, end_line, exported) VALUES (?, 'far', 'function', 1, 2, 1)`).run(far);
      const sa = (db.prepare(`SELECT id FROM symbols WHERE name='auth'`).get() as { id: number }).id;
      const sn = (db.prepare(`SELECT id FROM symbols WHERE name='near'`).get() as { id: number }).id;
      const sf = (db.prepare(`SELECT id FROM symbols WHERE name='far'`).get() as { id: number }).id;
      // near depends on seed; far depends on near.
      db.prepare(`INSERT INTO edges (from_symbol_id, to_symbol_id, kind) VALUES (?, ?, 'imports')`).run(sn, sa);
      db.prepare(`INSERT INTO edges (from_symbol_id, to_symbol_id, kind) VALUES (?, ?, 'imports')`).run(sf, sn);
      // Query 'auth' only matches seed.ts via exact symbol name. near/far get
      // only graphProximity: near depth 1 (proximity 0.5) > far depth 2 (proximity 0.333).
      const r = retrieve(db, 'auth', { topK: 5 });
      const nearRow = r.find((h) => h.path === 'near.ts')!;
      const farRow = r.find((h) => h.path === 'far.ts')!;
      expect(nearRow.score).toBeGreaterThan(farRow.score);
      db.close();
      rmSync(dir, { recursive: true, force: true });
    });

    it('seed file with no keyword match is still included (depth 0 proximity alone)', () => {
      const dir = mkdtempSync(join(tmpdir(), 'deepindex-bfs3-'));
      const db = initDb(join(dir, 'test.db'));
      db.exec(`INSERT INTO files (path, hash, mtime, size, language, parsed_at) VALUES ('unrelated_seed.ts','h',1,1,'ts',1)`);
      db.exec(`INSERT INTO files (path, hash, mtime, size, language, parsed_at) VALUES ('other.ts','h',1,1,'ts',1)`);
      const a = (db.prepare(`SELECT id FROM files WHERE path='unrelated_seed.ts'`).get() as { id: number }).id;
      const b = (db.prepare(`SELECT id FROM files WHERE path='other.ts'`).get() as { id: number }).id;
      db.prepare(`INSERT INTO symbols (file_id, name, kind, start_line, end_line, exported) VALUES (?, 'auth', 'function', 1, 2, 1)`).run(a);
      db.prepare(`INSERT INTO symbols (file_id, name, kind, start_line, end_line, exported) VALUES (?, 'zzz_nomatch', 'function', 1, 2, 1)`).run(b);
      // Query 'auth' has exact match in seed file; depth 0 proximity makes the
      // seed file rank even though no other file has the keyword.
      const r = retrieve(db, 'auth', { topK: 5 });
      expect(r.length).toBeGreaterThan(0);
      expect(r[0].path).toBe('unrelated_seed.ts');
      expect(r[0].score).toBeGreaterThan(0);
      db.close();
      rmSync(dir, { recursive: true, force: true });
    });
  });

  describe('payload summary (RTRV-03)', () => {
    it('summary skips leading comment lines and uses the real function body', () => {
      const dir = mkdtempSync(join(tmpdir(), 'deepindex-summary-'));
      const dbPath = join(dir, 'test.db');
      const db = initDb(dbPath);
      // The fixture file is at fixtures/sample-repo/src/with-comments.ts.
      // Symbol rows are 0-based tree-sitter rows: 'export function auth' is row 2
      // and the closing brace is row 4.
      const rel = 'src/with-comments.ts';
      db.exec(
        `INSERT INTO files (path, hash, mtime, size, language, parsed_at) VALUES ('${rel}', 'h', 1, 1, 'ts', 1)`
      );
      const fid = (db.prepare(`SELECT id FROM files WHERE path = ?`).get(rel) as { id: number }).id;
      db.prepare(
        `INSERT INTO symbols (file_id, name, kind, start_line, end_line, exported) VALUES (?, 'auth', 'function', 2, 4, 1)`
      ).run(fid);
      const r = retrieve(db, 'auth', { repoPath: resolve(process.cwd(), 'fixtures/sample-repo') });
      expect(r.length).toBeGreaterThan(0);
      const hit = r[0];
      expect(hit.summary).not.toMatch(/^\/\/ header comment/);
      expect(hit.summary).toMatch(/export function auth/);
      db.close();
      rmSync(dir, { recursive: true, force: true });
    });

    it('treats symbol rows as 0-based: no preceding line, includes the last line', () => {
      const dir = mkdtempSync(join(tmpdir(), 'deepindex-summary-rows-'));
      const dbPath = join(dir, 'test.db');
      const db = initDb(dbPath);
      // Row 0 is UNRELATED, the auth symbol spans comment rows 1-2 and its
      // declaration is the symbol's last line (row 3). Reading a 0-based start
      // as 1-based would summarize row 0; dropping the +1 end would miss row 3.
      const rel = 'summary.ts';
      writeFileSync(
        join(dir, rel),
        [
          `const UNRELATED = 'untouched';`,
          `// auth function follows`,
          `// (second comment line)`,
          `export function auth(): number { return 1; }`,
        ].join('\n')
      );
      db.exec(
        `INSERT INTO files (path, hash, mtime, size, language, parsed_at) VALUES ('${rel}', 'h', 1, 1, 'ts', 1)`
      );
      const fid = (db.prepare(`SELECT id FROM files WHERE path = ?`).get(rel) as { id: number }).id;
      db.prepare(
        `INSERT INTO symbols (file_id, name, kind, start_line, end_line, exported) VALUES (?, 'auth', 'function', 1, 3, 1)`
      ).run(fid);
      const r = retrieve(db, 'auth', { repoPath: dir });
      expect(r.length).toBeGreaterThan(0);
      const hit = r[0];
      expect(hit.summary).not.toMatch(/UNRELATED/);
      expect(hit.summary).toMatch(/export function auth/);
      expect(hit.summary).toContain('return 1');
      db.close();
      rmSync(dir, { recursive: true, force: true });
    });

    it('summarizes a parser-realistic span that starts at the declaration row', () => {
      const dir = mkdtempSync(join(tmpdir(), 'deepindex-summary-decl-'));
      const dbPath = join(dir, 'test.db');
      const db = initDb(dbPath);
      // A real parser starts a symbol's span at its declaration, not at any
      // preceding line. With the declaration at row 1, treating 0-based rows
      // as 1-based would summarize the unrelated row 0 instead.
      const rel = 'decl.ts';
      writeFileSync(
        join(dir, rel),
        [
          `const UNRELATED = 'untouched';`,
          `export function auth(): number {`,
          `  return 1;`,
          `}`,
          `const TRAILING = 'untouched';`,
        ].join('\n')
      );
      db.exec(
        `INSERT INTO files (path, hash, mtime, size, language, parsed_at) VALUES ('${rel}', 'h', 1, 1, 'ts', 1)`
      );
      const fid = (db.prepare(`SELECT id FROM files WHERE path = ?`).get(rel) as { id: number }).id;
      // tree-sitter span: declaration row 1 through closing brace row 3.
      db.prepare(
        `INSERT INTO symbols (file_id, name, kind, start_line, end_line, exported) VALUES (?, 'auth', 'function', 1, 3, 1)`
      ).run(fid);
      const r = retrieve(db, 'auth', { repoPath: dir });
      expect(r.length).toBeGreaterThan(0);
      const hit = r[0];
      expect(hit.summary).toMatch(/^export function auth/);
      expect(hit.summary).not.toMatch(/UNRELATED|TRAILING/);
      db.close();
      rmSync(dir, { recursive: true, force: true });
    });

    it('payload keys are exactly the original four plus the additive counts', () => {
      const dir = mkdtempSync(join(tmpdir(), 'deepindex-payload-'));
      const db = initDb(join(dir, 'test.db'));
      db.exec(`INSERT INTO files (path, hash, mtime, size, language, parsed_at) VALUES ('x.ts','h',1,1,'ts',1)`);
      const fid = (db.prepare(`SELECT id FROM files WHERE path='x.ts'`).get() as { id: number }).id;
      db.prepare(`INSERT INTO symbols (file_id, name, kind, start_line, end_line, exported) VALUES (?, 'auth', 'function', 1, 2, 1)`).run(fid);
      const r = retrieve(db, 'auth');
      expect(r.length).toBeGreaterThan(0);
      expect(Object.keys(r[0]).sort().join(',')).toBe(
        'callerCount,path,score,summary,symbols,usageCount'
      );
      db.close();
      rmSync(dir, { recursive: true, force: true });
    });
  });

  // DI-08(a): the lexical retrieve path must seed from file PATH tokens too
  // (symbol-only seeding made symbol-free files unreachable), and must try
  // light plural-stripped variants of query tokens alongside the raw token.
  describe('path-token seeding + light variants (DI-08a)', () => {
    it('recovers a symbol-free file via a path token', () => {
      const dir = mkdtempSync(join(tmpdir(), 'deepindex-pathseed-'));
      const db = initDb(join(dir, 'test.db'));
      db.exec(`INSERT INTO files (path, hash, mtime, size, language, parsed_at)
               VALUES ('src/main/resources/application.properties', 'h1', 1, 1, 'properties', 1)`);
      // application.properties has NO symbols — only its PATH can seed it.
      const r = retrieve(db, 'application properties datasource', { topK: 5 });
      expect(r.map((h) => h.path)).toContain('src/main/resources/application.properties');
      db.close();
      rmSync(dir, { recursive: true, force: true });
    });

    it('plural query variant matches a singular path/symbol term', () => {
      const dir = mkdtempSync(join(tmpdir(), 'deepindex-variant-'));
      const db = initDb(join(dir, 'test.db'));
      db.exec(`INSERT INTO files (path, hash, mtime, size, language, parsed_at)
               VALUES ('src/validation/ValidationService.java', 'h1', 1, 1, 'java', 1)`);
      const fid = (db.prepare(`SELECT id FROM files WHERE path = 'src/validation/ValidationService.java'`).get() as { id: number }).id;
      db.prepare(`INSERT INTO symbols (file_id, name, kind, start_line, end_line, exported) VALUES (?, 'validatePayout', 'method', 1, 2, 1)`).run(fid);
      // 'validations' is a near-miss today: exact name miss, and neither the
      // symbol 'validatePayout' nor the path contains the plural substring.
      const r = retrieve(db, 'validations', { topK: 5 });
      expect(r.map((h) => h.path)).toContain('src/validation/ValidationService.java');
      db.close();
      rmSync(dir, { recursive: true, force: true });
    });
  });

  // Task 2.4: additive usage/caller counts on each hit, and a regression guard for
  // the Task 1.4 getDependents kinds contract that retrieval continues to rely on.
  describe('additive usage and caller counts', () => {
    function insertRef(
      db: Database.Database,
      fileId: number,
      fromSymbolId: number,
      targetSymbolId: number | null,
      line: number,
      confidence: 'exact' | 'unresolved'
    ): void {
      db.prepare(
        `INSERT INTO symbol_refs
           (file_id, from_symbol_id, name, kind, start_line, start_col, end_line, end_col,
            receiver, target_symbol_id, confidence)
         VALUES (?, ?, 'target', 'call', ?, 0, ?, 0, NULL, ?, ?)`
      ).run(fileId, fromSymbolId, line, line, targetSymbolId, confidence);
    }

    it('counts rows in the hit file and resolved refs into its symbols', () => {
      const dir = mkdtempSync(join(tmpdir(), 'deepindex-counts-'));
      const db = initDb(join(dir, 'test.db'));
      db.exec(`INSERT INTO files (path, hash, mtime, size, language, parsed_at) VALUES ('a.ts','h',1,1,'ts',1)`);
      db.exec(`INSERT INTO files (path, hash, mtime, size, language, parsed_at) VALUES ('b.ts','h',1,1,'ts',1)`);
      const a = (db.prepare(`SELECT id FROM files WHERE path='a.ts'`).get() as { id: number }).id;
      const b = (db.prepare(`SELECT id FROM files WHERE path='b.ts'`).get() as { id: number }).id;
      db.prepare(`INSERT INTO symbols (file_id, name, kind, start_line, end_line, exported) VALUES (?, 'target', 'function', 1, 2, 1)`).run(a);
      db.prepare(`INSERT INTO symbols (file_id, name, kind, start_line, end_line, exported) VALUES (?, 'callerA', 'function', 1, 2, 1)`).run(a);
      db.prepare(`INSERT INTO symbols (file_id, name, kind, start_line, end_line, exported) VALUES (?, 'callerB', 'function', 1, 2, 1)`).run(b);
      const target = (db.prepare(`SELECT id FROM symbols WHERE name='target'`).get() as { id: number }).id;
      const callerA = (db.prepare(`SELECT id FROM symbols WHERE name='callerA'`).get() as { id: number }).id;
      const callerB = (db.prepare(`SELECT id FROM symbols WHERE name='callerB'`).get() as { id: number }).id;

      // Two rows in a.ts (one resolved to a's symbol, one unresolved).
      insertRef(db, a, callerA, target, 2, 'exact');
      insertRef(db, a, callerA, null, 3, 'unresolved');
      // Two resolved rows in b.ts targeting a's symbol, plus one unresolved.
      insertRef(db, b, callerB, target, 2, 'exact');
      insertRef(db, b, callerB, target, 3, 'exact');
      insertRef(db, b, callerB, null, 4, 'unresolved');

      const r = retrieve(db, 'target');

      // Only a.ts is seeded; b.ts has no matching symbol or path token.
      expect(r.map((h) => h.path)).toEqual(['a.ts']);
      expect(Number.isInteger(r[0]!.usageCount)).toBe(true);
      expect(Number.isInteger(r[0]!.callerCount)).toBe(true);
      expect(r[0]!.usageCount).toBe(2);
      // All three resolved rows target a's symbol; the two unresolved rows are excluded.
      expect(r[0]!.callerCount).toBe(3);
      db.close();
      rmSync(dir, { recursive: true, force: true });
    });

    it('keeps getDependents import-only by default and call-aware when opted in', () => {
      const dir = mkdtempSync(join(tmpdir(), 'deepindex-dependents-'));
      const db = initDb(join(dir, 'test.db'));
      db.exec(`INSERT INTO files (path, hash, mtime, size, language, parsed_at) VALUES ('a.ts','h',1,1,'ts',1)`);
      db.exec(`INSERT INTO files (path, hash, mtime, size, language, parsed_at) VALUES ('b.ts','h',1,1,'ts',1)`);
      db.exec(`INSERT INTO files (path, hash, mtime, size, language, parsed_at) VALUES ('c.ts','h',1,1,'ts',1)`);
      const a = (db.prepare(`SELECT id FROM files WHERE path='a.ts'`).get() as { id: number }).id;
      const b = (db.prepare(`SELECT id FROM files WHERE path='b.ts'`).get() as { id: number }).id;
      const c = (db.prepare(`SELECT id FROM files WHERE path='c.ts'`).get() as { id: number }).id;
      db.prepare(`INSERT INTO symbols (file_id, name, kind, start_line, end_line, exported) VALUES (?, 'sa', 'function', 1, 2, 1)`).run(a);
      db.prepare(`INSERT INTO symbols (file_id, name, kind, start_line, end_line, exported) VALUES (?, 'sb', 'function', 1, 2, 1)`).run(b);
      db.prepare(`INSERT INTO symbols (file_id, name, kind, start_line, end_line, exported) VALUES (?, 'sc', 'function', 1, 2, 1)`).run(c);
      const sa = (db.prepare(`SELECT id FROM symbols WHERE name='sa'`).get() as { id: number }).id;
      const sb = (db.prepare(`SELECT id FROM symbols WHERE name='sb'`).get() as { id: number }).id;
      const sc = (db.prepare(`SELECT id FROM symbols WHERE name='sc'`).get() as { id: number }).id;
      db.prepare(`INSERT INTO edges (from_symbol_id, to_symbol_id, kind) VALUES (?, ?, 'imports')`).run(sa, sb);
      db.prepare(`INSERT INTO edges (from_symbol_id, to_symbol_id, kind) VALUES (?, ?, 'calls')`).run(sc, sb);

      expect(getDependents(db, sb)).toEqual([sa]);
      expect(getDependents(db, sb, 1, ['calls'])).toEqual([sc]);
      db.close();
      rmSync(dir, { recursive: true, force: true });
    });
  });
});
