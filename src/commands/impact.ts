// `impact` verb: blast radius for one resolved symbol. Read-only.

import type Database from 'better-sqlite3';
import { impact } from '../graph/analysis.js';
import {
  commandError,
  commandOk,
  parseIntegerOption,
  resolveSymbolOrError,
  type CommandResult,
} from './result.js';

const DEFAULT_DEPTH = 3;

export interface ImpactCommandOptions {
  symbol: string | number;
  /** Raw `--depth` value. Defaults to 3. */
  depth?: number | string;
  json?: boolean;
}

/** Deterministic summary; lists use the order the analysis API already fixed. */
function renderImpact(report: NonNullable<ReturnType<typeof impact>>): string {
  const lines = [
    `symbol: ${report.symbol.path}:${report.symbol.name} (${report.symbol.kind})`,
    `breaking change: ${report.breakingChange}`,
    `confidence: ${report.confidence}`,
    `direct callers: ${report.directCallersTotal ?? report.directCallers.length}`,
    `transitive callers: ${report.transitiveCallers.total}`,
    `affected files: ${report.affectedFilesTotal ?? report.affectedFiles.length}`,
    `affected tests: ${report.affectedTestsTotal ?? report.affectedTests.length}`,
  ];
  for (const caller of report.directCallers) {
    lines.push(`caller ${caller.symbol.path}:${caller.line}  ${caller.symbol.name}`);
  }
  for (const file of report.affectedFiles) {
    lines.push(`affected ${file.path} (${file.reason})`);
  }
  for (const test of report.affectedTests) {
    lines.push(`test ${test.path} (${test.reason})`);
  }
  return lines.join('\n');
}

export function runImpact(
  db: Database.Database,
  opts: ImpactCommandOptions
): CommandResult {
  const parsedDepth = parseIntegerOption(opts.depth, 0);
  if (parsedDepth === null) {
    return commandError(`deepindex impact: invalid --depth: ${String(opts.depth)}`);
  }

  const target = resolveSymbolOrError(db, 'impact', opts.symbol);
  if (!target.ok) return target.result;

  const report = impact(db, target.symbol.id, {
    depth: parsedDepth ?? DEFAULT_DEPTH,
  });
  if (report === null) {
    return commandError(`deepindex impact: symbol not found: ${opts.symbol}`);
  }

  if (opts.json) return commandOk(JSON.stringify(report, null, 2));
  return commandOk(renderImpact(report));
}
