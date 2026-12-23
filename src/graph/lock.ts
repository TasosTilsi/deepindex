import type Database from 'better-sqlite3';
import { closeSync, openSync, readFileSync, statSync, unlinkSync, writeSync } from 'node:fs';

/** The lock is advisory and lives next to the database: `<db>.build.lock`. */
const STALE_MS = 30 * 60 * 1000;

export interface BuildLockInfo {
  pid: number;
  startedAt: number;
  root: string;
}

/** Another build owns the store. Carries the holder details so the CLI can print them. */
export class BuildLockedError extends Error {
  constructor(
    readonly lockPath: string,
    readonly holder: BuildLockInfo | null
  ) {
    super(
      holder
        ? `another deepindex build (pid ${holder.pid}, started ${new Date(
            holder.startedAt
          ).toISOString()}, root ${holder.root}) holds ${lockPath}; wait for it to finish ` +
            `or delete the lock file if that process is gone`
        : `another deepindex build holds ${lockPath}; wait for it to finish or delete the lock ` +
            `file if no build is running`
    );
    this.name = 'BuildLockedError';
  }
}

export interface BuildLock {
  release(): void;
}

function lockPathFor(db: Database.Database): string | null {
  // In-memory databases (tests, one-shot analysis) have no path to lock.
  if (!db.name || db.name === ':memory:') return null;
  return `${db.name}.build.lock`;
}

/** Read the holder; null when the file is missing or unreadable. */
function readHolder(lockPath: string): BuildLockInfo | null {
  try {
    const parsed = JSON.parse(readFileSync(lockPath, 'utf8')) as Partial<BuildLockInfo>;
    if (typeof parsed.pid !== 'number' || typeof parsed.startedAt !== 'number') return null;
    return {
      pid: parsed.pid,
      startedAt: parsed.startedAt,
      root: typeof parsed.root === 'string' ? parsed.root : '',
    };
  } catch {
    return null;
  }
}

/** Age from the contents when readable, else the file mtime, so a corrupt lock still expires. */
function lockAge(lockPath: string, holder: BuildLockInfo | null): number {
  if (holder) return Date.now() - holder.startedAt;
  try {
    return Date.now() - statSync(lockPath).mtimeMs;
  } catch {
    return STALE_MS;
  }
}

/** A readable lock this old is stolen even from a live pid: no index comes close (19 min
 *  measured), and a killed builder whose pid was reused would otherwise wedge the store. */
const LIVE_LOCK_CEILING_MS = 12 * 60 * 60 * 1000;

function isStale(lockPath: string, holder: BuildLockInfo | null): boolean {
  // A readable lock is stale when its holder is gone, or when it is old enough that the pid
  // must have been reused. Age alone is not enough inside any plausible build: a 12-19 minute
  // index is normal on a large repository, and stealing it lets two processes prune the same
  // store concurrently.
  if (holder) {
    try {
      process.kill(holder.pid, 0);
      return Date.now() - holder.startedAt > LIVE_LOCK_CEILING_MS;
    } catch (err) {
      // ESRCH: no such process. EPERM means it exists but belongs to another user.
      return (err as NodeJS.ErrnoException).code === 'ESRCH';
    }
  }
  // Unreadable or corrupt: nothing can prove the holder is alive, so the file's
  // age is the only signal left. A killed writer must not wedge the store.
  return lockAge(lockPath, null) > STALE_MS;
}

/**
 * Take the per-store build lock. Created with `O_EXCL`, so two builders cannot both hold it.
 * A lock whose pid is gone, one older than 12 hours (pid reuse), or one that is unreadable and
 * older than 30 minutes, is stolen.
 * Returns a no-op lock for an in-memory database.
 */
export function acquireBuildLock(db: Database.Database, root: string): BuildLock {
  const lockPath = lockPathFor(db);
  if (!lockPath) return { release: () => {} };

  const info: BuildLockInfo = { pid: process.pid, startedAt: Date.now(), root };

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(lockPath, 'wx');
      try {
        writeSync(fd, JSON.stringify(info));
      } finally {
        closeSync(fd);
      }
      return {
        release: () => {
          // Only remove a lock we still own; a stale takeover may have replaced it.
          const current = readHolder(lockPath);
          if (current?.pid !== info.pid || current.startedAt !== info.startedAt) return;
          try {
            unlinkSync(lockPath);
          } catch {
            // Already gone.
          }
        },
      };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      // The database directory is gone (a missing repo root, or a deleted checkout). There
      // is no store to contend with; buildGraph's own existence check reports the real problem.
      if (code === 'ENOENT') return { release: () => {} };
      if (code !== 'EEXIST') throw err;
      const holder = readHolder(lockPath);
      if (!isStale(lockPath, holder)) {
        throw new BuildLockedError(lockPath, holder);
      }
      // Stale: remove and retry once. A concurrent stealer may win; the retry then sees EEXIST
      // and reports the (fresh) holder.
      try {
        unlinkSync(lockPath);
      } catch {
        // Another process already removed it.
      }
    }
  }

  throw new BuildLockedError(lockPath, readHolder(lockPath));
}
