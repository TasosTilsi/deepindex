// `explain` verb: the composite "what is this symbol and why does it matter?"
// answer. Read-only; the explain API owns resolution, budgeting and history.

import type Database from 'better-sqlite3';
import { explain, type ExplainOutcome } from '../explain.js';
import { getRepoRoot } from '../graph/db.js';
import { syncSafe } from '../git/indexer.js';
import type { ExplainResult } from '../types.js';
import {
  commandError,
  commandOk,
  formatCandidates,
  isCommandResult,
  parseOptionOrError,
  type CommandResult,
} from './result.js';

export interface ExplainCommandOptions {
  symbol: string | number;
  /** Repository root for history and snippets. Defaults to cwd. */
  repoPath?: string;
  /** Raw `--budget` token value. Defaults to the API default (4000). */
  budget?: number | string;
  /** `--no-history` sets this to false. History is on by default. */
  history?: boolean;
  json?: boolean;
}

/** Fixed-order summary; every line is deterministic. */
function renderExplain(result: ExplainResult): string {
  const reasonSuffix =
    result.risk.reasons.length > 0 ? ` (${result.risk.reasons.join('; ')})` : '';
  const lines = [
    `symbol: ${result.target.path}:${result.target.name} (${result.target.kind})`,
    `risk: ${result.risk.level}${reasonSuffix}`,
    `confidence: ${result.confidence}`,
    `definitions: ${result.definitionsTotal ?? result.definitions.length}`,
    `usages: ${result.usages.total}`,
    `callers: ${result.callers.total}`,
    `callees: ${result.callees.total}`,
    `impact: breaking=${result.impact.breakingChange} files=${result.impact.affectedFilesTotal ?? result.impact.affectedFiles.length} tests=${result.impact.affectedTestsTotal ?? result.impact.affectedTests.length}`,
    `budget: used=${result.budget.usedTokens} truncated=${result.budget.truncated}`,
  ];
  if (result.history !== undefined) {
    lines.push(`history commits: ${result.history.commits.length}`);
  }
  return lines.join('\n');
}

export function runExplain(
  db: Database.Database,
  opts: ExplainCommandOptions
): CommandResult {
  const parsedBudget = parseOptionOrError('explain', 'budget', opts.budget, 0);
  if (isCommandResult(parsedBudget)) return parsedBudget;

  const repoRoot = opts.repoPath ?? getRepoRoot(db) ?? process.cwd();
  // Ingest commits/entities first, so the timeline reflects commits made since the last index.
  syncSafe(db, repoRoot);
  const outcome: ExplainOutcome = explain(db, repoRoot, opts.symbol, {
    history: opts.history !== false,
    ...(parsedBudget !== undefined ? { budgetTokens: parsedBudget } : {}),
  });

  if (outcome === null) {
    return commandError(`deepindex explain: symbol not found: ${opts.symbol}`);
  }
  if ('error' in outcome) {
    return commandError(
      `deepindex explain: ambiguous symbol: ${opts.symbol} (candidates: ${formatCandidates(
        outcome.candidates
      )})`
    );
  }

  if (opts.json) return commandOk(JSON.stringify(outcome, null, 2));
  return commandOk(renderExplain(outcome));
}
