// Task 4.1: per-symbol git history via `git log -L`.
// Builds real temp repositories because the behaviour under test is git's own
// line-tracking, which a committed fixture cannot carry.

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type Database from 'better-sqlite3';
import { fetchSymbolLog, symbolHistory, fileHistory, type RawSymbolCommit } from '../src/git/history.js';
import { runHistory } from '../src/commands/history.js';
import { getRepoRoot, initDb } from '../src/graph/db.js';
import { buildGraph } from '../src/graph/build.js';
import { gitIndex } from '../src/git/indexer.js';

const AUTHOR = 'History Author';

function git(cwd: string, args: string[]): void {
  execFileSync('git', args, { cwd, stdio: 'ignore' });
}

/** Create an empty temp repo with a deterministic identity. */
function createRepo(): string {
  const root = mkdtempSync(join(tmpdir(), 'deepindex-history-'));
  mkdirSync(join(root, 'src'), { recursive: true });
  git(root, ['init', '-q', '-b', 'main']);
  git(root, ['config', 'user.email', 'history@example.com']);
  git(root, ['config', 'user.name', AUTHOR]);
  return root;
}

/** Write one file (repo-relative) and commit it. */
function commitFile(root: string, path: string, content: string, message: string): void {
  writeFileSync(join(root, path), content);
  git(root, ['add', '-A']);
  git(root, ['commit', '-q', '-m', message]);
}

const ADD_V1 = 'export function add(a: number, b: number) { return a + b; }\n';
const ADD_V2 = 'export function add(a: number, b: number) { return a + b + 0; }\n';
const COMPUTE_V1 = 'export function compute() { return 1; }\n';
const COMPUTE_V2 = 'export function compute() { return 2; }\n';

describe('head blob stderr', () => {
  it('does not leak git stderr for a path missing from HEAD', async () => {
    const repo = createRepo();
    try {
      commitFile(repo, 'src/tracked.ts', 'export const tracked = 1;\n', 'tracked');
      // Untracked: `git diff --quiet HEAD -- path` is clean, so the HEAD blob is fetched
      // and fails. That failure is expected and must not reach the caller's stderr.
      writeFileSync(join(repo, 'src', 'untracked.ts'), 'export function ghost() { return 1; }\n');
      const dbPath = join(repo, '.deepindex.db');
      const db = initDb(dbPath);
      await buildGraph(db, repo);
      db.close();

      const r = spawnSync(
        resolve(process.cwd(), 'node_modules/.bin/tsx'),
        [
          resolve(process.cwd(), 'src/cli.ts'),
          'history',
          'src/untracked.ts:ghost',
          '--db',
          dbPath,
        ],
        { cwd: repo, encoding: 'utf8' }
      );
      expect(r.status).toBe(0);
      expect(r.stderr).not.toContain("does not exist in 'HEAD'");
      expect(r.stderr).toBe('');
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});

describe('fetchSymbolLog', () => {
  const cleanup: string[] = [];
  let repo: string;

  beforeAll(() => {
    repo = createRepo();
    cleanup.push(repo);
    commitFile(repo, 'src/math.ts', ADD_V1, 'feat: add math function');
    commitFile(repo, 'src/math.ts', ADD_V2, 'fix: adjust add body');
    commitFile(repo, 'src/other.ts', 'export const other = 1;\n', 'chore: add unrelated file');
  });

  afterAll(() => {
    for (const dir of cleanup) rmSync(dir, { recursive: true, force: true });
  });

  it('returns the two commits touching the span newest-first', () => {
    const log = fetchSymbolLog(repo, 'src/math.ts', 1, 1);
    expect(log).toHaveLength(2);
    expect(log[0]).toMatchObject({
      message: 'fix: adjust add body',
      author: AUTHOR,
      change: 'modified',
    });
    expect(log[1]).toMatchObject({
      message: 'feat: add math function',
      author: AUTHOR,
      change: 'introduced',
    });
    for (const c of log) {
      expect(c.sha).toMatch(/^[0-9a-f]{40}$/);
      expect(Number.isNaN(Date.parse(c.date))).toBe(false);
    }
    // Newest first, as git prints them.
    expect(Date.parse(log[0].date)).toBeGreaterThanOrEqual(Date.parse(log[1].date));
  });

  it('does not include commits that never touched the span', () => {
    const messages = fetchSymbolLog(repo, 'src/math.ts', 1, 1).map((c) => c.message);
    expect(messages).not.toContain('chore: add unrelated file');
  });

  it('labels a revert subject as reverted', () => {
    const revertRepo = createRepo();
    cleanup.push(revertRepo);
    commitFile(revertRepo, 'src/mul.ts', 'export function mul(a: number, b: number) { return a * b; }\n', 'feat: add mul function');
    commitFile(revertRepo, 'src/mul.ts', 'export function mul(a: number, b: number) { return a * b * 1; }\n', 'fix: adjust mul body');
    commitFile(revertRepo, 'src/mul.ts', 'export function mul(a: number, b: number) { return a * b; }\n', 'revert: undo mul tweak');

    const log = fetchSymbolLog(revertRepo, 'src/mul.ts', 1, 1);
    expect(log.length).toBeGreaterThanOrEqual(3);
    expect(log[0].change).toBe('reverted');
    expect(log[0].message).toBe('revert: undo mul tweak');
    expect(log.some((c) => c.change === 'introduced')).toBe(true);
  });

  it('labels a capital-Revert subject as reverted (case-insensitive)', () => {
    const upperRepo = createRepo();
    cleanup.push(upperRepo);
    commitFile(upperRepo, 'src/div.ts', 'export function div(a: number, b: number) { return a / b; }\n', 'feat: add div function');
    commitFile(upperRepo, 'src/div.ts', 'export function div(a: number, b: number) { return a / b / 1; }\n', 'Revert: undo div tweak');

    const log = fetchSymbolLog(upperRepo, 'src/div.ts', 1, 1);
    expect(log).toHaveLength(2);
    expect(log[0]).toMatchObject({ message: 'Revert: undo div tweak', change: 'reverted' });
    expect(log[1].change).toBe('introduced');
  });

  it('reads a multi-line span (endLine > startLine)', () => {
    const multiRepo = createRepo();
    cleanup.push(multiRepo);
    const sumV1 = 'export function sum(a: number, b: number) {\n  return a + b;\n}\n';
    const sumV2 = 'export function sum(a: number, b: number) {\n  return a + b + 0;\n}\n';
    commitFile(multiRepo, 'src/sum.ts', sumV1, 'feat: add sum function');
    commitFile(multiRepo, 'src/sum.ts', sumV2, 'fix: adjust sum body');
    commitFile(multiRepo, 'src/sum-unrelated.ts', 'export const unrelated = 1;\n', 'chore: unrelated file');

    const log = fetchSymbolLog(multiRepo, 'src/sum.ts', 1, 3);
    expect(log).toHaveLength(2);
    expect(log[0]).toMatchObject({ message: 'fix: adjust sum body', change: 'modified' });
    expect(log[1]).toMatchObject({ message: 'feat: add sum function', change: 'introduced' });
  });

  it('caps the result at limit without mislabelling a truncated oldest commit as introduced', () => {
    const log = fetchSymbolLog(repo, 'src/math.ts', 1, 1, 1);
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({ message: 'fix: adjust add body', change: 'modified' });
    // The same span read in full still labels its oldest commit introduced.
    const full = fetchSymbolLog(repo, 'src/math.ts', 1, 1);
    expect(full[full.length - 1].change).toBe('introduced');
  });

  it('defaults the limit to 50 and treats non-positive/non-finite limits as the default', () => {
    // A repo with more than 50 touching commits must not return all of them.
    const many = createRepo();
    cleanup.push(many);
    commitFile(many, 'src/many.ts', 'export const value = 0;\n', 'feat: seed value');
    for (let i = 1; i <= 55; i++) {
      commitFile(many, 'src/many.ts', `export const value = ${i};\n`, `chore: bump value ${i}`);
    }
    expect(fetchSymbolLog(many, 'src/many.ts', 1, 1)).toHaveLength(50);
    expect(fetchSymbolLog(many, 'src/many.ts', 1, 1, 0)).toHaveLength(50);
    expect(fetchSymbolLog(many, 'src/many.ts', 1, 1, -3)).toHaveLength(50);
    expect(fetchSymbolLog(many, 'src/many.ts', 1, 1, Number.NaN)).toHaveLength(50);
    expect(fetchSymbolLog(many, 'src/many.ts', 1, 1, Number.POSITIVE_INFINITY)).toHaveLength(50);
  });

  it('accepts SHA-256 commit ids', (ctx) => {
    const root = mkdtempSync(join(tmpdir(), 'deepindex-history-sha256-'));
    cleanup.push(root);
    mkdirSync(join(root, 'src'), { recursive: true });
    try {
      git(root, ['init', '-q', '-b', 'main', '--object-format=sha256']);
    } catch {
      ctx.skip();
      return;
    }
    git(root, ['config', 'user.email', 'history@example.com']);
    git(root, ['config', 'user.name', AUTHOR]);
    commitFile(root, 'src/hash.ts', 'export const hash = 1;\n', 'feat: add hash');

    const log = fetchSymbolLog(root, 'src/hash.ts', 1, 1);
    expect(log).toHaveLength(1);
    expect(log[0].sha).toMatch(/^[0-9a-f]{64}$/);
    expect(log[0].change).toBe('introduced');
  });

  it('returns [] for a non-git directory without throwing', () => {
    const plain = mkdtempSync(join(tmpdir(), 'deepindex-history-nogit-'));
    cleanup.push(plain);
    writeFileSync(join(plain, 'src-file.ts'), ADD_V1);
    expect(fetchSymbolLog(plain, 'src-file.ts', 1, 1)).toEqual([]);
  });

  it('returns [] for an inverted or invalid span', () => {
    expect(fetchSymbolLog(repo, 'src/math.ts', 2, 1)).toEqual([]);
    expect(fetchSymbolLog(repo, 'src/math.ts', 0, 1)).toEqual([]);
  });

  it('returns [] for a path that does not exist', () => {
    expect(fetchSymbolLog(repo, 'src/missing.ts', 1, 1)).toEqual([]);
  });
});

describe('RawSymbolCommit', () => {
  it('is re-exported from history.ts with the documented shape', () => {
    // Compile-time check: the public type carries exactly the contract fields.
    const record: RawSymbolCommit = {
      sha: 'a'.repeat(40),
      message: 'feat: x',
      author: 'A',
      date: new Date(0).toISOString(),
      change: 'introduced',
    };
    expect(record.change).toBe('introduced');
  });
});

describe('symbolHistory / fileHistory', () => {
  const repos: string[] = [];
  const dbDirs: string[] = [];
  const dbs: Database.Database[] = [];

  /** Create a temp repo tracked for cleanup. */
  function makeRepo(): string {
    const root = createRepo();
    repos.push(root);
    return root;
  }

  /** Write, stage and commit one file at a fixed author/committer date (and optional author). */
  function commitAt(
    root: string,
    path: string,
    content: string,
    message: string,
    date: string,
    author?: string
  ): void {
    writeFileSync(join(root, path), content);
    execFileSync('git', ['add', '-A'], { cwd: root, stdio: 'ignore' });
    execFileSync('git', ['commit', '-q', '-m', message], {
      cwd: root,
      stdio: 'ignore',
      env: {
        ...process.env,
        GIT_AUTHOR_DATE: date,
        GIT_COMMITTER_DATE: date,
        ...(author ? { GIT_AUTHOR_NAME: author, GIT_COMMITTER_NAME: author } : {}),
      },
    });
  }

  /** Build the code graph, then index git history, into a fresh DB. */
  async function buildIndexed(root: string): Promise<Database.Database> {
    const dir = mkdtempSync(join(tmpdir(), 'deepindex-history-db-'));
    dbDirs.push(dir);
    const db = initDb(join(dir, 'test.db'));
    dbs.push(db);
    await buildGraph(db, root);
    gitIndex(db, root);
    return db;
  }

  const D1 = '2024-01-01T00:00:00Z';
  const D2 = '2024-01-02T00:00:00Z';
  const D3 = '2024-01-03T00:00:00Z';
  const D4 = '2024-01-04T00:00:00Z';
  const D5 = '2024-01-05T00:00:00Z';

  afterAll(() => {
    for (const db of dbs) {
      try {
        db.close();
      } catch {
        // already closed
      }
    }
    for (const dir of [...repos, ...dbDirs]) rmSync(dir, { recursive: true, force: true });
  });

  it('returns exact history newest-first with authors and first/last dates', async () => {
    const repo = makeRepo();
    commitAt(repo, 'src/math.ts', ADD_V1, 'feat: add add function', D1);
    commitAt(repo, 'src/math.ts', ADD_V2, 'fix: adjust add body', D2);
    commitAt(repo, 'src/unrelated.ts', 'export const unrelated = 1;\n', 'chore: add unrelated file', D3);
    const db = await buildIndexed(repo);

    const history = symbolHistory(db, repo, 'add');
    expect(history).not.toBeNull();
    expect(history!.symbol.name).toBe('add');
    expect(history!.commits).toHaveLength(2);
    expect(history!.commits.every((c) => c.confidence === 'exact')).toBe(true);
    // Newest-first: the fix precedes the introduction.
    expect(history!.commits[0]!.message).toBe('fix: adjust add body');
    expect(history!.commits[1]!.message).toBe('feat: add add function');
    expect(history!.commits[0]!.change).toBe('modified');
    expect(history!.commits[1]!.change).toBe('introduced');
    expect(history!.authors).toEqual([{ name: AUTHOR, commits: 2 }]);
    expect(Date.parse(history!.firstSeen!)).toBe(Date.parse(D1));
    expect(Date.parse(history!.lastChanged!)).toBe(Date.parse(D2));
  });

  it('links a fix commit to a bug_fix entity in related.bugs', async () => {
    const repo = makeRepo();
    commitAt(repo, 'src/helper.ts', 'export function helper(a: number) { return a; }\n', 'feat: add helper', D1);
    commitAt(repo, 'src/helper.ts', 'export function helper(a: number) { return a + 1; }\n', 'fix: correct helper result', D2);
    const db = await buildIndexed(repo);

    const history = symbolHistory(db, repo, 'helper');
    expect(history).not.toBeNull();
    expect(history!.related.bugs.some((b) => b.type === 'bug_fix')).toBe(true);
    expect(history!.related.bugs[0]!.name).toBe('correct-helper-result');
  });

  it('links a @req annotation to requirements', async () => {
    const repo = makeRepo();
    commitAt(
      repo,
      'src/req.ts',
      '// @req REQ-1\nexport function governed(a: number) { return a; }\n',
      'feat: add governed',
      D1
    );
    const db = await buildIndexed(repo);

    const history = symbolHistory(db, repo, 'governed');
    expect(history).not.toBeNull();
    expect(history!.related.requirements).toEqual(['REQ-1']);
  });

  it('degrades to file-level when the stored hash differs from HEAD (dirty tree)', async () => {
    const repo = makeRepo();
    commitAt(repo, 'src/math.ts', ADD_V1, 'feat: add drifty', D1);
    const db = await buildIndexed(repo);

    // Modify the working tree without committing, then rebuild: the stored hash now
    // matches the dirty file, not HEAD.
    writeFileSync(join(repo, 'src/math.ts'), ADD_V2);
    await buildGraph(db, repo);

    const history = symbolHistory(db, repo, 'add');
    expect(history).not.toBeNull();
    expect(history!.commits.length).toBeGreaterThan(0);
    expect(history!.commits.every((c) => c.confidence === 'file-level')).toBe(true);
    expect(history!.commits[0]!.message).toBe('feat: add drifty');
    expect(history!.commits[0]!.change).toBe('modified');
  });

  it('degrades to file-level when the working tree is dirty but the index still matches HEAD', async () => {
    // PR #26 review, finding F2. `docs/USAGE.md` lists "a dirty edit to it" as a
    // file-level trigger, but the gate returned exact as soon as the HEAD blob matched
    // the stored hash — the working tree was never consulted, so an edit inside the
    // indexed span was still reported as exact history.
    const repo = makeRepo();
    commitAt(repo, 'src/math.ts', ADD_V1, 'feat: add dirty-file', D1);
    const db = await buildIndexed(repo);

    // Dirty the file and do NOT rebuild: the stored hash still matches HEAD:src/math.ts,
    // which is exactly the case that used to short-circuit to `exact`.
    writeFileSync(join(repo, 'src/math.ts'), ADD_V2);

    const history = symbolHistory(db, repo, 'add');
    expect(history).not.toBeNull();
    expect(history!.commits.length).toBeGreaterThan(0);
    expect(history!.commits.every((c) => c.confidence === 'file-level')).toBe(true);
  });

  it('returns an empty file-level history for a non-git directory without throwing', async () => {
    const plain = mkdtempSync(join(tmpdir(), 'deepindex-history-plain-'));
    repos.push(plain);
    writeFileSync(join(plain, 'plain.ts'), 'export function plain() { return 1; }\n');
    const dir = mkdtempSync(join(tmpdir(), 'deepindex-history-db-'));
    dbDirs.push(dir);
    const db = initDb(join(dir, 'test.db'));
    dbs.push(db);
    await buildGraph(db, plain);

    let history: ReturnType<typeof symbolHistory>;
    expect(() => {
      history = symbolHistory(db, plain, 'plain');
    }).not.toThrow();
    expect(history!).not.toBeNull();
    expect(history!.commits).toEqual([]);
    expect(history!.firstSeen).toBeNull();
    expect(history!.lastChanged).toBeNull();
    expect(fileHistory(db, plain, 'plain.ts')).toEqual({ total: 0, items: [], omitted: 0 });
  });

  it('caps symbol history at limit and pages file history with truthful totals', async () => {
    const repo = makeRepo();
    for (let i = 1; i <= 5; i++) {
      const date = [D1, D2, D3, D4, D5][i - 1]!;
      commitAt(
        repo,
        'src/thing.ts',
        `export function thing() { return ${i}; }\n`,
        i === 1 ? 'feat: add thing' : `chore: bump thing ${i}`,
        date
      );
    }
    const db = await buildIndexed(repo);

    const capped = symbolHistory(db, repo, 'thing', { limit: 2 });
    expect(capped!.commits).toHaveLength(2);
    expect(capped!.commits[0]!.message).toBe('chore: bump thing 5');
    expect(capped!.commits[1]!.message).toBe('chore: bump thing 4');

    // Invalid (zero) and over-max limits fall back / clamp without error.
    expect(symbolHistory(db, repo, 'thing', { limit: 0 })!.commits).toHaveLength(5);
    expect(symbolHistory(db, repo, 'thing', { limit: 999 })!.commits).toHaveLength(5);
    // A positive sub-1 fraction must round up to 1, never become LIMIT 0.
    expect(symbolHistory(db, repo, 'thing', { limit: 0.5 })!.commits).toHaveLength(1);

    const firstPage = fileHistory(db, repo, 'src/thing.ts', { limit: 2 });
    expect(firstPage.total).toBe(5);
    expect(firstPage.items).toHaveLength(2);
    expect(firstPage.omitted).toBe(3);
    expect(firstPage.items[0]!.message).toBe('chore: bump thing 5');
    expect(firstPage.items.every((c) => c.confidence === 'file-level')).toBe(true);

    // `omitted` counts every row not on this page, including rows before offset.
    const tail = fileHistory(db, repo, 'src/thing.ts', { limit: 2, offset: 4 });
    expect(tail.total).toBe(5);
    expect(tail.items).toHaveLength(1);
    expect(tail.omitted).toBe(4);

    const beyond = fileHistory(db, repo, 'src/thing.ts', { limit: 2, offset: 10 });
    expect(beyond.total).toBe(5);
    expect(beyond.items).toEqual([]);
    expect(beyond.omitted).toBe(5);

    // Fractional limits promote to 1 on the page path too.
    const fractional = fileHistory(db, repo, 'src/thing.ts', { limit: 0.5 });
    expect(fractional.total).toBe(5);
    expect(fractional.items).toHaveLength(1);
    expect(fractional.omitted).toBe(4);
  });

  it('keeps authors and first/last dates global when the commit page is truncated', async () => {
    const repo = makeRepo();
    commitAt(repo, 'src/span.ts', 'export function span() { return 1; }\n', 'feat: add span', D1);
    commitAt(repo, 'src/span.ts', 'export function span() { return 2; }\n', 'feat: expand span', D2);
    commitAt(repo, 'src/span.ts', 'export function span() { return 3; }\n', 'feat: widen span', D3, 'Second Author');
    commitAt(repo, 'src/span.ts', 'export function span() { return 4; }\n', 'feat: finish span', D4, 'Third Author');
    const db = await buildIndexed(repo);

    const exact = symbolHistory(db, repo, 'span', { limit: 1 });
    expect(exact!.commits).toHaveLength(1);
    expect(exact!.commits[0]!.message).toBe('feat: finish span');
    // The aggregates describe the full history, not the one-commit page.
    expect(Date.parse(exact!.firstSeen!)).toBe(Date.parse(D1));
    expect(Date.parse(exact!.lastChanged!)).toBe(Date.parse(D4));
    expect(exact!.authors.map((a) => a.name)).toEqual([AUTHOR, 'Second Author', 'Third Author']);
    expect(exact!.authors[0]).toEqual({ name: AUTHOR, commits: 2 });

    // The same must hold on the file-level path (dirty tree forces it).
    writeFileSync(join(repo, 'src/span.ts'), 'export function span() { return 99; }\n');
    await buildGraph(db, repo);
    const fileLevel = symbolHistory(db, repo, 'span', { limit: 1 });
    expect(fileLevel!.commits).toHaveLength(1);
    expect(fileLevel!.commits[0]!.confidence).toBe('file-level');
    expect(Date.parse(fileLevel!.firstSeen!)).toBe(Date.parse(D1));
    expect(Date.parse(fileLevel!.lastChanged!)).toBe(Date.parse(D4));
    expect(fileLevel!.authors.map((a) => a.name)).toEqual([
      AUTHOR,
      'Second Author',
      'Third Author',
    ]);
  });

  it('surfaces an entity linked directly via entity_symbols with no shared commit', async () => {
    const repo = makeRepo();
    commitAt(repo, 'src/helper.ts', 'export function helper(a: number) { return a; }\n', 'feat: add helper', D1);
    const db = await buildIndexed(repo);

    const symbolRow = db.prepare('SELECT id FROM symbols WHERE name = ?').get('helper') as {
      id: number;
    };
    db.prepare(
      'INSERT INTO entities (id, type, name, content, commit_sha) VALUES (?, ?, ?, ?, NULL)'
    ).run('direct-decision', 'decision', 'use-helper-directly', 'linked directly to the symbol');
    db.prepare('INSERT INTO entity_symbols (entity_id, symbol_id) VALUES (?, ?)').run(
      'direct-decision',
      symbolRow.id
    );

    const history = symbolHistory(db, repo, 'helper');
    expect(history!.related.decisions).toContainEqual({
      id: 'direct-decision',
      type: 'decision',
      name: 'use-helper-directly',
    });
  });

  it('classifies decision and pattern entities attached to the symbol history', async () => {
    const repo = makeRepo();
    commitAt(repo, 'src/helper.ts', 'export function helper(a: number) { return a; }\n', 'feat: add helper', D1);
    commitAt(
      repo,
      'src/helper.ts',
      'export function helper(a: number) { return a * 2; }\n',
      'decision: choose helper strategy',
      D2
    );
    const db = await buildIndexed(repo);

    const history = symbolHistory(db, repo, 'helper');
    expect(history!.related.decisions.some((e) => e.type === 'decision')).toBe(true);
    expect(history!.related.patterns.some((e) => e.type === 'pattern')).toBe(true);
  });

  it('returns null for an ambiguous or unknown target', async () => {
    const repo = makeRepo();
    commitAt(repo, 'src/a.ts', 'export function dup() { return 1; }\n', 'feat: add a', D1);
    commitAt(repo, 'src/b.ts', 'export function dup() { return 2; }\n', 'feat: add b', D2);
    const db = await buildIndexed(repo);

    expect(symbolHistory(db, repo, 'dup')).toBeNull();
    expect(symbolHistory(db, repo, 'missing')).toBeNull();
  });

  it('finds exact history when the indexed root is a monorepo subdirectory', async () => {
    const repo = makeRepo();
    mkdirSync(join(repo, 'packages/foo/src'), { recursive: true });
    commitAt(repo, 'packages/foo/src/foo.ts', COMPUTE_V1, 'feat: add compute', D1);
    commitAt(repo, 'packages/foo/src/foo.ts', COMPUTE_V2, 'fix: tweak compute', D2);
    commitAt(repo, 'packages/foo/README.md', '# foo\n', 'docs: add foo readme', D3);

    // The store is built from the subdirectory, not the git top level: `files`
    // paths and `repo_root` are subdirectory-relative while git's `HEAD:path`
    // syntax is top-level-relative.
    const sub = join(repo, 'packages/foo');
    const db = await buildIndexed(sub);

    const history = symbolHistory(db, sub, 'src/foo.ts:compute');
    expect(history).not.toBeNull();
    expect(history!.symbol.name).toBe('compute');
    expect(history!.commits.map((c) => c.message)).toEqual([
      'fix: tweak compute',
      'feat: add compute',
    ]);
    expect(history!.commits.every((c) => c.confidence === 'exact')).toBe(true);
  });

  it('returns subdirectory file-level history when the span no longer matches HEAD', async () => {
    const repo = makeRepo();
    mkdirSync(join(repo, 'packages/foo/src'), { recursive: true });
    commitAt(repo, 'packages/foo/src/foo.ts', COMPUTE_V1, 'feat: add compute', D1);
    commitAt(repo, 'packages/foo/src/foo.ts', COMPUTE_V2, 'fix: tweak compute', D2);
    commitAt(repo, 'packages/foo/README.md', '# foo\n', 'docs: add foo readme', D3);

    const sub = join(repo, 'packages/foo');
    const db = await buildIndexed(sub);

    // Dirty the working tree so the indexed hash no longer matches HEAD and history
    // degrades to the file-level fallback. `git diff --name-only` reports changed
    // paths relative to the git TOP LEVEL (`packages/foo/src/foo.ts`), so the
    // indexer must rebase them onto the indexed root (`src/foo.ts`) or the
    // commit_files join matches nothing and this fallback returns no commits.
    writeFileSync(join(sub, 'src/foo.ts'), COMPUTE_V2.replace('return 2', 'return 3'));
    await buildGraph(db, sub);

    const history = symbolHistory(db, sub, 'src/foo.ts:compute');
    expect(history).not.toBeNull();
    expect(history!.commits.length).toBeGreaterThan(0);
    expect(history!.commits.every((c) => c.confidence === 'file-level')).toBe(true);
    expect(history!.commits.map((c) => c.message)).toEqual([
      'fix: tweak compute',
      'feat: add compute',
    ]);

    const file = fileHistory(db, sub, 'src/foo.ts');
    expect(file.total).toBe(2);
    expect(file.items.map((c) => c.message)).toEqual(['fix: tweak compute', 'feat: add compute']);
  });

  it('still matches exact history on a CRLF (autocrlf) checkout', async () => {
    const repo = makeRepo();
    git(repo, ['config', 'core.autocrlf', 'true']);
    // The working tree (and therefore the indexed file/hash) carries CRLF while
    // the committed blob is LF-normalized, so a raw blob-hash comparison fails
    // even though the checkout is clean.
    commitAt(repo, 'src/crlf.ts', COMPUTE_V1.replace(/\n/g, '\r\n'), 'feat: add compute', D1);
    commitAt(repo, 'src/crlf.ts', COMPUTE_V2.replace(/\n/g, '\r\n'), 'fix: tweak compute', D2);
    const db = await buildIndexed(repo);

    const history = symbolHistory(db, repo, 'src/crlf.ts:compute');
    expect(history).not.toBeNull();
    expect(history!.commits).toHaveLength(2);
    expect(history!.commits.every((c) => c.confidence === 'exact')).toBe(true);
    expect(history!.commits[0]!.message).toBe('fix: tweak compute');
    expect(history!.commits[1]!.message).toBe('feat: add compute');
  });

  it('records the indexed root and finds exact history from another cwd', async () => {
    const repo = makeRepo();
    commitAt(repo, 'src/math.ts', ADD_V1, 'feat: add add function', D1);
    const db = await buildIndexed(repo);
    expect(getRepoRoot(db)).toBe(repo);

    const original = process.cwd();
    const elsewhere = mkdtempSync(join(tmpdir(), 'deepindex-elsewhere-'));
    process.chdir(elsewhere);
    try {
      const result = runHistory(db, { target: 'src/math.ts:add', json: true });
      expect(result.exitCode).toBe(0);
      const parsed = JSON.parse(result.output) as {
        commits: { confidence: string }[];
      };
      expect(parsed.commits.length).toBeGreaterThan(0);
      expect(parsed.commits.every((c) => c.confidence === 'exact')).toBe(true);
    } finally {
      process.chdir(original);
      rmSync(elsewhere, { recursive: true, force: true });
    }
  });
});
