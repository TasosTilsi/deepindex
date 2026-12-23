// Hardening regressions from the 0.4.0 review pass. Each case pins one behaviour that was wrong
// or absent on the reviewed tree: a repo-config size cap, LIKE metacharacters in retrieval, the
// import-edge fan-out cap, commit-message sanitisation, and paging on the MCP call graph.

import { describe, it, expect } from 'vitest';
import { chmodSync, existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type Database from 'better-sqlite3';
import { initDb } from '../src/graph/db.js';
import { buildGraph } from '../src/graph/build.js';
import { gitIndex } from '../src/git/indexer.js';
import { repair } from '../src/repair.js';
import { resolveSymbolTarget } from '../src/graph/query.js';
import { acquireBuildLock, BuildLockedError } from '../src/graph/lock.js';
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

describe('git hardening residuals', () => {
  function gitRepo(files: Record<string, string>, message = 'init'): string {
    const dir = mkdtempSync(join(tmpdir(), 'deepindex-githard-'));
    execFileSync('git', ['init', '-q'], { cwd: dir });
    execFileSync('git', ['config', 'user.email', 't@example.com'], { cwd: dir });
    execFileSync('git', ['config', 'user.name', 'T'], { cwd: dir });
    for (const [rel, body] of Object.entries(files)) {
      mkdirSync(join(dir, rel, '..'), { recursive: true });
      writeFileSync(join(dir, rel), body);
    }
    execFileSync('git', ['add', '-A'], { cwd: dir });
    execFileSync('git', ['commit', '-qm', message], { cwd: dir });
    return dir;
  }

  it('does not run a repository-configured textconv driver when reading history', async () => {
    // `git log -p` applies `diff.<driver>.textconv`, which the repository configures.
    const dir = gitRepo({ 'src/a.ts': '// CLAIM: the cache is invalidated on write\nexport const a = 1;\n' });
    const marker = join(dir, '..', `pwned-${process.pid}`);
    try {
      const hook = join(dir, 'textconv.sh');
      writeFileSync(hook, `#!/bin/sh\ntouch ${marker}\ncat \"$1\"\n`);
      chmodSync(hook, 0o755);
      execFileSync('git', ['config', 'diff.evil.textconv', hook], { cwd: dir });
      writeFileSync(join(dir, '.gitattributes'), '*.ts diff=evil\n');
      execFileSync('git', ['add', '-A'], { cwd: dir });
      execFileSync('git', ['commit', '-qm', 'attrs'], { cwd: dir });

      const db = initDb(join(dir, 'repair.db'));
      try {
        await repair(db, dir);
      } finally {
        db.close();
      }
      expect(existsSync(marker)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(marker, { force: true });
    }
  });

  it('does not store a commit-message secret in the commits table', async () => {
    // The index copies `git log` messages into `commits.message`, which /api/commits serves.
    // Sanitizing only the derived entity left the raw copy one query away.
    const dir = gitRepo({ 'src/a.ts': 'export const a = 1;\n' }, 'add AKIAIOSFODNN7EXAMPLE for deploy');
    const db = initDb(join(dir, 'commits.db'));
    try {
      gitIndex(db, dir);
      const rows = db
        .prepare("SELECT message FROM commits WHERE message LIKE '%AKIAIOSFODNN7EXAMPLE%'")
        .all() as { message: string }[];
      expect(rows).toEqual([]);
      const total = db.prepare('SELECT COUNT(*) AS c FROM commits').get() as { c: number };
      expect(total.c).toBeGreaterThan(0);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does not store a commit-message secret in the entity content', async () => {
    // The deterministic extractor writes the message into `entities.content`, which is
    // served through FTS and MCP; only the LLM prompt used to be sanitized.
    const dir = gitRepo({ 'src/a.ts': 'export const a = 1;\n' }, 'add key AKIAIOSFODNN7EXAMPLE to config');
    const db = initDb(join(dir, 'ents.db'));
    try {
      gitIndex(db, dir);
      const rows = db
        .prepare("SELECT name, content FROM entities WHERE content LIKE '%AKIA%' OR name LIKE '%AKIA%'")
        .all() as { name: string; content: string }[];
      expect(rows).toEqual([]);
      // `entities_fts` indexes name + content, so a residual secret in the slug was still
      // searchable. The FTS table must not match it either.
      const fts = db
        .prepare("SELECT COUNT(*) AS c FROM entities_fts WHERE entities_fts MATCH 'AKIAIOSFODNN7EXAMPLE'")
        .get() as { c: number };
      expect(fts.c).toBe(0);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

});

describe('verification residuals', () => {
  it('repairs a Java import whose target file appears later', async () => {
    // The repair pass resolved without the package index, so a Java FQN import could never
    // be repaired by a newly added file.
    const dir = mkdtempSync(join(tmpdir(), 'deepindex-g4-java-'));
    const db = initDb(join(dir, 'java.db'));
    try {
      mkdirSync(join(dir, 'app'), { recursive: true });
      writeFileSync(
        join(dir, 'app', 'App.java'),
        'import p.A;\npublic class App { int f() { return A.value(); } }\n'
      );
      await buildGraph(db, dir);
      // Before the target exists the FQN is classified `external` (parsed-first rule), so
      // the repair candidate set has to include that form; what must change is the link.
      const before = db
        .prepare('SELECT resolved_file_id AS target FROM imports WHERE source = ?')
        .get('p.A') as { target: number | null };
      expect(before.target).toBeNull();

      mkdirSync(join(dir, 'p'), { recursive: true });
      writeFileSync(
        join(dir, 'p', 'A.java'),
        'package p;\npublic class A { public static int value() { return 1; } }\n'
      );
      await buildGraph(db, dir);
      const after = db
        .prepare(
          `SELECT i.resolved_file_id AS target, i.external, f.path
             FROM imports i JOIN files f ON f.id = i.resolved_file_id
            WHERE i.source = ?`
        )
        .get('p.A') as { target: number; external: number; path: string } | undefined;
      expect(after?.path).toBe('p/A.java');
      expect(after?.external).toBe(0);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('binds a bare Java lambda parameter, not the same-named static method', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'deepindex-g9-bare-'));
    const db = initDb(join(dir, 'bare.db'));
    try {
      writeFileSync(
        join(dir, 'C.java'),
        [
          'public class C {',
          '  static int helper() { return 1; }',
          '  int run(java.util.List<Integer> xs) {',
          '    xs.forEach(helper -> System.out.print(helper));',
          '    return 0;',
          '  }',
          '}',
          '',
        ].join('\n')
      );
      await buildGraph(db, dir);
      const bindings = db
        .prepare("SELECT COUNT(*) AS c FROM local_bindings WHERE name = 'helper'")
        .get() as { c: number };
      expect(bindings.c).toBeGreaterThan(0);
      const refs = db
        .prepare("SELECT confidence FROM symbol_refs WHERE name = 'helper'")
        .all() as { confidence: string }[];
      for (const row of refs) expect(row.confidence).not.toBe('exact');
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps a live-pid lock for an hour but steals it after 12 hours', () => {
    // A killed builder whose pid was reused would otherwise wedge the store forever. The
    // ceiling is far above any measured build (19 min), so a real build keeps its lock.
    const dir = mkdtempSync(join(tmpdir(), 'deepindex-lock12-'));
    try {
      const dbPath = join(dir, 'x.db');
      const db = initDb(dbPath);
      try {
        const lockPath = `${dbPath}.build.lock`;
        writeFileSync(
          lockPath,
          JSON.stringify({ pid: process.pid, startedAt: Date.now() - 60 * 60 * 1000, root: dir })
        );
        expect(() => acquireBuildLock(db, dir)).toThrow(BuildLockedError);

        writeFileSync(
          lockPath,
          JSON.stringify({
            pid: process.pid,
            startedAt: Date.now() - 13 * 60 * 60 * 1000,
            root: dir,
          })
        );
        const lock = acquireBuildLock(db, dir);
        lock.release();
        expect(existsSync(lockPath)).toBe(false);
      } finally {
        db.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

});

describe('container symbols', () => {
  async function index(files: Record<string, string>): Promise<{ db: Database.Database; dir: string }> {
    const dir = mkdtempSync(join(tmpdir(), 'deepindex-container-'));
    for (const [rel, body] of Object.entries(files)) {
      mkdirSync(join(dir, rel, '..'), { recursive: true });
      writeFileSync(join(dir, rel), body);
    }
    const db = initDb(join(dir, 'container.db'));
    await buildGraph(db, dir);
    return { db, dir };
  }

  it('indexes a namespace container and resolves Namespace.member', async () => {
    const { db, dir } = await index({
      'a.ts': 'export namespace N { export function f() { return 1; } }\n',
    });
    try {
      const names = (db.prepare('SELECT name, kind FROM symbols ORDER BY id').all() as {
        name: string;
        kind: string;
      }[]).map((row) => row.name);
      expect(names).toContain('N');
      const resolved = resolveSymbolTarget(db, 'N.f');
      expect(resolved.kind).toBe('symbol');
      if (resolved.kind === 'symbol') expect(resolved.symbol.name).toBe('f');
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does not resolve Outer.run to a class expression\'s method', async () => {
    const { db, dir } = await index({
      'b.ts': [
        'export class Outer {',
        '  inner = class Inner { run() { return 1; } };',
        '  build() { return 2; }',
        '}',
        '',
      ].join('\n'),
    });
    try {
      expect(resolveSymbolTarget(db, 'Outer.run').kind).toBe('not-found');
      expect(resolveSymbolTarget(db, 'Outer.build').kind).toBe('symbol');
      const inner = resolveSymbolTarget(db, 'Inner.run');
      expect(inner.kind).toBe('symbol');
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does not resolve C.run to a method of an anonymous class', async () => {
    const { db, dir } = await index({
      'C.java': [
        'public class C {',
        '  int f() {',
        '    Runnable r = new Runnable() { public void run() { } };',
        '    return 1;',
        '  }',
        '}',
        '',
      ].join('\n'),
    });
    try {
      expect(resolveSymbolTarget(db, 'C.run').kind).toBe('not-found');
      expect(resolveSymbolTarget(db, 'C.f').kind).toBe('symbol');
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

});

describe('parse worker crash', () => {
  it('names the file and leaves no unhandled rejection when the pool rejects', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'deepindex-pool-crash-'));
    const db = initDb(join(dir, 'crash.db'));
    let unhandled = 0;
    const onUnhandled = (): void => {
      unhandled += 1;
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      for (const name of ['a.ts', 'b.ts', 'c.ts']) {
        writeFileSync(join(dir, name), `export const ${name[0]} = 1;\n`);
      }
      await expect(
        buildGraph(db, dir, {
          jobs: 2,
          parsePool: () => ({
            parse: () => Promise.reject(new Error('worker exploded')),
            close: async () => {},
          }),
        })
      ).rejects.toThrow(/parse worker failed on .*\.ts/);
      // Let any unobserved rejection surface before the assertion.
      await new Promise((resolve) => setImmediate(resolve));
      expect(unhandled).toBe(0);
    } finally {
      process.off('unhandledRejection', onUnhandled);
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
