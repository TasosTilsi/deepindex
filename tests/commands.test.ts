// In-process tests for the extracted CLI command modules. Each command is pure over
// an already-open read-only database and returns a CommandResult, so these tests
// exercise the verb logic without spawning a process.

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type Database from 'better-sqlite3';
import { makeRefDb, addFile, addSymbol } from './helpers/ref-db.js';
import { runRetrieve } from '../src/commands/retrieve.js';
import { runSearch } from '../src/commands/search.js';

/** A non-git directory: syncSafe fails silently and never touches the test repo. */
let repoPath: string;

beforeAll(() => {
  repoPath = mkdtempSync(join(tmpdir(), 'deepindex-commands-'));
});

afterAll(() => {
  rmSync(repoPath, { recursive: true, force: true });
});

describe('runRetrieve', () => {
  let db: Database.Database;

  beforeEach(() => {
    db = makeRefDb();
    const file = addFile(db, 'src/auth.ts');
    addSymbol(db, file, 'login', { startLine: 0, endLine: 10 });
  });

  afterEach(() => {
    db.close();
  });

  it('emits the API hits as JSON', () => {
    const result = runRetrieve(db, { query: 'auth', json: true, repoPath });
    expect(result.exitCode).toBe(0);
    expect(result.error).toBeUndefined();
    const parsed = JSON.parse(result.output) as Array<{ path: string; score: number }>;
    expect(parsed.length).toBeGreaterThan(0);
    expect(parsed[0]).toHaveProperty('path');
    expect(parsed[0]).toHaveProperty('score');
    expect(parsed[0]!.path).toBe('src/auth.ts');
  });

  it('emits one deterministic text line per hit', () => {
    const result = runRetrieve(db, { query: 'auth', topK: 5, repoPath });
    expect(result.exitCode).toBe(0);
    expect(result.output).toContain('src/auth.ts');
    expect(result.output).toMatch(/score=\d+\.\d{3}/);
    expect(result.output.split('\n')).toHaveLength(1);
  });

  it('rejects a non-positive or non-numeric --top-k with exit 2', () => {
    for (const topK of ['0', '-1', 'nope']) {
      const result = runRetrieve(db, { query: 'auth', topK, repoPath });
      expect(result.exitCode).toBe(2);
      expect(result.output).toBe('');
      expect(result.error).toMatch(/invalid --top-k/);
    }
  });
});

describe('runSearch', () => {
  let db: Database.Database;

  beforeEach(() => {
    db = makeRefDb();
    db.prepare(
      'INSERT INTO entities (id, type, name, content) VALUES (?, ?, ?, ?)'
    ).run('entity-1', 'decision', 'auth decision', 'we chose auth tokens');
  });

  afterEach(() => {
    db.close();
  });

  it('emits lexical entity hits in the existing text shape', async () => {
    const result = await runSearch(db, {
      query: 'auth',
      limit: 10,
      mode: 'lexical',
      repoPath,
    });
    expect(result.exitCode).toBe(0);
    expect(result.output).toContain('[decision] auth decision');
    expect(result.output).toMatch(/rank -?\d+\.\d{2}/);
  });

  it('emits the API hits as JSON when --json is set', async () => {
    const result = await runSearch(db, {
      query: 'auth',
      limit: 10,
      mode: 'lexical',
      json: true,
      repoPath,
    });
    expect(result.exitCode).toBe(0);
    const parsed = JSON.parse(result.output) as Array<{ type: string; name: string }>;
    expect(parsed[0]!.name).toBe('auth decision');
  });

  it('treats --semantic as the semantic mode shorthand', async () => {
    const result = await runSearch(db, {
      query: 'auth',
      limit: 10,
      semantic: true,
      repoPath,
    });
    expect(result.exitCode).toBe(0);
    // Semantic is disabled by default, so hybridSearch degrades to a lexical page.
    expect(result.output).toContain('auth decision');
  });

  it('rejects an invalid --limit with exit 2', async () => {
    for (const limit of ['0', '-3', 'abc']) {
      const result = await runSearch(db, { query: 'auth', limit, repoPath });
      expect(result.exitCode).toBe(2);
      expect(result.error).toMatch(/invalid --limit/);
    }
  });

  it('rejects an unknown --mode with exit 2', async () => {
    const result = await runSearch(db, {
      query: 'auth',
      mode: 'telepathic',
      repoPath,
    });
    expect(result.exitCode).toBe(2);
    expect(result.error).toMatch(/invalid --mode/);
  });
});
