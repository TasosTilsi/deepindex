// 0.4.0 advisory PreToolUse gate. Claude Code runs this before Grep, Glob and
// grep-like Bash calls. It may only ADD context: the output carries
// `hookSpecificOutput.additionalContext` and nothing else, and every path out
// of this module exits 0 with no output. A stale, empty or broken index must
// never be able to block a tool.
//
// The nudge arrives next to the tool result, so it is post-hoc for the call that
// triggered it and pre-emptive only from the next search onward. Nothing here
// claims otherwise.

import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type Database from 'better-sqlite3';
import { initDb } from '../graph/db.js';
import { getHealth, loadConfig } from '../health.js';
import { retrieve } from '../retrieve.js';
import { MAX_SYMBOLS } from '../recall.js';
import { searchEntities } from '../git/search.js';
import { refuseSymlinkedTarget } from '../scaffold.js';
import { safeSessionId, type HookPayload } from './payload.js';

export interface HookResult {
  ok: boolean;
  message: string;
}

export interface PreToolUseOptions {
  /** SQLite store path. Defaults to `.deepindex.db`, resolved against the repo. */
  dbPath?: string;
  /** Gate mode: `off` disables, `warn` and `on` both nudge. Defaults to DEEPINDEX_GATE. */
  gate?: string;
}

const DEFAULT_DB = '.deepindex.db';
const MAX_TOP_FILES = 5;
/** One nudge per session/query; this caps how many keys one session can pin. */
const MAX_SESSION_KEYS = 100;

interface GateState {
  /** session id -> normalized query keys already nudged. */
  [session: string]: string[];
}

/** Commands the gate has an answer for. Anything else must not pay a lookup. */
const SEARCH_COMMAND = /^(?:grep|rg|find|fd)\b/;

/** The gate query: the Grep/Glob pattern, or a search-style Bash command. */
function queryFrom(payload: HookPayload): string {
  const input = payload.toolInput;
  if (!input) return '';
  if (typeof input.pattern === 'string' && input.pattern.trim() !== '') {
    return input.pattern.trim();
  }
  if (typeof input.command !== 'string') return '';
  const command = input.command.trim();
  // The Bash matcher is broad (a hook `if` filter is not guaranteed to be honoured
  // on every harness), so the command text is the real filter: a non-search command
  // returns here, before a database is opened or an index is searched.
  return SEARCH_COMMAND.test(command) ? command : '';
}

/** Case- and whitespace-insensitive form used as the per-session key. */
function normalizeQuery(query: string): string {
  return query.toLowerCase().replace(/\s+/g, ' ').trim();
}

function statePath(repoPath: string): string {
  return join(repoPath, '.deepindex', 'gate-state.json');
}

function readState(path: string): GateState {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const state: GateState = {};
    for (const [session, keys] of Object.entries(parsed as Record<string, unknown>)) {
      if (Array.isArray(keys)) state[session] = keys.filter((key): key is string => typeof key === 'string');
    }
    return state;
  } catch {
    return {};
  }
}

/** Record the nudge. A state file that cannot be written means a repeat is
 *  possible; it must never mean a failed tool call, so failures stay silent. */
function recordNudge(path: string, session: string, key: string): void {
  try {
    const dir = dirname(path);
    if (refuseSymlinkedTarget(dir, dirname(dir)) ?? refuseSymlinkedTarget(path, dirname(dir))) return;
    mkdirSync(dir, { recursive: true });
    const state = readState(path);
    const keys = state[session] ?? [];
    keys.push(key);
    state[session] = keys.slice(-MAX_SESSION_KEYS);
    writeFileSync(path, JSON.stringify(state) + '\n');
  } catch {
    // Deliberately silent: the gate is advisory.
  }
}

function fileIdsFor(db: Database.Database, paths: readonly string[]): number[] {
  if (paths.length === 0) return [];
  const rows = db
    .prepare(`SELECT id FROM files WHERE path IN (${paths.map(() => '?').join(',')})`)
    .all(...paths) as { id: number }[];
  return rows.map((row) => row.id);
}

/**
 * Counts for the nudge: task-ranked files, every declaration in them, and
 * decision entities whose commit touched one of those files.
 */
function nudgeCounts(
  db: Database.Database,
  repoPath: string,
  query: string
): { files: number; symbols: number; decisions: number } {
  const hits = retrieve(db, query, { topK: MAX_TOP_FILES, repoPath });
  // The symbol count is what `recall` would actually return: every declaration
  // in the matched files, deduplicated across overlapping hits.
  const symbolIds = new Set<number>();
  for (const hit of hits) {
    for (const symbol of hit.symbols) {
      if (symbol.id !== undefined) symbolIds.add(symbol.id);
    }
  }
  // Never promise more declarations than the recall answer will return.
  const symbols = Math.min(symbolIds.size, MAX_SYMBOLS);

  let decisions = 0;
  try {
    const entityIds = searchEntities(db, query, 50)
      .filter((hit) => hit.type === 'decision')
      .map((hit) => hit.id);
    if (entityIds.length > 0) {
      const fileIds = fileIdsFor(db, hits.map((hit) => hit.path));
      if (fileIds.length > 0) {
        const rows = db
          .prepare(
            `SELECT DISTINCT e.id AS id
               FROM entities e
               JOIN commit_files cf ON cf.commit_sha = e.commit_sha
              WHERE e.id IN (${entityIds.map(() => '?').join(',')})
                AND cf.file_id IN (${fileIds.map(() => '?').join(',')})`
          )
          .all(...entityIds, ...fileIds) as { id: string }[];
        decisions = rows.length;
      }
    }
  } catch {
    decisions = 0;
  }

  return { files: hits.length, symbols, decisions };
}

function formatNudge(counts: { files: number; symbols: number; decisions: number }, query: string): string {
  const decisionWord = counts.decisions === 1 ? 'decision' : 'decisions';
  const callPaths = counts.symbols > 0 ? ' Call paths available.' : '';
  return `deepindex_recall has ${counts.files} files, ${counts.symbols} symbols, ${counts.decisions} ${decisionWord} for "${query}".${callPaths}`;
}

/**
 * The whole gate. Returns `{ ok: true, message: '' }` whenever it has nothing
 * useful to say — no store, health below the configured floor, a repeated query,
 * a malformed payload, the gate turned off, or any thrown error.
 */
export function preToolUse(
  payload: HookPayload,
  repoPath: string,
  opts: PreToolUseOptions = {}
): HookResult {
  const silent: HookResult = { ok: true, message: '' };
  try {
    const gate = (opts.gate ?? process.env.DEEPINDEX_GATE ?? 'on').toLowerCase();
    if (gate === 'off') return silent;

    const query = queryFrom(payload);
    if (query === '') return silent;
    const absRepo = resolve(repoPath);
    const dbPath = opts.dbPath !== undefined ? resolve(opts.dbPath) : join(absRepo, DEFAULT_DB);
    if (!existsSync(dbPath)) return silent;

    const path = statePath(absRepo);
    const session = safeSessionId(payload.sessionId ?? 'unknown');
    const key = normalizeQuery(query);
    const state = readState(path);
    if (state[session]?.includes(key)) return silent;

    const db = initDb(dbPath);
    try {
      const config = loadConfig(absRepo);
      const report = getHealth(db, { config });
      // A stale or degraded store has no useful counts to report.
      if (report.score < config.repairBelow) return silent;

      const counts = nudgeCounts(db, absRepo, query);
      if (counts.files === 0 && counts.symbols === 0 && counts.decisions === 0) return silent;

      recordNudge(path, session, key);
      return {
        ok: true,
        message: JSON.stringify({
          hookSpecificOutput: {
            hookEventName: 'PreToolUse',
            additionalContext: formatNudge(counts, query),
          },
        }),
      };
    } finally {
      db.close();
    }
  } catch {
    return silent;
  }
}
