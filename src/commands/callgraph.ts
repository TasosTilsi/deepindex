// `callers` and `callees` verbs: direct call-graph pages for one resolved
// symbol. Read-only; resolution happens here so an ambiguous/unknown target is
// reported instead of silently returning an empty page.

import type Database from 'better-sqlite3';
import { callees, callers } from '../graph/query.js';
import type { CallHit, Page } from '../types.js';
import {
  commandOk,
  isCommandResult,
  parsePageOptions,
  resolveSymbolOrError,
  type CommandResult,
} from './result.js';

export interface CallCommandOptions {
  symbol: string | number;
  /** Raw `--limit` value. Defaults to 20. */
  limit?: number | string;
  /** Raw `--offset` value. Defaults to 0. */
  offset?: number | string;
  json?: boolean;
}

export type CallDirection = 'callers' | 'callees';

/** One line per call edge. Callers keep the call-site `path:line`; callees pair
 *  the call site with the callee definition so the two files cannot be confused. */
function renderPage(page: Page<CallHit>, direction: CallDirection): string {
  return page.items
    .map((hit) =>
      direction === 'callees'
        ? `${hit.callSitePath}:${hit.line} -> ${hit.symbol.path}:${hit.symbol.name}  ${hit.via}  ${hit.confidence}`
        : `${hit.symbol.path}:${hit.line}  ${hit.symbol.name}  ${hit.via}  ${hit.confidence}`
    )
    .join('\n');
}

export function runCall(
  db: Database.Database,
  direction: CallDirection,
  opts: CallCommandOptions
): CommandResult {
  const pageOptions = parsePageOptions(direction, opts);
  if (isCommandResult(pageOptions)) return pageOptions;

  const target = resolveSymbolOrError(db, direction, opts.symbol);
  if (!target.ok) return target.result;

  const page =
    direction === 'callers'
      ? callers(db, target.symbol.id, pageOptions)
      : callees(db, target.symbol.id, pageOptions);
  if (opts.json) return commandOk(JSON.stringify(page, null, 2));
  return commandOk(renderPage(page, direction));
}

/** Back-compat aliases for callers that used the per-direction helpers. */
export function runCallers(
  db: Database.Database,
  opts: CallCommandOptions
): CommandResult {
  return runCall(db, 'callers', opts);
}

export function runCallees(
  db: Database.Database,
  opts: CallCommandOptions
): CommandResult {
  return runCall(db, 'callees', opts);
}
