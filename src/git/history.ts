// Symbol/file history over the git knowledge graph.
//
// Task 4.1 exposed `fetchSymbolLog` (a `git log -L` wrapper). Task 4.2 builds
// the public `symbolHistory`/`fileHistory` surface on top of it: exact per-span
// history when the indexed file still matches HEAD, file-level history from the
// indexed `commits`/`commit_files` tables otherwise, plus entity and requirement
// links. Everything here is read-only.

import type Database from 'better-sqlite3';
import { execFileSync } from 'node:child_process';
import { sha256 } from '../fingerprint.js';
import { readTextWithin } from '../fs-safe.js';
import { normalizeOffset, normalizePositiveLimit } from '../graph/paging.js';
import { resolveSymbolTarget } from '../graph/query.js';
import type {
  EntitySummary,
  Page,
  SymbolCommit,
  SymbolDef,
  SymbolHistory,
} from '../types.js';
import {
  fetchSymbolLog,
  git,
  gitTopLevel,
  SYMBOL_LOG_DEFAULT_LIMIT,
  toTopLevelPath,
} from './walker.js';

export type { RawSymbolCommit } from './walker.js';
export { fetchSymbolLog, SYMBOL_LOG_DEFAULT_LIMIT } from './walker.js';

/** Default page size for history calls. */
const DEFAULT_LIMIT = 50;
/** Hard cap on commits returned from any history call. */
const MAX_LIMIT = 200;
/** Cap per related-entity bucket (decisions/bugs/patterns). */
const RELATED_LIMIT = 20;
/**
 * Generous cap for the exact-history fetch that backs the aggregate fields
 * (`authors`, `firstSeen`, `lastChanged`). The returned `commits` page is then
 * sliced to the caller's limit. A span with more than this many commits is
 * reported best-effort: the aggregates describe this window, not all of time.
 */
const AGGREGATE_FETCH_LIMIT = 10_000;

/**
 * SHA-256 of the blob at `HEAD:<repoPath>`, or null when git cannot produce it
 * (non-git directory, missing path, unborn HEAD, shallow failure).
 *
 * `repoPath` is top-level-relative (git's `HEAD:` syntax ignores the cwd), so
 * the caller must run this from the top level after rebasing the indexed path.
 */
function headBlobHash(topLevel: string, repoPath: string): string | null {
  try {
    const blob = execFileSync(
      'git',
      ['-c', 'core.quotePath=false', 'show', `HEAD:${repoPath}`],
      // A path absent from HEAD is the expected case here; without piping, git's
      // `fatal: path ... does not exist in 'HEAD'` leaks into the caller's stderr.
      { cwd: topLevel, maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] }
    );
    return sha256(blob);
  } catch {
    return null;
  }
}

/**
 * Whether the working-tree file is identical to `HEAD` after git's clean
 * filters. This is what makes an autocrlf checkout (CRLF on disk, LF in the
 * blob) count as unchanged; `git diff --quiet` exits 1 when it differs and
 * non-zero for any git failure, so both fall through to `false`.
 */
function isCleanAtHead(topLevel: string, repoPath: string): boolean {
  try {
    execFileSync('git', ['-c', 'core.quotePath=false', 'diff', '--quiet', 'HEAD', '--', repoPath], {
      cwd: topLevel,
      stdio: 'ignore',
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * Whether the symbol line spans indexed from `files.hash` still describe the
 * bytes on disk AND the bytes at `HEAD:<path>`.
 *
 * `path` is `repoRoot`-relative but git's `HEAD:` syntax is top-level-relative,
 * so the indexed path is rebased onto the resolved top level first. The working
 * tree is checked before the digest, so any uncommitted edit to the file degrades
 * to file-level history even when the HEAD blob still matches the index. After
 * that, a digest match with HEAD is the common case; when it fails only because of
 * a clean filter (e.g. autocrlf turns LF in the blob into CRLF on disk), the stored
 * hash still matching the on-disk bytes is accepted.
 *
 * `topLevel` is resolved once by the caller and threaded through, so a history
 * request does not pay for two `rev-parse --show-toplevel` invocations.
 */
function matchesHead(
  topLevel: string | null,
  repoRoot: string,
  path: string,
  storedHash: string
): boolean {
  if (!topLevel) return false;
  const repoPath = toTopLevelPath(topLevel, repoRoot, path);
  if (repoPath === null) return false;
  // The working tree is checked FIRST. Comparing only the HEAD blob left a dirty edit
  // invisible: the blob still matched the stored hash, so an edited span was reported as
  // `exact` — the opposite of the "a dirty edit degrades to file-level" contract in
  // docs/USAGE.md (PR #26 review, finding F2).
  if (!isCleanAtHead(topLevel, repoPath)) return false;
  if (headBlobHash(topLevel, repoPath) === storedHash) return true;
  try {
    return sha256(readTextWithin(repoRoot, path)) === storedHash;
  } catch {
    return false;
  }
}

/**
 * Whether the repository is shallow (a `--depth` clone). `-L` history over a
 * shallow history is incomplete, so it must degrade to the indexed file-level
 * history. Older git versions lack the flag; a failed call counts as
 * non-shallow, matching "fall back only when we know".
 */
function isShallowRepository(repoRoot: string): boolean {
  return git(repoRoot, ['rev-parse', '--is-shallow-repository']) === 'true';
}

interface FileCommitRow {
  sha: string;
  message: string;
  author: string;
  author_date: string;
}

/** Commits touching `path`, newest first, with a deterministic sha tie-break. */
function readFileCommits(
  db: Database.Database,
  path: string,
  limit: number,
  offset: number
): FileCommitRow[] {
  return db
    .prepare(
      `SELECT c.sha, c.message, c.author, c.author_date
         FROM commits c
         JOIN commit_files cf ON cf.commit_sha = c.sha
         JOIN files f ON f.id = cf.file_id
        WHERE f.path = ?
        ORDER BY c.author_date DESC, c.sha ASC
        LIMIT ? OFFSET ?`
    )
    .all(path, limit, offset) as FileCommitRow[];
}

/** Total commits touching `path` (the truthful page count). */
function countFileCommits(db: Database.Database, path: string): number {
  const row = db
    .prepare(
      `SELECT COUNT(DISTINCT c.sha) AS c
         FROM commits c
         JOIN commit_files cf ON cf.commit_sha = c.sha
         JOIN files f ON f.id = cf.file_id
        WHERE f.path = ?`
    )
    .get(path) as { c: number } | undefined;
  return row?.c ?? 0;
}

/**
 * File-level aggregates over the FULL commit history of `path`, never the
 * returned page. `commits` may be capped for the caller, but `authors` and the
 * first/last dates must describe all commits touching the file.
 */
function readFileAggregates(
  db: Database.Database,
  path: string
): {
  authors: { name: string; commits: number }[];
  firstSeen: string | null;
  lastChanged: string | null;
} {
  const bounds = db
    .prepare(
      `SELECT MIN(c.author_date) AS first, MAX(c.author_date) AS last
         FROM commits c
         JOIN commit_files cf ON cf.commit_sha = c.sha
         JOIN files f ON f.id = cf.file_id
        WHERE f.path = ?`
    )
    .get(path) as { first: string | null; last: string | null } | undefined;
  const authors = db
    .prepare(
      `SELECT c.author AS name, COUNT(*) AS commits
         FROM commits c
         JOIN commit_files cf ON cf.commit_sha = c.sha
         JOIN files f ON f.id = cf.file_id
        WHERE f.path = ?
        GROUP BY c.author
        ORDER BY commits DESC, c.author ASC`
    )
    .all(path) as { name: string; commits: number }[];
  return {
    authors,
    firstSeen: bounds?.first ?? null,
    lastChanged: bounds?.last ?? null,
  };
}

/** Entities attached to the given commits, grouped by commit sha. */
function entitiesByCommit(
  db: Database.Database,
  shas: string[]
): Map<string, EntitySummary[]> {
  const grouped = new Map<string, EntitySummary[]>();
  if (shas.length === 0) return grouped;
  const placeholders = shas.map(() => '?').join(', ');
  const rows = db
    .prepare(
      `SELECT id, type, name, commit_sha
         FROM entities
        WHERE commit_sha IN (${placeholders})
        ORDER BY created_at DESC, id ASC`
    )
    .all(...shas) as Array<EntitySummary & { commit_sha: string }>;
  for (const row of rows) {
    const entity: EntitySummary = { id: row.id, type: row.type, name: row.name };
    const bucket = grouped.get(row.commit_sha);
    if (bucket) bucket.push(entity);
    else grouped.set(row.commit_sha, [entity]);
  }
  return grouped;
}

/** Map indexed file commits to `SymbolCommit` rows with file-level confidence. */
function readFileHistoryItems(
  db: Database.Database,
  path: string,
  limit: number,
  offset: number
): SymbolCommit[] {
  const rows = readFileCommits(db, path, limit, offset);
  const entities = entitiesByCommit(db, rows.map((r) => r.sha));
  return rows.map((row) => ({
    sha: row.sha,
    message: row.message,
    author: row.author,
    date: row.author_date,
    change: 'modified',
    entities: entities.get(row.sha) ?? [],
    confidence: 'file-level',
  }));
}

/** Count commits per author, most prolific first, then by name. */
function aggregateAuthors(
  commits: Array<{ author: string }>
): { name: string; commits: number }[] {
  const counts = new Map<string, number>();
  for (const commit of commits) {
    counts.set(commit.author, (counts.get(commit.author) ?? 0) + 1);
  }
  return [...counts.entries()]
    .map(([name, count]) => ({ name, commits: count }))
    .sort(
      (a, b) =>
        b.commits - a.commits || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)
    );
}

/** Oldest/newest commit dates in a set, ignoring unparsable dates. */
function seenRange(commits: Array<{ date: string }>): {
  firstSeen: string | null;
  lastChanged: string | null;
} {
  let firstSeen: string | null = null;
  let lastChanged: string | null = null;
  let oldest = Number.POSITIVE_INFINITY;
  let newest = Number.NEGATIVE_INFINITY;
  for (const commit of commits) {
    const when = Date.parse(commit.date);
    if (Number.isNaN(when)) continue;
    if (when < oldest) {
      oldest = when;
      firstSeen = commit.date;
    }
    if (when > newest) {
      newest = when;
      lastChanged = commit.date;
    }
  }
  return { firstSeen, lastChanged };
}

/**
 * Decisions/bugs/patterns related to a symbol: entities attached to one of the
 * returned commits, or linked directly to the symbol via `entity_symbols`.
 * Deduplicated by id (the primary key already guarantees this) and ordered
 * deterministically.
 */
function relatedEntities(
  db: Database.Database,
  symbol: SymbolDef,
  commitShas: string[]
): SymbolHistory['related'] {
  const commitClause =
    commitShas.length > 0
      ? `e.commit_sha IN (${commitShas.map(() => '?').join(', ')}) OR `
      : '';
  const stmt = db.prepare(
    `SELECT e.id, e.type, e.name
       FROM entities e
      WHERE e.type = ?
        AND (${commitClause}EXISTS (
              SELECT 1 FROM entity_symbols es
               WHERE es.entity_id = e.id AND es.symbol_id = ?
            ))
      ORDER BY e.created_at DESC, e.id ASC
      LIMIT ?`
  );
  const pick = (type: string): EntitySummary[] =>
    stmt.all(type, ...commitShas, symbol.id, RELATED_LIMIT) as EntitySummary[];

  const requirements = (
    db
      .prepare('SELECT req_id FROM requirement_code_links WHERE symbol_id = ? ORDER BY req_id ASC')
      .all(symbol.id) as { req_id: string }[]
  ).map((row) => row.req_id);

  return {
    decisions: pick('decision'),
    bugs: pick('bug_fix'),
    patterns: pick('pattern'),
    requirements,
  };
}

/**
 * Timeline for one symbol, or null when the target is ambiguous or unknown.
 *
 * Exact history is used only when the indexed file hash equals the SHA-256 of
 * `HEAD:<path>` and the repository is not shallow; otherwise (dirty tree, index
 * behind HEAD, moved symbol, shallow clone, non-git directory) the result
 * degrades to file-level history from the indexed commit graph and every commit
 * is labelled `confidence: 'file-level'`. Never throws.
 *
 * `commits` is capped at the requested limit, but `authors`/`firstSeen`/
 * `lastChanged` always describe the full known history: exact history is read
 * with a generous cap (`AGGREGATE_FETCH_LIMIT`, or a caller's smaller
 * `aggregateLimit`), and file-level aggregates come from uncapped SQL. A span
 * longer than that generous cap is best-effort for those three fields. Each
 * `related` bucket (decisions/bugs/patterns) is capped at 20 entities.
 */
export function symbolHistory(
  db: Database.Database,
  repoRoot: string,
  target: string | number,
  opts: { limit?: number; aggregateLimit?: number } = {}
): SymbolHistory | null {
  const resolution = resolveSymbolTarget(db, target);
  if (resolution.kind !== 'symbol') return null;

  const symbol = resolution.symbol;
  const limit = normalizePositiveLimit(opts.limit, DEFAULT_LIMIT, MAX_LIMIT);
  // The dashboard asks for a narrower aggregate window than library callers
  // (default 10,000 commits for authors/firstSeen/lastChanged).
  const aggregateLimit = normalizePositiveLimit(
    opts.aggregateLimit,
    AGGREGATE_FETCH_LIMIT,
    AGGREGATE_FETCH_LIMIT
  );

  // Resolve the work-tree top level once: both the HEAD comparison and the
  // `git log -L` fetch need it, and they would otherwise each run `rev-parse`.
  const topLevel = gitTopLevel(repoRoot);
  const fileRow = db.prepare('SELECT hash FROM files WHERE path = ?').get(symbol.path) as
    | { hash: string }
    | undefined;
  const atHead =
    fileRow !== undefined && matchesHead(topLevel, repoRoot, symbol.path, fileRow.hash);
  // Short-circuit: only ask git about shallowness when the file check passed.
  const exactEligible = atHead && !isShallowRepository(repoRoot);

  // Fetch the full (generous-cap) span so the aggregate fields are not
  // page-local; the returned commits page is sliced below.
  const raw = exactEligible
    ? // Symbol row lines are 0-based; the git `-L` API is 1-based inclusive.
      fetchSymbolLog(
        repoRoot,
        symbol.path,
        symbol.startLine + 1,
        symbol.endLine + 1,
        aggregateLimit,
        topLevel
      )
    : [];

  let commits: SymbolCommit[];
  let authors: { name: string; commits: number }[];
  let firstSeen: string | null;
  let lastChanged: string | null;

  if (raw.length > 0) {
    const page = raw.slice(0, limit);
    const entities = entitiesByCommit(db, page.map((r) => r.sha));
    commits = page.map((record) => ({
      sha: record.sha,
      message: record.message,
      author: record.author,
      date: record.date,
      change: record.change,
      entities: entities.get(record.sha) ?? [],
      confidence: 'exact',
    }));
    ({ firstSeen, lastChanged } = seenRange(raw));
    authors = aggregateAuthors(raw);
  } else {
    commits = readFileHistoryItems(db, symbol.path, limit, 0);
    ({ firstSeen, lastChanged, authors } = readFileAggregates(db, symbol.path));
  }

  return {
    symbol,
    commits,
    authors,
    firstSeen,
    lastChanged,
    related: relatedEntities(db, symbol, commits.map((c) => c.sha)),
  };
}

/**
 * File-level commit history, newest first, as a truthful page.
 *
 * `repoRoot` is accepted for symmetry with `symbolHistory`; this path reads the
 * indexed git knowledge graph only, so the same result is returned for a
 * non-git directory (an empty page when nothing was indexed).
 */
export function fileHistory(
  db: Database.Database,
  repoRoot: string,
  path: string,
  opts: { limit?: number; offset?: number } = {}
): Page<SymbolCommit> {
  void repoRoot;
  const limit = normalizePositiveLimit(opts.limit, DEFAULT_LIMIT, MAX_LIMIT);
  const offset = normalizeOffset(opts.offset);
  const total = countFileCommits(db, path);
  const items = readFileHistoryItems(db, path, limit, offset);
  return {
    total,
    items,
    // Matches every other page producer: all rows not on this page, including
    // rows skipped by the offset.
    omitted: Math.max(0, total - items.length),
  };
}
