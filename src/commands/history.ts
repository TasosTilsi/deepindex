// `history` verb: file-level history for `--path`, symbol timeline otherwise.
// Read-only; symbolHistory degrades to the indexed file history when exact
// span history is unavailable.

import type Database from 'better-sqlite3';
import { repoRootFor } from '../graph/db.js';
import { syncSafe } from '../git/indexer.js';
import { fileHistory, symbolHistory } from '../git/history.js';
import type { Page, SymbolCommit, SymbolHistory } from '../types.js';
import {
  commandError,
  commandOk,
  parseOptionOrError,
  resolveSymbolOrError,
  withPageFooter,
  type CommandResult,
} from './result.js';

const DEFAULT_LIMIT = 50;

export interface HistoryCommandOptions {
  /** Symbol target, or file path when `path` is true. */
  target: string;
  /** `--path`: treat target as a file path. */
  path?: boolean;
  /** Repository root for exact span history. Defaults to cwd. */
  repoPath?: string;
  /** Raw `--limit` value. Defaults to 50. */
  limit?: number | string;
  json?: boolean;
}

/** One deterministic line per commit. Symbol timelines also carry the change kind. */
function renderCommits(commits: readonly SymbolCommit[], includeChange: boolean): string {
  return commits
    .map(
      (commit) =>
        `${commit.sha.slice(0, 8)}  ${commit.date}  ${commit.author}  ${
          includeChange ? `${commit.change}  ` : ''
        }${commit.message}`
    )
    .join('\n');
}

function renderSymbolHistory(history: SymbolHistory): string {
  return [
    `symbol: ${history.symbol.path}:${history.symbol.name} (${history.symbol.kind})`,
    renderCommits(history.commits, true),
  ]
    .filter((line) => line !== '')
    .join('\n');
}

export function runHistory(
  db: Database.Database,
  opts: HistoryCommandOptions
): CommandResult {
  const parsedLimit = parseOptionOrError('history', 'limit', opts.limit, 1);
  if (!parsedLimit.ok) return parsedLimit.result;
  const limit = parsedLimit.value ?? DEFAULT_LIMIT;
  const repoRoot = repoRootFor(db, opts.repoPath);
  // Ingest commits/entities first, so a commit made since the last index is visible here.
  syncSafe(db, repoRoot);

  if (opts.path) {
    const page: Page<SymbolCommit> = fileHistory(db, opts.target, { limit });
    if (opts.json) return commandOk(JSON.stringify(page, null, 2));
    return commandOk(withPageFooter(renderCommits(page.items, false), page));
  }

  const target = resolveSymbolOrError(db, 'history', opts.target);
  if (!target.ok) return target.result;

  const history = symbolHistory(db, repoRoot, target.symbol.id, { limit });
  if (history === null) {
    return commandError(`deepindex history: symbol not found: ${opts.target}`);
  }
  if (opts.json) return commandOk(JSON.stringify(history, null, 2));
  return commandOk(renderSymbolHistory(history));
}
