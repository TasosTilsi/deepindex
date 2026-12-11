// `usages` verb: one resolved symbol plus a truthful page of its occurrences.
// Read-only; ambiguous and unknown targets are reported, never guessed.

import type Database from 'better-sqlite3';
import { symbolContext } from '../graph/query.js';
import type { ReferenceKind } from '../types.js';
import {
  commandError,
  commandOk,
  formatCandidates,
  parseIntegerOption,
  resolveSymbolOrError,
  type CommandResult,
} from './result.js';

const DEFAULT_LIMIT = 20;

/** `--calls-only` narrows occurrences to the kinds that form call edges. */
const CALL_KINDS: readonly ReferenceKind[] = ['call', 'new', 'jsx'];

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
  const parsedLimit = parseIntegerOption(opts.limit, 1);
  if (parsedLimit === null) {
    return commandError(`deepindex usages: invalid --limit: ${String(opts.limit)}`);
  }
  const parsedOffset = parseIntegerOption(opts.offset, 0);
  if (parsedOffset === null) {
    return commandError(`deepindex usages: invalid --offset: ${String(opts.offset)}`);
  }

  const target = resolveSymbolOrError(db, 'usages', opts.symbol);
  if (!target.ok) return target.result;

  const context = symbolContext(db, target.symbol.id, {
    usageLimit: parsedLimit ?? DEFAULT_LIMIT,
    offset: parsedOffset ?? 0,
    kinds: opts.callsOnly ? [...CALL_KINDS] : undefined,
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
    context.usages.items
      .map((usage) => `${usage.path}:${usage.line}:${usage.col}  ${usage.kind}  ${usage.confidence}`)
      .join('\n')
  );
}
