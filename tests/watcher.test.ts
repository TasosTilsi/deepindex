import { describe, it, expect, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import Database from 'better-sqlite3';
import { createWatcher } from '../src/watcher.js';
import { sha256 } from '../src/fingerprint.js';

describe('watcher', () => {
  it('fires onInvalidate after the debounce window when a file is appended', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'deepindex-watcher-debounce-'));
    const target = join(dir, 'a.ts');
    writeFileSync(target, 'export const x = 1;\n');

    let invalidated: string | null = null;
    let resolveEvent!: (v: string) => void;
    const event = new Promise<string>((res) => (resolveEvent = res));
    const timeout = new Promise<string>((_, rej) =>
      setTimeout(() => rej(new Error('onInvalidate timeout (2s)')), 2000)
    );

    const handle = createWatcher({
      roots: [dir],
      debounceMs: 100,
      dbPath: join(dir, 'test.db'),
      onInvalidate: (p) => {
        invalidated = p;
        resolveEvent(p);
      },
    });

    try {
      // Wait 50ms before the change so the watcher is fully ready.
      await new Promise((r) => setTimeout(r, 50));
      appendFileSync(target, '\nexport const y = 2;\n');
      const got = await Promise.race([event, timeout]);
      // Watcher reports path relative to process.cwd(), so reconstruct the
      // expected value via the same helper.
      const expected = relative(process.cwd(), target);
      expect(got).toBe(expected);
      expect(invalidated).toBe(expected);
    } finally {
      await handle.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('deletes the matching cache row on change without a readonly error', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'deepindex-watcher-delete-'));
    const target = resolve(join(dir, 'a.ts'));
    writeFileSync(target, 'export const x = 1;\n');

    // Build the store with the real `cache` schema and seed the summary row
    // the watcher should invalidate.
    const dbPath = join(dir, 'test.db');
    const seed = new Database(dbPath);
    seed.exec(`
      CREATE TABLE cache (
        key TEXT PRIMARY KEY,
        content TEXT NOT NULL,
        hash TEXT NOT NULL,
        version INTEGER NOT NULL,
        confidence REAL NOT NULL,
        size INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        last_access INTEGER NOT NULL
      );
    `);
    const key = 'summary:' + sha256(target);
    seed
      .prepare(
        `INSERT INTO cache (key, content, hash, version, confidence, size, updated_at, last_access)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(key, '{}', 'hash', 1, 1, 2, Date.now(), Date.now());
    seed.close();

    const errors: string[] = [];
    const errSpy = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      errors.push(args.map(String).join(' '));
    });

    let resolveReady!: () => void;
    const ready = new Promise<void>((r) => (resolveReady = r));
    let resolveInvalidated!: (v: string) => void;
    const invalidated = new Promise<string>((r) => (resolveInvalidated = r));

    const handle = createWatcher({
      roots: [dir],
      debounceMs: 100,
      dbPath,
      onReady: resolveReady,
      onInvalidate: resolveInvalidated,
    });

    try {
      await ready;
      appendFileSync(target, '\nexport const y = 2;\n');

      const timeout = new Promise<string>((_, rej) =>
        setTimeout(() => rej(new Error('onInvalidate timeout (2s)')), 2000)
      );
      await Promise.race([invalidated, timeout]);

      const check = new Database(dbPath, { readonly: true });
      const row = check.prepare('SELECT key FROM cache WHERE key = ?').get(key) as
        | { key: string }
        | undefined;
      check.close();

      expect(row).toBeUndefined();
      expect(errors.filter((e) => /readonly database/i.test(e))).toEqual([]);
    } finally {
      errSpy.mockRestore();
      await handle.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('constructs with default opts and exposes a close() handle', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'deepindex-watcher-default-'));
    const handle = createWatcher({ dbPath: join(dir, 'test.db'), roots: [dir] });
    try {
      expect(typeof handle.close).toBe('function');
      await handle.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('honors ignored: null (--no-ignore) and constructs without throwing', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'deepindex-watcher-noignore-'));
    const handle = createWatcher({
      dbPath: join(dir, 'test.db'),
      roots: [dir],
      ignored: null,
    });
    try {
      expect(typeof handle.close).toBe('function');
      await handle.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
