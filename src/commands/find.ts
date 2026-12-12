// `find` verb: ranked symbol declaration lookup. Read-only.

import type Database from 'better-sqlite3';
import { DEFAULT_LIMIT } from '../graph/paging.js';
import { findSymbols } from '../graph/query.js';
import {
  commandOk,
  isCommandResult,
  parseOptionOrError,
  type CommandResult,
} from './result.js';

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
  const parsedLimit = parseOptionOrError('find', 'limit', opts.limit, 1);
  if (isCommandResult(parsedLimit)) return parsedLimit;

  const hits = findSymbols(db, opts.query, { limit: parsedLimit ?? DEFAULT_LIMIT });
  if (opts.json) return commandOk(JSON.stringify(hits, null, 2));
  // Symbol spans are stored 0-based; render the 1-based line a human/editor uses.
  return commandOk(
    hits
      .map((hit) => `[${hit.kind}] ${hit.name}  ${hit.path}:${hit.startLine + 1}`)
      .join('\n')
  );
}
