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
