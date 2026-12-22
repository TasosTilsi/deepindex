// `usages` verb: one resolved symbol plus a truthful page of its occurrences.
// Read-only; ambiguous and unknown targets are reported, never guessed.

import type Database from 'better-sqlite3';
import { symbolContext } from '../graph/query.js';
import { CALL_OCCURRENCE_KINDS } from '../graph/taxonomy.js';
import {
  commandError,
  commandOk,
  formatCandidates,
  parsePageOptions,
  withPageFooter,
  type CommandResult,
} from './result.js';

export interface UsagesCommandOptions {
  symbol: string | number;
  /** Raw `--limit` value. Defaults to 20. */
  limit?: number | string;
  /** Raw `--offset` value. Defaults to 0. */
  offset?: number | string;
  callsOnly?: boolean;
  json?: boolean;
}

export function runUsages(
  db: Database.Database,
  opts: UsagesCommandOptions
): CommandResult {
  const page = parsePageOptions('usages', opts);
  if (!page.ok) return page.result;

  const context = symbolContext(db, opts.symbol, {
    usageLimit: page.value.limit,
    offset: page.value.offset,
    kinds: opts.callsOnly ? [...CALL_OCCURRENCE_KINDS] : undefined,
  });
  if (context === null) {
    return commandError(`deepindex usages: symbol not found: ${opts.symbol}`);
  }
  if ('error' in context) {
    return commandError(
      `deepindex usages: ambiguous symbol: ${opts.symbol} (candidates: ${formatCandidates(
        context.candidates
      )})`
    );
  }

  if (opts.json) return commandOk(JSON.stringify(context, null, 2));
  return commandOk(
    withPageFooter(
      context.usages.items
        .map((usage) => `${usage.path}:${usage.line}:${usage.col}  ${usage.kind}  ${usage.confidence}`)
        .join('\n'),
      context.usages
    )
  );
}
