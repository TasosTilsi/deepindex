// Shared contract for the CLI command modules.
//
// Each `runX(db, opts)` is pure over an already-open, read-only database and
// returns the text or JSON to print plus an exit code. The Commander action
// owns process plumbing: it prints `output` to stdout, `error` to stderr and
// assigns `process.exitCode`. Command modules never call `process.exit()`.

import type Database from 'better-sqlite3';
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

/** Render `path:name` candidates for an ambiguous-target error, deterministically. */
export function formatCandidates(candidates: readonly SymbolDef[]): string {
  return candidates.map((candidate) => `${candidate.path}:${candidate.name}`).join(', ');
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
