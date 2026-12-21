import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';

// Wrap the real history reader so the test can prove no git-backed call happens.
vi.mock('../src/git/history.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/git/history.js')>();
  return { ...actual, symbolHistory: vi.fn(actual.symbolHistory) };
});

import { appendFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { initDb, closeDb } from '../src/graph/db.js';
import { buildGraph } from '../src/graph/build.js';
import { gitIndex } from '../src/git/indexer.js';
import { symbolHistory } from '../src/git/history.js';
import { apiHistory, clearHistoryCache } from '../src/dashboard/api.js';
import { createGitFixture } from './helpers/git-fixture.js';
import type Database from 'better-sqlite3';

describe('dashboard history cache', () => {
  let db: Database.Database;
  let tmpDir: string;
  let fixture: string;
  let symbolId: number;
  let symbolPath: string;

  beforeAll(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), 'deepindex-history-cache-'));
    db = initDb(join(tmpDir, 'cache.db'));
    fixture = createGitFixture();
    await buildGraph(db, fixture);
    gitIndex(db, fixture);
    const row = db
      .prepare(
        `SELECT s.id AS id, f.path AS path
           FROM symbols s JOIN files f ON f.id = s.file_id
          ORDER BY s.id LIMIT 1`
      )
      .get() as { id: number; path: string };
    symbolId = row.id;
    symbolPath = row.path;
  });

  afterAll(() => {
    closeDb();
    rmSync(tmpDir, { recursive: true, force: true });
    rmSync(fixture, { recursive: true, force: true });
  });

  beforeEach(() => {
    clearHistoryCache();
    vi.mocked(symbolHistory).mockClear();
  });

  it('serves a second request within the TTL without calling history', () => {
    const first = apiHistory(db, fixture, symbolId);
    expect(vi.mocked(symbolHistory)).toHaveBeenCalledTimes(1);

    const second = apiHistory(db, fixture, symbolId);
    expect(vi.mocked(symbolHistory)).toHaveBeenCalledTimes(1);
    expect(second).toBe(first);
    expect(vi.mocked(symbolHistory).mock.calls[0]![3]).toMatchObject({
      limit: 50,
      aggregateLimit: 1_000,
    });
  });

  it('keys by limit and recomputes after clearHistoryCache', () => {
    apiHistory(db, fixture, symbolId);
    apiHistory(db, fixture, symbolId, 10);
    expect(vi.mocked(symbolHistory)).toHaveBeenCalledTimes(2);

    apiHistory(db, fixture, symbolId, 10);
    expect(vi.mocked(symbolHistory)).toHaveBeenCalledTimes(2);

    clearHistoryCache();
    apiHistory(db, fixture, symbolId, 10);
    expect(vi.mocked(symbolHistory)).toHaveBeenCalledTimes(3);
  });

  it('invalidates when the indexed file hash changes', async () => {
    const first = apiHistory(db, fixture, symbolId);
    expect(vi.mocked(symbolHistory)).toHaveBeenCalledTimes(1);

    appendFileSync(join(fixture, symbolPath), '\n// cache invalidation\n');
    await buildGraph(db, fixture);

    const second = apiHistory(db, fixture, symbolId);
    expect(vi.mocked(symbolHistory)).toHaveBeenCalledTimes(2);
    expect(second).not.toBe(first);
  });
});
