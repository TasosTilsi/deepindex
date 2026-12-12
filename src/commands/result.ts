// Shared contract for the CLI command modules.
//
// Each `runX(db, opts)` is pure over an already-open, read-only database and
// returns the text or JSON to print plus an exit code. The Commander action
// owns process plumbing: it prints `output` to stdout, `error` to stderr and
// assigns `process.exitCode`. Command modules never call `process.exit()`.

import type Database from 'better-sqlite3';
import { DEFAULT_LIMIT } from '../graph/paging.js';
import { resolveSymbolTarget } from '../graph/query.js';
import type { SymbolDef } from '../types.js';

export interface CommandResult {
  /** stdout text (already JSON when `--json`). Empty means print nothing. */
  output: string;
  /** stderr text when `exitCode !== 0`. */
  error?: string;
  /** 0 success, 2 usage/not-found/ambiguous, 1 unexpected runtime failure. */
  exitCode: number;
}

/** A successful command with stdout text (empty for "no results"). */
export function commandOk(output = ''): CommandResult {
  return { output, exitCode: 0 };
}

/** A failed command. Usage, unknown/ambiguous symbol and missing prerequisites use 2. */
export function commandError(message: string, exitCode = 2): CommandResult {
  return { output: '', error: message, exitCode };
}

/**
 * Parse a numeric CLI option.
 *
 * Returns `undefined` when the option was not supplied, `null` when it was
 * supplied but is not an integer at or above `min`, and the parsed number
 * otherwise. Callers turn `null` into a usage error (exit 2).
 */
export function parseIntegerOption(
  value: number | string | undefined,
  min: number
): number | undefined | null {
  if (value === undefined) return undefined;
  const parsed = typeof value === 'number' ? value : Number.parseInt(value, 10);
  if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed < min) {
    return null;
  }
  return parsed;
}

/** Whether a parsed option turned into a usage error. */
export function isCommandResult(value: unknown): value is CommandResult {
  return typeof value === 'object' && value !== null && 'exitCode' in value;
}

/**
 * Parse a numeric CLI option, returning a ready-to-return usage error on a bad
 * value. Callers only need to check {@link isCommandResult}.
 */
export function parseOptionOrError(
  verb: string,
  flag: string,
  raw: number | string | undefined,
  min: number
): number | CommandResult | undefined {
  const parsed = parseIntegerOption(raw, min);
  if (parsed === null) {
    return commandError(`deepindex ${verb}: invalid --${flag}: ${String(raw)}`);
  }
  return parsed;
}

export interface PageOptions {
  limit: number;
  offset: number;
}

/** Parse the shared `--limit`/`--offset` pair (limit defaults to 20). */
export function parsePageOptions(
  verb: string,
  opts: { limit?: number | string; offset?: number | string }
): PageOptions | CommandResult {
  const limit = parseOptionOrError(verb, 'limit', opts.limit, 1);
  if (isCommandResult(limit)) return limit;
  const offset = parseOptionOrError(verb, 'offset', opts.offset, 0);
  if (isCommandResult(offset)) return offset;
  return { limit: limit ?? DEFAULT_LIMIT, offset: offset ?? 0 };
}

/** Render `path:name (line N)` candidates for an ambiguous-target error, deterministically. */
export function formatCandidates(candidates: readonly SymbolDef[]): string {
  return candidates
    .map((candidate) => `${candidate.path}:${candidate.name} (line ${candidate.startLine + 1})`)
    .join(', ');
}

export type ResolvedTarget =
  | { ok: true; symbol: SymbolDef }
  | { ok: false; result: CommandResult };

/**
 * Resolve a symbol-facing argument through the shared target grammar.
 * Ambiguous and unknown targets both become exit-2 results; ambiguity lists
 * every candidate so the caller can be specific.
 */
export function resolveSymbolOrError(
  db: Database.Database,
  verb: string,
  input: string | number
): ResolvedTarget {
  const resolution = resolveSymbolTarget(db, input);
  if (resolution.kind === 'symbol') return { ok: true, symbol: resolution.symbol };
  if (resolution.kind === 'ambiguous') {
    return {
      ok: false,
      result: commandError(
        `deepindex ${verb}: ambiguous symbol: ${input} (candidates: ${formatCandidates(
          resolution.candidates
        )})`
      ),
    };
  }
  return {
    ok: false,
    result: commandError(`deepindex ${verb}: symbol not found: ${input}`),
  };
}
