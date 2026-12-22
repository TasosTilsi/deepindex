import { describe, it, expect, afterEach } from 'vitest';
import { existsSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type Database from 'better-sqlite3';
import { buildGraph, RootMismatchError } from '../src/graph/build.js';
import { initDb } from '../src/graph/db.js';
import { acquireBuildLock, BuildLockedError } from '../src/graph/lock.js';

const STALE_MS = 30 * 60 * 1000;

function makeRepo(name = 'a'): { dir: string; dbPath: string } {
  const dir = mkdtempSync(join(tmpdir(), 'deepindex-lock-'));
  writeFileSync(join(dir, 'a.ts'), 'export function alpha() { return 1; }\n');
  return { dir, dbPath: join(dir, `${name}.db`) };
}

function writeLock(lockPath: string, pid: number, startedAt: number): void {
  writeFileSync(lockPath, JSON.stringify({ pid, startedAt, root: '/somewhere' }));
}

describe('build lock', () => {
  const open: Database.Database[] = [];

  afterEach(() => {
    for (const db of open.splice(0)) {
      try {
        db.close();
      } catch {
        // already closed
      }
    }
  });

  function dbAt(path: string): Database.Database {
    const db = initDb(path);
    open.push(db);
    return db;
  }

  it('takes over a lock whose process is gone', async () => {
    const { dir, dbPath } = makeRepo();
    try {
      const db = dbAt(dbPath);
      const lockPath = `${dbPath}.build.lock`;
      // PID 2^31-1 does not exist, so process.kill(pid, 0) throws ESRCH.
      writeLock(lockPath, 2_147_483_647, Date.now());

      const stats = await buildGraph(db, dir);
      expect(stats.fileCount).toBeGreaterThan(0);
      expect(existsSync(lockPath)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps a 30-minute-old lock while its pid is alive', () => {
    // A measured index takes 12-19 minutes, so age alone must not steal a live
    // build's lock: that would let two processes prune the same store.
    const { dir, dbPath } = makeRepo();
    try {
      const db = dbAt(dbPath);
      const lockPath = `${dbPath}.build.lock`;
      writeLock(lockPath, process.pid, Date.now() - STALE_MS - 1000);

      expect(() => acquireBuildLock(db, dir)).toThrow(BuildLockedError);
      expect(existsSync(lockPath)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('takes over an unreadable lock older than 30 minutes', () => {
    // Nothing can prove the holder is alive, so file age is the only signal left.
    const { dir, dbPath } = makeRepo();
    try {
      const db = dbAt(dbPath);
      const lockPath = `${dbPath}.build.lock`;
      writeFileSync(lockPath, 'not json');
      utimesSync(lockPath, new Date(Date.now() - STALE_MS - 1000), new Date(Date.now() - STALE_MS - 1000));

      const lock = acquireBuildLock(db, dir);
      lock.release();
      expect(existsSync(lockPath)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does not fail when the repo root no longer exists', () => {
    const { dir } = makeRepo();
    try {
      // A build pointed at a deleted checkout must reach the "not an existing directory"
      // warning, not fail on the lock path.
      const missing = join(dir, 'missing', 'x.db');
      const lock = acquireBuildLock({ name: missing } as Database.Database, dir);
      expect(() => lock.release()).not.toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses a fresh lock held by a live process', async () => {
    const { dir, dbPath } = makeRepo();
    try {
      const db = dbAt(dbPath);
      const lockPath = `${dbPath}.build.lock`;
      writeLock(lockPath, process.pid, Date.now());

      await expect(buildGraph(db, dir)).rejects.toBeInstanceOf(BuildLockedError);
      await expect(buildGraph(db, dir)).rejects.toThrow(/pid \d+/);
      // The refused build must not remove the holder's lock.
      expect(existsSync(lockPath)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('serializes two concurrent builds on the same store', async () => {
    const { dir, dbPath } = makeRepo();
    try {
      const first = dbAt(dbPath);
      const second = dbAt(dbPath);

      const running = buildGraph(first, dir);
      // The first call holds the lock synchronously before its first await.
      const refused = buildGraph(second, dir);
      await expect(refused).rejects.toBeInstanceOf(BuildLockedError);

      const stats = await running;
      expect(stats.fileCount).toBeGreaterThan(0);
      expect(existsSync(`${dbPath}.build.lock`)).toBe(false);

      // No duplicate rows: the refused build wrote nothing, and the path is unique.
      const fileCount = (first.prepare('SELECT COUNT(*) AS c FROM files').get() as { c: number }).c;
      expect(fileCount).toBe(1);
      const retried = await buildGraph(second, dir);
      expect(retried.fileCount).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('releases the lock when the root guard throws', async () => {
    const { dir, dbPath } = makeRepo();
    const other = mkdtempSync(join(tmpdir(), 'deepindex-lock-other-'));
    try {
      writeFileSync(join(other, 'b.ts'), 'export const b = 2;\n');
      const db = dbAt(dbPath);
      await buildGraph(db, dir);

      await expect(buildGraph(db, other)).rejects.toBeInstanceOf(RootMismatchError);
      expect(existsSync(`${dbPath}.build.lock`)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(other, { recursive: true, force: true });
    }
  });
});
