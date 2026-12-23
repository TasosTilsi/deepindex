// Phase 5: Git walker — traverse git history via child_process (no GitPython).
// Ports Recall's git_walker.py: oldest-first, skip merges, diff cap 4000.

import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';

export const DIFF_MAX_CHARS = 4000;

export interface CommitRecord {
  sha: string;
  shortSha: string;
  author: string;
  authorDate: string;
  committerDate: string;
  message: string;
  diff: string;
  filesChanged: string[];
  insertions: number;
  deletions: number;
  parentSha: string | null;
}

/** Commit metadata from the single `git log` listing, before any per-commit fetch. */
export type CommitHeader = Omit<CommitRecord, 'diff' | 'filesChanged' | 'insertions' | 'deletions'> & {
  /** Number of parents; > 1 marks a merge with a non-standard subject. */
  parentCount?: number;
};

/** Runs one git command; injectable so tests can observe or replace invocations. */
export type GitRunner = (repoRoot: string, args: string[]) => string;

/**
 * Config every git invocation here pins, because the repository config is
 * attacker-controlled input. `core.fsmonitor` is the sharp one: `git ls-files`
 * refreshes the index and runs the configured hook, so indexing an untrusted
 * clone executed arbitrary commands (measured: `git config core.fsmonitor
 * ./payload.sh` then `deepindex index .`). `core.quotePath=false` keeps
 * non-ASCII paths unquoted so they match their `files` rows.
 */
export const GIT_HARDENING_ARGS = ['-c', 'core.quotePath=false', '-c', 'core.fsmonitor='];

/** Run a git command against repoRoot, returning trimmed stdout or '' on error. */
export function git(repoRoot: string, args: string[]): string {
  try {
    return execFileSync('git', [...GIT_HARDENING_ARGS, ...args], {
      cwd: repoRoot,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      // A non-repository target is a supported input, and this helper reports failure by
      // returning ''. With inherited stdio, git's own `fatal: not a git repository` leaked
      // into the caller's stderr twice per index (and into hook output), on top of the
      // CLI's deliberate warning.
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  } catch {
    return '';
  }
}

/** Run one git command with stdin, returning stdout or '' on error. */
function gitStdin(repoRoot: string, args: string[], input: string): string {
  try {
    return execFileSync('git', [...GIT_HARDENING_ARGS, ...args], {
      cwd: repoRoot,
      input,
      encoding: 'utf8',
      maxBuffer: 256 * 1024 * 1024,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  } catch {
    return '';
  }
}

/** Run git and return raw (NUL-preserving) stdout, '' on error. */
export function gitRaw(repoRoot: string, args: string[]): string {
  try {
    return execFileSync('git', [...GIT_HARDENING_ARGS, ...args], {
      cwd: repoRoot,
      encoding: 'utf8',
      maxBuffer: 256 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch {
    return '';
  }
}

/** Current HEAD commit, or '' when `repoRoot` is not a git work tree. */
export function headSha(repoRoot: string, run: GitRunner = git): string {
  return run(repoRoot, ['rev-parse', 'HEAD']);
}

/**
 * Absolute git top-level enclosing `repoRoot`, or null when it is not inside a
 * git work tree. `git rev-parse` searches upward from the cwd, so an indexed
 * monorepo subdirectory still resolves to the repository top level.
 */
export function gitTopLevel(repoRoot: string): string | null {
  const out = git(repoRoot, ['rev-parse', '--show-toplevel']);
  return out || null;
}

/** Resolve a path for comparison, tolerating a missing target. */
function canonical(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

/**
 * The prefix a top-level-relative path carries before the indexed root, `''`
 * when `repoRoot` IS the top level, or null when it lies outside the work tree.
 *
 * Computed from canonical paths, so it resolves realpath twice per call. A
 * caller rebasing many paths must compute it once and use the batch helper
 * (`fromTopLevelPaths`) instead of paying that cost per path.
 */
export function topLevelPrefix(topLevel: string, repoRoot: string): string | null {
  const rel = relative(canonical(topLevel), canonical(repoRoot));
  if (rel === '') return '';
  if (isAbsolute(rel) || rel.split(sep)[0] === '..') return null;
  return `${rel.split(sep).join('/')}/`;
}

/**
 * Convert a `repoRoot`-relative path into the top-level-relative form git
 * expects, or null when `repoRoot` lies outside the work tree.
 *
 * `git log -L` resolves its path against the cwd (so indexing a subdirectory
 * would otherwise work by accident), while `HEAD:<path>` is always relative to
 * the top level. Using one top-level-relative path for both calls keeps them
 * consistent; callers run both from the top level.
 */
export function toTopLevelPath(
  topLevel: string,
  repoRoot: string,
  path: string
): string | null {
  const prefix = topLevelPrefix(topLevel, repoRoot);
  if (prefix === null) return null;
  return `${prefix}${path}`;
}

/**
 * Rebase top-level-relative paths onto the indexed root using a prefix from
 * `topLevelPrefix`: `null` drops every path (outside the work tree), `''` keeps
 * them as-is, and a non-empty prefix filters/rebases, dropping paths outside the
 * indexed root (including the `packages/foo2` prefix trap) rather than mis-joining.
 */
export function rebaseTopLevelPaths(
  prefix: string | null,
  paths: readonly string[]
): string[] {
  if (prefix === null) return [];
  if (prefix === '') return [...paths];
  return paths
    .filter((path) => path.startsWith(prefix))
    .map((path) => path.slice(prefix.length));
}

/**
 * Batch form of the rebase: resolves the top-level→repoRoot relation once, then
 * filters/rebases every path. A caller rebasing many commits should compute the
 * prefix once and call {@link rebaseTopLevelPaths} to avoid two realpaths per call.
 */
export function fromTopLevelPaths(
  topLevel: string,
  repoRoot: string,
  paths: readonly string[]
): string[] {
  return rebaseTopLevelPaths(topLevelPrefix(topLevel, repoRoot), paths);
}

/** Parse `git log` porcelain output into raw commit fields. */
function parseLog(raw: string): Array<{
  sha: string;
  author: string;
  authorDate: string;
  committerDate: string;
  message: string;
  parentSha: string | null;
  parentCount: number;
}> {
  if (!raw) return [];
  const out: Array<{
    sha: string;
    author: string;
    authorDate: string;
    committerDate: string;
    message: string;
    parentSha: string | null;
    parentCount: number;
  }> = [];
  // Records separated by \x1e (record separator); fields by \x1f (unit separator).
  // git appends a newline after each record, so trim each record before splitting.
  for (const recRaw of raw.split('\x1e')) {
    const rec = recRaw.trim();
    if (!rec) continue;
    const [sha, author, authorDate, committerDate, parentList, message] = rec.split('\x1f');
    if (!sha) continue;
    // Issue #3: %P lists EVERY parent, space-separated. Taking the raw string made a
    // merge commit hand git "<p1> <p2>" as one argv element (fatal: ambiguous
    // argument), losing that commit's files, entities and backlinks. Diff against the
    // first parent, as the function comment below already promised.
    const parents = (parentList ?? '').split(' ').filter(Boolean);
    out.push({
      sha,
      author: author ?? '',
      authorDate: authorDate ?? '',
      committerDate: committerDate ?? '',
      parentSha: parents[0] ?? null,
      parentCount: parents.length,
      message: (message ?? '').trim(),
    });
  }
  return out;
}

/**
 * Header-only history listing: one `git log` call, oldest-first, merges skipped.
 *
 * Callers that only append new commits (`gitSync`) use this to decide which
 * commits need their diff and file list fetched, instead of paying two
 * subprocesses per commit for the whole history.
 */
export function walkCommitHeaders(repoRoot: string, run: GitRunner = git): CommitHeader[] {
  const raw = run(repoRoot, [
    'log',
    '--reverse',
    '--format=%H%x1f%an%x1f%aI%x1f%cI%x1f%P%x1f%s%x1e',
    'HEAD',
  ]);
  const headers: CommitHeader[] = [];
  for (const c of parseLog(raw)) {
    if (c.message.startsWith('Merge ')) continue;
    headers.push({
      sha: c.sha,
      shortSha: c.sha.slice(0, 7),
      author: c.author,
      authorDate: c.authorDate,
      committerDate: c.committerDate,
      message: c.message,
      parentSha: c.parentSha,
      parentCount: c.parentCount,
    });
  }
  return headers;
}

/** Fetch the diff and changed-file list for one commit. */
export function fetchCommitDetail(
  repoRoot: string,
  header: CommitHeader,
  run: GitRunner = git
): CommitRecord {
  return {
    ...header,
    diff: fetchDiff(repoRoot, header.sha, header.parentSha, run),
    filesChanged: fetchFilesChanged(repoRoot, header.sha, header.parentSha, run),
    insertions: 0,
    deletions: 0,
  };
}

/**
 * Fetch detail for many commits with two `git diff-tree --stdin` calls instead of
 * three subprocesses per commit. On a 3,860-commit repository the per-commit form
 * spent ~5 minutes spawning git; the batched form is seconds. Commits without a
 * parent keep the original per-commit path, and an injected runner (tests) always
 * takes it, so behaviour there is unchanged.
 */
export function fetchCommitDetails(
  repoRoot: string,
  headers: readonly CommitHeader[],
  run: GitRunner = git
): CommitRecord[] {
  if (run !== git || headers.length === 0) {
    return headers.map((header) => fetchCommitDetail(repoRoot, header, run));
  }
  const details = new Map<string, { diff: string; files: string[] }>();
  const batched = headers.filter((header) => header.parentSha !== null);
  if (batched.length > 0) {
    const input = `${batched.map((header) => header.sha).join('\n')}\n`;
    const names = gitStdin(repoRoot, ['diff-tree', '--stdin', '--root', '-r', '-M', '--name-only'], input);
    const patches = gitStdin(repoRoot, ['diff-tree', '--stdin', '--root', '-r', '-M', '-p'], input);

    for (const [sha, files] of parseNameOnly(names)) {
      details.set(sha, { diff: '', files });
    }
    for (const [sha, diff] of parsePatches(patches)) {
      const entry = details.get(sha);
      if (entry) entry.diff = diff.slice(0, DIFF_MAX_CHARS);
    }
  }
  return headers.map((header) => {
    // Diff-tree prints nothing for merges and empty commits; the first-parent form
    // (`git diff parent sha`) is what those need, so fall back to it for them only.
    // A merge prints no first-parent diff; the first-parent form is what it needs.
    if (header.parentSha === null || (header.parentCount ?? 1) > 1) {
      return fetchCommitDetail(repoRoot, header, run);
    }
    const entry = details.get(header.sha);
    if (entry === undefined || entry.files.length === 0) {
      return fetchCommitDetail(repoRoot, header, run);
    }
    return {
      ...header,
      diff: entry.diff,
      filesChanged: entry.files,
      insertions: 0,
      deletions: 0,
    };
  });
}

const COMMIT_ID_LINE = /^[0-9a-f]{40}$/;

/** Parse `diff-tree --name-only` output into sha -> changed paths. */
function parseNameOnly(output: string): Map<string, string[]> {
  const files = new Map<string, string[]>();
  let current: string | null = null;
  for (const line of output.split('\n')) {
    if (COMMIT_ID_LINE.test(line)) {
      current = line;
      files.set(current, []);
      continue;
    }
    if (current === null || line === '') continue;
    files.get(current)!.push(line);
  }
  return files;
}

/** Parse `diff-tree -p` output into sha -> patch text. */
function parsePatches(output: string): Map<string, string> {
  const patches = new Map<string, string>();
  let current: string | null = null;
  let buffer: string[] = [];
  const flush = (): void => {
    if (current !== null) patches.set(current, buffer.join('\n'));
  };
  for (const line of output.split('\n')) {
    if (COMMIT_ID_LINE.test(line)) {
      flush();
      current = line;
      buffer = [];
      continue;
    }
    if (current !== null) buffer.push(line);
  }
  flush();
  return patches;
}

/** Walk all non-merge commits oldest-first, with every commit's full detail. */
export function walkCommits(repoRoot: string, run: GitRunner = git): CommitRecord[] {
  return fetchCommitDetails(repoRoot, walkCommitHeaders(repoRoot, run), run);
}

/** Diff vs first parent, truncated to DIFF_MAX_CHARS; initial commit uses --stat. */
export function fetchDiff(
  repoRoot: string,
  sha: string,
  parentSha: string | null,
  run: GitRunner = git
): string {
  let diff: string;
  if (parentSha) {
    diff = run(repoRoot, ['diff', parentSha, sha, '--']);
  } else {
    diff = run(repoRoot, ['show', '--stat', sha, '--']);
  }
  return diff.slice(0, DIFF_MAX_CHARS);
}

/** Changed file paths for a commit (via --name-only). */
export function fetchFilesChanged(
  repoRoot: string,
  sha: string,
  parentSha: string | null,
  run: GitRunner = git
): string[] {
  const raw = parentSha
    ? run(repoRoot, ['diff', '--name-only', parentSha, sha, '--'])
    : run(repoRoot, ['show', '--name-only', '--format=', sha, '--']);
  return raw ? raw.split('\n').filter(Boolean) : [];
}

/** Batch commits for LLM extraction (default 10). */
export function batchCommits(commits: CommitRecord[], batchSize = 10): CommitRecord[][] {
  if (commits.length === 0) return [];
  const out: CommitRecord[][] = [];
  for (let i = 0; i < commits.length; i += batchSize) {
    out.push(commits.slice(i, i + batchSize));
  }
  return out;
}

/** One raw commit touching a symbol's line span, before DB entity/confidence enrichment. */
export interface RawSymbolCommit {
  sha: string;
  message: string;
  author: string;
  /** Author date, ISO 8601 (git's `%aI`). */
  date: string;
  change: 'introduced' | 'modified' | 'reverted';
}

export const SYMBOL_LOG_DEFAULT_LIMIT = 50;

/**
 * Read the commits that touched a 1-based, inclusive line span in one file.
 *
 * Backed by `git log -L <start>,<end>:<path>` against HEAD, newest first. `-L`
 * follows the tracked content across renames by itself, so `--follow` must not be
 * passed (git rejects the combination); a rename surfaces as `modified`.
 *
 * Parsing: with `-L` git prints a patch after every commit header, so splitting the
 * stream on the `%x1e` record separator glues patch text onto the next header.
 * `--no-patch` keeps the headers and drops the patches (validated on git 2.47.3) and
 * the line scan below also ignores any non-header lines, so either shape parses.
 *
 * `introduced` means the oldest RETURNED commit is the start of the tracked span:
 * when `limit` truncates a longer history, that commit is labelled `modified`
 * instead, because older history exists. Non-finite and non-positive limits fall
 * back to the default; a positive limit caps the result.
 *
 * `path` is relative to `repoRoot`; it is rebased onto the git top level so an
 * index rooted at a monorepo subdirectory still tracks the file.
 *
 * `topLevel` lets a caller that has already run the (repository-wide) top-level
 * lookup pass it in; `undefined` resolves it here, and `null` means "not a git
 * work tree" and returns `[]`.
 *
 * Never throws: missing path, non-git directory, shallow history and rename edge
 * cases all return `[]`.
 */
export function fetchSymbolLog(
  repoRoot: string,
  path: string,
  startLine: number,
  endLine: number,
  limit: number = SYMBOL_LOG_DEFAULT_LIMIT,
  topLevel?: string | null,
): RawSymbolCommit[] {
  if (!Number.isFinite(startLine) || !Number.isFinite(endLine)) return [];
  if (startLine < 1 || endLine < startLine) return [];
  const resolvedTopLevel = topLevel === undefined ? gitTopLevel(repoRoot) : topLevel;
  if (!resolvedTopLevel) return [];
  const repoPath = toTopLevelPath(resolvedTopLevel, repoRoot, path);
  if (repoPath === null) return [];
  const cap =
    Number.isFinite(limit) && limit > 0
      ? Math.max(1, Math.floor(limit))
      : SYMBOL_LOG_DEFAULT_LIMIT;

  // Ask git for one extra commit so a full page tells us whether older history
  // exists: if it does, the oldest commit we return is not the introduction.
  const raw = git(resolvedTopLevel, [
    'log',
    '-n',
    String(cap + 1),
    '--no-patch',
    '--format=%H%x1f%an%x1f%aI%x1f%s',
    '-L',
    `${startLine},${endLine}:${repoPath}`,
    'HEAD',
  ]);
  if (!raw) return [];

  const parsed: Array<Omit<RawSymbolCommit, 'change'>> = [];
  for (const line of raw.split('\n')) {
    // A header line is sha \x1f author \x1f ISO date \x1f subject. Patch lines have
    // no \x1f (or too few fields) and their first field is not a commit id. Both
    // SHA-1 (40 hex) and SHA-256 (64 hex) repositories are accepted.
    const fields = line.split('\x1f');
    if (fields.length < 4) continue;
    const sha = fields[0] ?? '';
    if (!/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(sha)) continue;
    parsed.push({
      sha,
      author: fields[1] ?? '',
      date: fields[2] ?? '',
      message: (fields[3] ?? '').trim(),
    });
  }

  const truncated = parsed.length > cap;
  const capped = parsed.slice(0, cap);
  return capped.map((commit, index) => {
    let change: RawSymbolCommit['change'];
    if (/^revert/i.test(commit.message)) change = 'reverted';
    else if (index === capped.length - 1) change = truncated ? 'modified' : 'introduced';
    else change = 'modified';
    return { ...commit, change };
  });
}
