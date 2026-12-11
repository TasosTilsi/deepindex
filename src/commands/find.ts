// `find` verb: ranked symbol declaration lookup. Read-only.

import type Database from 'better-sqlite3';
import { findSymbols } from '../graph/query.js';
import { commandError, commandOk, parseIntegerOption, type CommandResult } from './result.js';

const DEFAULT_LIMIT = 20;

export interface FindCommandOptions {
  query: string;
  /** Raw `--limit` value. Defaults to 20. */
  limit?: number | string;
  json?: boolean;
}

export function runFind(
  db: Database.Database,
  opts: FindCommandOptions
): CommandResult {
  const parsedLimit = parseIntegerOption(opts.limit, 1);
  if (parsedLimit === null) {
    return commandError(`deepindex find: invalid --limit: ${String(opts.limit)}`);
  }

  const hits = findSymbols(db, opts.query, { limit: parsedLimit ?? DEFAULT_LIMIT });
  if (opts.json) return commandOk(JSON.stringify(hits, null, 2));
  // Symbol spans are stored 0-based; render the 1-based line a human/editor uses.
  return commandOk(
    hits
      .map((hit) => `[${hit.kind}] ${hit.name}  ${hit.path}:${hit.startLine + 1}`)
      .join('\n')
  );
}
