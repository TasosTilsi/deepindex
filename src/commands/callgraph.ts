// `callers` and `callees` verbs: direct call-graph pages for one resolved
// symbol. Read-only; resolution happens here so an ambiguous/unknown target is
// reported instead of silently returning an empty page.

import type Database from 'better-sqlite3';
import { callees, callers, type CallPageOptions } from '../graph/query.js';
import type { CallHit, Page } from '../types.js';
import {
  commandError,
  commandOk,
  parseIntegerOption,
  resolveSymbolOrError,
  type CommandResult,
} from './result.js';

const DEFAULT_LIMIT = 20;

export interface CallCommandOptions {
  symbol: string | number;
  /** Raw `--limit` value. Defaults to 20. */
  limit?: number | string;
  /** Raw `--offset` value. Defaults to 0. */
  offset?: number | string;
  json?: boolean;
}

function parsePageOptions(
  verb: string,
  opts: CallCommandOptions
): CallPageOptions | CommandResult {
  const parsedLimit = parseIntegerOption(opts.limit, 1);
  if (parsedLimit === null) {
    return commandError(`deepindex ${verb}: invalid --limit: ${String(opts.limit)}`);
  }
  const parsedOffset = parseIntegerOption(opts.offset, 0);
  if (parsedOffset === null) {
    return commandError(`deepindex ${verb}: invalid --offset: ${String(opts.offset)}`);
  }
  return { limit: parsedLimit ?? DEFAULT_LIMIT, offset: parsedOffset ?? 0 };
}

function isCommandResult(value: CallPageOptions | CommandResult): value is CommandResult {
  return 'exitCode' in value;
}

/** One line per call edge: call-site path:line, then name, kind and confidence. */
function renderPage(page: Page<CallHit>): string {
  return page.items
    .map(
      (hit) =>
        `${hit.symbol.path}:${hit.line}  ${hit.symbol.name}  ${hit.via}  ${hit.confidence}`
    )
    .join('\n');
}

function runCallVerb(
  db: Database.Database,
  verb: string,
  opts: CallCommandOptions,
  query: (db: Database.Database, target: number, page: CallPageOptions) => Page<CallHit>
): CommandResult {
  const pageOptions = parsePageOptions(verb, opts);
  if (isCommandResult(pageOptions)) return pageOptions;

  const target = resolveSymbolOrError(db, verb, opts.symbol);
  if (!target.ok) return target.result;

  const page = query(db, target.symbol.id, pageOptions);
  if (opts.json) return commandOk(JSON.stringify(page, null, 2));
  return commandOk(renderPage(page));
}

export function runCallers(
  db: Database.Database,
  opts: CallCommandOptions
): CommandResult {
  return runCallVerb(db, 'callers', opts, (database, target, page) =>
    callers(database, target, page)
  );
}

export function runCallees(
  db: Database.Database,
  opts: CallCommandOptions
): CommandResult {
  return runCallVerb(db, 'callees', opts, (database, target, page) =>
    callees(database, target, page)
  );
}
