// Symbol/file history over the git knowledge graph.
//
// Task 4.1 exposed `fetchSymbolLog` (a `git log -L` wrapper). Task 4.2 builds
// the public `symbolHistory`/`fileHistory` surface on top of it: exact per-span
// history when the indexed file still matches HEAD, file-level history from the
// indexed `commits`/`commit_files` tables otherwise, plus entity and requirement
// links. Everything here is read-only.

import type Database from 'better-sqlite3';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { resolveSymbolTarget } from '../graph/query.js';
import type {
  EntitySummary,
  Page,
  SymbolCommit,
  SymbolDef,
  SymbolHistory,
} from '../types.js';
import { fetchSymbolLog, SYMBOL_LOG_DEFAULT_LIMIT } from './walker.js';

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
 * Normalize a caller-supplied limit: missing, non-finite, zero and negative
 * values fall back to the default; positive values are floored and clamped,
 * with sub-1 fractions promoted to 1 so the query never becomes `LIMIT 0`.
 */
function normalizeLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit) || limit <= 0) return DEFAULT_LIMIT;
  return Math.min(Math.max(1, Math.floor(limit)), MAX_LIMIT);
}

/** Normalize an offset: missing, non-finite and negative values become 0. */
function normalizeOffset(offset: number | undefined): number {
  if (offset === undefined || !Number.isFinite(offset) || offset <= 0) return 0;
  return Math.floor(offset);
}

/**
 * SHA-256 of the blob at `HEAD:<path>`, or null when git cannot produce it
 * (non-git directory, missing path, unborn HEAD, shallow failure).
 *
 * The `files.hash` column stores the SHA-256 of the file content read at index
 * time, so an equal digest means the indexed symbols' line spans still describe
 * the HEAD blob and `-L` history is trustworthy.
 */
function headBlobHash(repoRoot: string, path: string): string | null {
  try {
    const blob = execFileSync('git', ['-c', 'core.quotePath=false', 'show', `HEAD:${path}`], {
      cwd: repoRoot,
      maxBuffer: 64 * 1024 * 1024,
    });
    return createHash('sha256').update(blob).digest('hex');
  } catch {
    return null;
  }
}

/**
 * Whether the repository is shallow (a `--depth` clone). `-L` history over a
 * shallow history is incomplete, so it must degrade to the indexed file-level
 * history. Older git versions lack the flag; a failed call counts as
 * non-shallow, matching "fall back only when we know".
 */
function isShallowRepository(repoRoot: string): boolean {
  try {
    const out = execFileSync('git', ['rev-parse', '--is-shallow-repository'], {
      cwd: repoRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return out.trim() === 'true';
  } catch {
    return false;
  }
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
 * with a generous cap (`AGGREGATE_FETCH_LIMIT`), and file-level aggregates come
 * from uncapped SQL. A span longer than that generous cap is best-effort for
 * those three fields. Each `related` bucket (decisions/bugs/patterns) is capped
 * at 20 entities.
 */
export function symbolHistory(
  db: Database.Database,
  repoRoot: string,
  target: string | number,
  opts: { limit?: number } = {}
): SymbolHistory | null {
  const resolution = resolveSymbolTarget(db, target);
  if (resolution.kind !== 'symbol') return null;

  const symbol = resolution.symbol;
  const limit = normalizeLimit(opts.limit);

  const fileRow = db.prepare('SELECT hash FROM files WHERE path = ?').get(symbol.path) as
    | { hash: string }
    | undefined;
  const headHash = fileRow ? headBlobHash(repoRoot, symbol.path) : null;
  const matchesHead = fileRow !== undefined && headHash !== null && headHash === fileRow.hash;
  // Short-circuit: only ask git about shallowness when the hash comparison passed.
  const exactEligible = matchesHead && !isShallowRepository(repoRoot);

  // Fetch the full (generous-cap) span so the aggregate fields are not
  // page-local; the returned commits page is sliced below.
  const raw = exactEligible
    ? // Symbol row lines are 0-based; the git `-L` API is 1-based inclusive.
      fetchSymbolLog(
        repoRoot,
        symbol.path,
        symbol.startLine + 1,
        symbol.endLine + 1,
        AGGREGATE_FETCH_LIMIT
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
  const limit = normalizeLimit(opts.limit);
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
