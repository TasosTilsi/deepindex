// `retrieve` verb: top-K files for a query. Extracted from src/cli.ts so the
// formatting and argument validation are testable in-process. Read-only.

import type Database from 'better-sqlite3';
import { getRepoRoot } from '../graph/db.js';
import { syncSafe } from '../git/indexer.js';
import { DEFAULT_TOP_K, retrieve } from '../retrieve.js';
import { commandError, commandOk, parseIntegerOption, type CommandResult } from './result.js';

export interface RetrieveCommandOptions {
  query: string;
  /** Raw `--top-k` value (Commander passes a string). */
  topK?: number | string;
  json?: boolean;
  /** Repository root for git-sync and file-summary reads. Defaults to cwd. */
  repoPath?: string;
}

export function runRetrieve(
  db: Database.Database,
  opts: RetrieveCommandOptions
): CommandResult {
  const parsedTopK = parseIntegerOption(opts.topK, 1);
  if (parsedTopK === null) {
    return commandError(`deepindex retrieve: invalid --top-k: ${String(opts.topK)}`);
  }
  const topK = parsedTopK ?? DEFAULT_TOP_K;
  const repoPath = opts.repoPath ?? getRepoRoot(db) ?? process.cwd();

  try {
    // Incremental git-sync before querying so entities are current.
    syncSafe(db, repoPath);
    const hits = retrieve(db, opts.query, { topK, repoPath });
    if (opts.json) {
      return commandOk(JSON.stringify(hits, null, 2));
    }
    return commandOk(
      hits
        .map((hit) => {
          const preview =
            hit.summary.length > 100 ? hit.summary.slice(0, 97) + '...' : hit.summary;
          return `${hit.path}  score=${hit.score.toFixed(3)}  ${preview}`;
        })
        .join('\n')
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return commandError(`deepindex retrieve: ${message}`, 1);
  }
}
