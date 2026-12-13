// Phase 3: Watcher. chokidar-based, debounced cache invalidation.
// No auto-repair (D-04): on file change, drop the affected summary cache
// entry; the user invokes `deepindex repair` explicitly.

import chokidar from 'chokidar';
import Database from 'better-sqlite3';
import { existsSync, mkdirSync } from 'node:fs';
import { resolve, relative, dirname, basename } from 'node:path';
import { cacheDelete } from './cache.js';
import { sha256 } from './fingerprint.js';

export interface WatcherOptions {
  roots?: string[];
  debounceMs?: number;
  ignored?: string[] | null;
  dbPath: string;
  onInvalidate?: (relPath: string) => void;
  /** Called once chokidar has finished its initial scan (ready event). */
  onReady?: () => void;
}

export interface WatcherHandle {
  close(): Promise<void>;
}

const DEFAULT_DEBOUNCE_MS = 250;

export function createWatcher(opts: WatcherOptions): WatcherHandle {
  const debounceMs = opts.debounceMs ?? DEFAULT_DEBOUNCE_MS;
  const cwd = process.cwd();
  const defaultRoots = [cwd, resolve(cwd, 'src')].filter((p) => existsSync(p));
  const roots = (opts.roots && opts.roots.length > 0 ? opts.roots : defaultRoots).map((r) =>
    resolve(r)
  );

  // Validate db path up-front. Touch the parent dir + ensure the file
  // exists (read-only open needs the file to be present). Keep the
  // read-only handle for reads, and a second writable handle for
  // invalidation — `cacheDelete` issues a DELETE, which a read-only
  // connection cannot run. Both are closed on close().
  mkdirSync(dirname(opts.dbPath), { recursive: true });
  if (!existsSync(opts.dbPath)) {
    // Create via a writeable handle in a separate scope, then close.
    const w = new Database(opts.dbPath);
    w.close();
  }
  const db = new Database(opts.dbPath, { readonly: true });
  const writeDb = new Database(opts.dbPath);

  const ignored =
    opts.ignored === null
      ? ['**/.deepindex/**', '**/node_modules/**', '**/.git/**']
      : [...(opts.ignored ?? []), '**/.deepindex/**', '**/node_modules/**', '**/.git/**'];
  // The store writes a WAL and a SHM beside itself on every change, so watching them makes the
  // watcher invalidate its own cache for ever: measured live, `.deepindex.db-wal` and `-shm`
  // emitted `invalidated:` events. The database is never a source file.
  const dbBase = basename(opts.dbPath);
  const dbIgnores = [`**/${dbBase}`, `**/${dbBase}-wal`, `**/${dbBase}-shm`, `**/${dbBase}-journal`];
  const ignoredWithDb = Array.isArray(ignored) ? [...ignored, ...dbIgnores] : ignored;

  const timers = new Map<string, NodeJS.Timeout>();

  const watcher = chokidar.watch(roots, {
    ignored: ignoredWithDb,
    persistent: true,
    ignoreInitial: true,
    awaitWriteFinish: { stabilityThreshold: 100, pollInterval: 50 },
  });

  const onEvent = (absPath: string) => {
    const existing = timers.get(absPath);
    if (existing) clearTimeout(existing);
    timers.set(
      absPath,
      setTimeout(() => {
        timers.delete(absPath);
        const rel = relative(cwd, absPath);
        const key = 'summary:' + sha256(absPath);
        try {
          cacheDelete(writeDb, key);
        } catch (err) {
          // The cache table may not exist yet (e.g. watcher created before
          // `deepindex build` ran, or in tests). Treat "no such table" as a quiet
          // no-op so stderr stays clean; surface other errors.
          const msg = err instanceof Error ? err.message : String(err);
          if (!/no such table/i.test(msg)) {
            console.error(`watcher: cacheDelete failed for ${rel}: ${msg}`);
          }
        }
        console.log(`invalidated: ${rel}`);
        if (opts.onInvalidate) opts.onInvalidate(rel);
      }, debounceMs)
    );
  };

  watcher.on('add', onEvent);
  watcher.on('change', onEvent);
  watcher.on('unlink', onEvent);
  watcher.on('ready', () => {
    if (opts.onReady) opts.onReady();
  });

  return {
    async close(): Promise<void> {
      for (const t of timers.values()) clearTimeout(t);
      timers.clear();
      try {
        await watcher.close();
      } finally {
        try {
          writeDb.close();
        } catch {
          // already closed
        }
        try {
          db.close();
        } catch {
          // already closed
        }
      }
    },
  };
}
