// Shared contract for the CLI command modules.
//
// Each `runX(db, opts)` is pure over an already-open, read-only database and
// returns the text or JSON to print plus an exit code. The Commander action
// owns process plumbing: it prints `output` to stdout, `error` to stderr and
// assigns `process.exitCode`. Command modules never call `process.exit()`.

import type Database from 'better-sqlite3';
import { DEFAULT_LIMIT } from '../graph/paging.js';
import { resolveTarget } from '../graph/query.js';
import type { Page, SymbolDef } from '../types.js';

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
 * Text output for a paged list, plus one line when rows were cut. JSON already
 * carries `total`/`omitted`; the text surfaces used to truncate silently, which
 * reads as "that is all of them".
 */
export function withPageFooter(text: string, page: Page<unknown>): string {
  if (page.omitted <= 0) return text;
  return `${text}\n… ${page.omitted} more (showing ${page.items.length} of ${page.total}); use --offset or --json`;
}

export type ParsedOption =
  | { ok: true; value: number | undefined }
  | { ok: false; result: CommandResult };

/**
 * Parse a numeric CLI option. `value` is `undefined` when the option was not
 * supplied; a supplied value that is not an integer at or above `min` becomes a
 * ready-to-return usage error (exit 2).
 */
export function parseOptionOrError(
  verb: string,
  flag: string,
  raw: number | string | undefined,
  min: number
): ParsedOption {
  if (raw === undefined) return { ok: true, value: undefined };
  const parsed = typeof raw === 'number' ? raw : Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed < min) {
    return {
      ok: false,
      result: commandError(`deepindex ${verb}: invalid --${flag}: ${String(raw)}`),
    };
  }
  return { ok: true, value: parsed };
}

export interface PageOptions {
  limit: number;
  offset: number;
}

export type ParsedPageOptions =
  | { ok: true; value: PageOptions }
  | { ok: false; result: CommandResult };

/** Parse the shared `--limit`/`--offset` pair (limit defaults to 20). */
export function parsePageOptions(
  verb: string,
  opts: { limit?: number | string; offset?: number | string }
): ParsedPageOptions {
  const limit = parseOptionOrError(verb, 'limit', opts.limit, 1);
  if (!limit.ok) return limit;
  const offset = parseOptionOrError(verb, 'offset', opts.offset, 0);
  if (!offset.ok) return offset;
  return { ok: true, value: { limit: limit.value ?? DEFAULT_LIMIT, offset: offset.value ?? 0 } };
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
  const resolution = resolveTarget(db, input);
  if (resolution.ok) return { ok: true, symbol: resolution.symbol };
  if (resolution.reason === 'ambiguous') {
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
