import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { buildGraph, RootMismatchError } from '../src/graph/build.js';
import { initDb, getRepoRoot } from '../src/graph/db.js';
import { sessionStart } from '../src/hooks/session-start.js';

/**
 * A store belongs to the root it was built from (issue #27, B2).
 *
 * `buildGraph` used to write `repo_root` and then prune against the new walk, so indexing a
 * subdirectory deleted the parent's rows (or, above 20 files, mixed both roots). The guard now
 * refuses before any write; `--rebuild` resets the store deliberately (tested below).
 */
function runCli(
  args: string[],
  cwd: string
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolveRun) => {
    const tsxBin = resolve(process.cwd(), 'node_modules/.bin/tsx');
    const cliPath = resolve(process.cwd(), 'src/cli.ts');
    const child = spawn(tsxBin, [cliPath, ...args], { cwd });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d.toString()));
    child.stderr.on('data', (d) => (stderr += d.toString()));
    child.on('close', (code) => resolveRun({ code, stdout, stderr }));
    child.on('error', (err) =>
      resolveRun({ code: -1, stdout, stderr: stderr + '\n' + err.message })
    );
  });
}

describe('root switch guard', { timeout: 30_000 }, () => {
  let dir: string;
  let rootA: string;
  let subRoot: string;
  let rootB: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'deepindex-root-switch-'));
    rootA = join(dir, 'a');
    subRoot = join(rootA, 'pkg');
    rootB = join(dir, 'b');
    mkdirSync(subRoot, { recursive: true });
    mkdirSync(rootB);
    writeFileSync(join(rootA, 'a.ts'), 'export const a = 1;\n');
    writeFileSync(join(subRoot, 'b.ts'), 'export const b = 2;\n');
    writeFileSync(join(rootB, 'c.ts'), 'export const c = 3;\n');
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function refusal(newRoot: string): string {
    return (
      `this database was built for ${resolve(rootA)}; refusing to index ${resolve(newRoot)}. ` +
      `Use a separate --db, or re-run with --rebuild to reset the store for the new root.`
    );
  }

  it('refuses a different root and leaves the store byte-identical', async () => {
    const db = initDb(join(dir, 'store.db'));
    try {
      await buildGraph(db, rootA);
      const before = db.serialize();
      await expect(buildGraph(db, rootB)).rejects.toThrow(RootMismatchError);
      await expect(buildGraph(db, rootB)).rejects.toThrow(refusal(rootB));
      expect(getRepoRoot(db)).toBe(resolve(rootA));
      expect(db.serialize().equals(before)).toBe(true);
    } finally {
      db.close();
    }
  });

  it('refuses a subdirectory of the indexed root', async () => {
    const db = initDb(join(dir, 'sub.db'));
    try {
      await buildGraph(db, rootA);
      await expect(buildGraph(db, subRoot)).rejects.toThrow(refusal(subRoot));
    } finally {
      db.close();
    }
  });

  it('allows a different root when the store has no files', async () => {
    const empty = join(dir, 'empty');
    mkdirSync(empty);
    const db = initDb(join(dir, 'empty.db'));
    try {
      await buildGraph(db, empty);
      const stats = await buildGraph(db, rootA);
      expect(stats.fileCount).toBeGreaterThan(0);
      expect(getRepoRoot(db)).toBe(resolve(rootA));
    } finally {
      db.close();
    }
  });

  it('--rebuild at a different root resets the store', async () => {
    const db = initDb(join(dir, 'reset.db'));
    try {
      await buildGraph(db, rootA);
      db.prepare(
        `INSERT INTO cache (key, content, hash, version, confidence, size, updated_at, last_access)
         VALUES ('sentinel', 'c', 'h', 1, 1, 0, 0, 0)`
      ).run();
      db.prepare("INSERT INTO entities (id, type, name) VALUES ('e1', 'decision', 'old')").run();
      db.prepare(
        `INSERT INTO commits (sha, message, author, author_date, committer_date)
         VALUES ('abc', 'm', 'a', 'd', 'd')`
      ).run();
      db.prepare("INSERT INTO requirements (id) VALUES ('r1')").run();
      db.prepare("INSERT INTO atomic_requirements (req_id, statement) VALUES ('r1', 's')").run();
      db.prepare(
        `INSERT INTO embeddings_meta (kind, doc_id, vec_rowid, hash, model, dim, embedded_at)
         VALUES ('symbol', '1', 1, 'h', 'm', 384, 0)`
      ).run();
      db.prepare("INSERT OR REPLACE INTO metadata (key, value) VALUES ('sentinel', '1')").run();

      const stats = await buildGraph(db, rootB, { resetOnRootChange: true });

      expect(stats.fileCount).toBeGreaterThan(0);
      expect(getRepoRoot(db)).toBe(resolve(rootB));
      const paths = (
        db.prepare('SELECT path FROM files ORDER BY path').all() as { path: string }[]
      ).map((r) => r.path);
      expect(paths).toEqual(['c.ts']);
      for (const table of ['cache', 'entities', 'commits', 'requirements', 'atomic_requirements', 'embeddings_meta']) {
        const { n } = db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number };
        expect(n, table).toBe(0);
      }
      expect(
        db.prepare("SELECT value FROM metadata WHERE key = 'sentinel'").get()
      ).toBeUndefined();
    } finally {
      db.close();
    }
  });

  it('--rebuild at an empty root leaves the store byte-identical', async () => {
    const db = initDb(join(dir, 'empty-target.db'));
    try {
      await buildGraph(db, rootA);
      const empty = join(dir, 'empty-target');
      mkdirSync(empty);
      const before = db.serialize();
      let error: unknown;
      try {
        await buildGraph(db, empty, { force: true, resetOnRootChange: true });
      } catch (err) {
        error = err;
      }
      expect(db.serialize().equals(before)).toBe(true);
      expect(error).toBeInstanceOf(RootMismatchError);
      expect((error as Error).message).toContain('no indexable files');
      expect(getRepoRoot(db)).toBe(resolve(rootA));
    } finally {
      db.close();
    }
  });

  it('cli index --rebuild at an empty root exits 2 and leaves the store intact', async () => {
    const dbPath = join(dir, 'cli-empty.db');
    const empty = join(dir, 'cli-empty');
    mkdirSync(empty);
    const seed = initDb(dbPath);
    try {
      await buildGraph(seed, rootA);
    } finally {
      seed.close();
    }
    const r = await runCli(['index', empty, '--db', dbPath, '--rebuild'], dir);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain('no indexable files');
    const db = initDb(dbPath);
    try {
      expect(getRepoRoot(db)).toBe(resolve(rootA));
      const paths = (
        db.prepare('SELECT path FROM files ORDER BY path').all() as { path: string }[]
      ).map((row) => row.path);
      expect(paths).toEqual(['a.ts', 'pkg/b.ts']);
    } finally {
      db.close();
    }
  });

  it('treats a non-normalized stored root as the same root', async () => {
    const db = initDb(join(dir, 'normalized.db'));
    try {
      await buildGraph(db, rootA);
      db.prepare("UPDATE metadata SET value = ? WHERE key = 'repo_root'").run(`${rootA}/./`);
      await expect(buildGraph(db, rootA)).resolves.toBeDefined();
      expect(getRepoRoot(db)).toBe(resolve(rootA));
    } finally {
      db.close();
    }
  });

  it('force alone at a different root refuses and leaves the store intact', async () => {
    const db = initDb(join(dir, 'force-only.db'));
    try {
      await buildGraph(db, rootA);
      const before = db.serialize();
      let error: unknown;
      try {
        await buildGraph(db, rootB, { force: true });
      } catch (err) {
        error = err;
      }
      expect(db.serialize().equals(before)).toBe(true);
      expect(error).toBeInstanceOf(RootMismatchError);
      expect((error as Error).message).toBe(refusal(rootB));
      expect(getRepoRoot(db)).toBe(resolve(rootA));
    } finally {
      db.close();
    }
  });

  it('same-root force still re-parses instead of resetting', async () => {
    const db = initDb(join(dir, 'same-root.db'));
    try {
      await buildGraph(db, rootA);
      const stats = await buildGraph(db, rootA, {
        force: true,
        resetOnRootChange: true,
      });
      expect(stats.fileCount).toBeGreaterThan(0);
      expect(getRepoRoot(db)).toBe(resolve(rootA));
    } finally {
      db.close();
    }
  });

  it('cli index --rebuild switches roots and exits 0', async () => {
    const dbPath = join(dir, 'cli-reset.db');
    const seed = initDb(dbPath);
    try {
      await buildGraph(seed, rootA);
    } finally {
      seed.close();
    }
    const r = await runCli(['index', rootB, '--db', dbPath, '--rebuild'], dir);
    expect(r.code).toBe(0);
    const db = initDb(dbPath);
    try {
      expect(getRepoRoot(db)).toBe(resolve(rootB));
      const paths = (
        db.prepare('SELECT path FROM files ORDER BY path').all() as { path: string }[]
      ).map((row) => row.path);
      expect(paths).toEqual(['c.ts']);
    } finally {
      db.close();
    }
  });

  it('cli index exits 2 with the refusal text', async () => {
    const dbPath = join(dir, 'cli.db');
    const seed = initDb(dbPath);
    try {
      await buildGraph(seed, rootA);
    } finally {
      seed.close();
    }
    const r = await runCli(['index', rootB, '--db', dbPath], dir);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain(refusal(rootB));
  });

  it('sessionStart returns ok:false with the refusal text', async () => {
    const dbPath = join(dir, 'hook.db');
    const seed = initDb(dbPath);
    try {
      await buildGraph(seed, rootA);
    } finally {
      seed.close();
    }
    const r = await sessionStart(rootB, dbPath);
    expect(r.ok).toBe(false);
    expect(r.message).toBe(refusal(rootB));
  });
});
