import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  walkCommits,
  walkCommitHeaders,
  fetchCommitDetail,
  fetchDiff,
  fetchFilesChanged,
  batchCommits,
  fromTopLevelPaths,
  topLevelPrefix,
  git,
} from '../src/git/walker.js';
import { createGitFixture } from './helpers/git-fixture.js';

describe('git walker', () => {
  let FIXTURE: string;

  beforeAll(() => {
    FIXTURE = createGitFixture();
  });

  afterAll(() => {
    rmSync(FIXTURE, { recursive: true, force: true });
  });
  it('walks commits oldest-first', () => {
    const commits = walkCommits(FIXTURE);
    expect(commits.length).toBeGreaterThanOrEqual(4);
    // Oldest-first: first commit is the scaffold.
    expect(commits[0].message).toContain('initial project scaffold');
    // Last commit is the most recent.
    expect(commits[commits.length - 1].message).toContain('div');
  });

  // The merge-commit behaviour lives in tests/git-walker-merge.test.ts. The version that
  // used to sit here asserted over a fixture that contains no merges at all, so it could
  // never fail (issue #3); the replacement builds one and checks both directions.

  it('fetches a diff and file list for the root commit, which has no parent', () => {
    const root = walkCommits(FIXTURE)[0];
    expect(root.parentSha).toBeNull();
    expect(fetchDiff(FIXTURE, root.sha, root.parentSha).length).toBeGreaterThan(0);
    expect(fetchFilesChanged(FIXTURE, root.sha, root.parentSha)).toContain('src/version.ts');
  });

  it('populates commit metadata', () => {
    const commits = walkCommits(FIXTURE);
    const c = commits[0];
    expect(c.sha).toMatch(/^[0-9a-f]{40}$/);
    expect(c.shortSha).toHaveLength(7);
    expect(c.author).toBeTruthy();
    expect(c.authorDate).toBeTruthy();
    expect(c.message).toBeTruthy();
  });

  it('fetchDiff returns a diff for a non-initial commit', () => {
    const commits = walkCommits(FIXTURE);
    const nonInitial = commits.find((c) => c.parentSha);
    expect(nonInitial).toBeDefined();
    const diff = fetchDiff(FIXTURE, nonInitial!.sha, nonInitial!.parentSha);
    expect(diff.length).toBeGreaterThan(0);
  });

  it('fetchDiff caps at 4000 chars', () => {
    const commits = walkCommits(FIXTURE);
    const nonInitial = commits.find((c) => c.parentSha);
    const diff = fetchDiff(FIXTURE, nonInitial!.sha, nonInitial!.parentSha);
    expect(diff.length).toBeLessThanOrEqual(4000);
  });

  it('fetchFilesChanged returns changed paths', () => {
    const commits = walkCommits(FIXTURE);
    const c = commits.find((x) => x.message.includes('div'));
    expect(c).toBeDefined();
    expect(c!.filesChanged).toContain('src/div.ts');
  });

  it('batchCommits splits into batches of 10', () => {
    const commits = walkCommits(FIXTURE);
    const batches = batchCommits(commits, 10);
    expect(batches.length).toBe(1);
    expect(batches[0].length).toBe(commits.length);
    expect(batchCommits([], 10)).toEqual([]);
  });

  it('header-only listing runs one git log and never diff/show', () => {
    const calls: string[][] = [];
    const headers = walkCommitHeaders(FIXTURE, (root, args) => {
      calls.push(args);
      return git(root, args);
    });
    expect(headers.length).toBeGreaterThanOrEqual(4);
    expect(headers[0]!.message).toContain('initial project scaffold');
    expect(headers[0]!.parentSha).toBeNull();
    expect(calls).toHaveLength(1);
    expect(calls[0]![0]).toBe('log');
  });

  it('fetchCommitDetail adds diff and files to one header', () => {
    const header = walkCommitHeaders(FIXTURE).find((c) => c.message.includes('div'))!;
    const detail = fetchCommitDetail(FIXTURE, header);
    expect(detail.sha).toBe(header.sha);
    expect(detail.diff.length).toBeGreaterThan(0);
    expect(detail.filesChanged).toContain('src/div.ts');
  });
});

describe('top-level path rebasing', () => {
  let root: string;

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'deepindex-rebase-'));
    mkdirSync(join(root, 'packages/foo/src'), { recursive: true });
    mkdirSync(join(root, 'packages/foo2/src'), { recursive: true });
  });

  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('rebases a batch once and drops paths outside the indexed root', () => {
    const repoRoot = join(root, 'packages/foo');
    expect(topLevelPrefix(root, repoRoot)).toBe('packages/foo/');
    expect(
      fromTopLevelPaths(root, repoRoot, [
        'packages/foo/src/a.ts',
        // The `packages/foo2` prefix trap: a plain startsWith would rebase this wrongly.
        'packages/foo2/src/b.ts',
        // Not under the prefix, so it belongs to another indexed root (or none).
        'src/root.ts',
        'packages/foo/src/a.ts',
      ])
    ).toEqual(['src/a.ts', 'src/a.ts']);
  });

  it('is an identity rebase when the indexed root IS the top level', () => {
    expect(topLevelPrefix(root, root)).toBe('');
    expect(fromTopLevelPaths(root, root, ['src/a.ts', 'packages/foo/src/b.ts'])).toEqual([
      'src/a.ts',
      'packages/foo/src/b.ts',
    ]);
  });

  it('drops every path when the indexed root lies outside the work tree', () => {
    const outside = mkdtempSync(join(tmpdir(), 'deepindex-outside-'));
    try {
      expect(topLevelPrefix(root, outside)).toBeNull();
      expect(fromTopLevelPaths(root, outside, ['src/a.ts'])).toEqual([]);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });
});

describe('deriveRelationships', () => {
  it('emits one row per ordered pair sharing a file, labelled from the from side', async () => {
    // The join was inverted for performance (a 2000-commit history took 16.4 s and an 8000-commit
    // one was killed after 60 s); this pins that the output did NOT change with it.
    const { deriveRelationships, entityId } = await import('../src/git/extract.js');
    const entities = [
      { type: 'bug_fix', name: 'retry-policy', content: 'x', commitSha: 'a' },
      { type: 'pattern', name: 'backoff', content: 'y', commitSha: 'b' },
      { type: 'decision', name: 'storage', content: 'z', commitSha: 'c' },
    ];
    const files = new Map([
      [entityId(entities[0]), ['src/a.ts', 'src/shared.ts']],
      [entityId(entities[1]), ['src/shared.ts']],
      [entityId(entities[2]), ['src/other.ts']],
    ]);
    const rels = deriveRelationships(entities as never, files);
    const summary = rels
      .map((r) => `${r.from === entityId(entities[0]) ? 'bug_fix' : r.from === entityId(entities[1]) ? 'pattern' : 'decision'}->${r.to === entityId(entities[0]) ? 'bug_fix' : r.to === entityId(entities[1]) ? 'pattern' : 'decision'}:${r.relationship}`)
      .sort();
    // Both directions for the sharing pair, one row each, and nothing for the pair with no file
    // in common. Two files shared with the same entity are still one relationship.
    expect(summary).toEqual(['bug_fix->pattern:fixes', 'pattern->bug_fix:implements']);
  });
});
