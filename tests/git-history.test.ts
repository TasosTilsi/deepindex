// Task 4.1: per-symbol git history via `git log -L`.
// Builds real temp repositories because the behaviour under test is git's own
// line-tracking, which a committed fixture cannot carry.

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fetchSymbolLog, type RawSymbolCommit } from '../src/git/history.js';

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
