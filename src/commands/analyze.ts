// `analyze` verb: repository-level analysis reports. Read-only and deterministic.
//
//   dead-code    → deadCode()
//   cycles       → findCycles()
//   hotspots     → hotspots()
//   architecture → architecture()
//   similar      → similarSymbols() for one resolved target

import type Database from 'better-sqlite3';
import {
  architecture,
  deadCode,
  findCycles,
  hotspots,
  similarSymbols,
} from '../graph/analysis.js';
import type {
  ArchitectureReport,
  CycleReport,
  DeadSymbol,
  Hotspot,
  Page,
  SimilarSymbol,
} from '../types.js';
import {
  commandError,
  commandOk,
  parseIntegerOption,
  resolveSymbolOrError,
  type CommandResult,
} from './result.js';

const DEFAULT_LIMIT = 20;
const DEFAULT_OFFSET = 0;

export interface AnalyzeCommandOptions {
  /** `dead-code` | `cycles` | `hotspots` | `architecture` | `similar`. */
  kind: string;
  /** Required for `similar`; the symbol target. */
  target?: string | number;
  /** Raw `--limit` value. Defaults to 20. */
  limit?: number | string;
  /** Raw `--offset` value. Defaults to 0. */
  offset?: number | string;
  json?: boolean;
}

function renderDeadCode(page: Page<DeadSymbol>): string {
  if (page.items.length === 0) return 'no dead exports found';
  const lines: string[] = [];
  for (const item of page.items) {
    for (const symbol of item.symbols) {
      lines.push(`${symbol.path}:${symbol.name}  ${item.reason}`);
    }
  }
  return lines.join('\n');
}

function renderCycles(cycles: readonly CycleReport[]): string {
  if (cycles.length === 0) return 'no import cycles found';
  return cycles
    .map((cycle) => `${cycle.kind} cycle: ${cycle.files.join(' -> ')}`)
    .join('\n');
}

function renderHotspots(page: Page<Hotspot>): string {
  if (page.items.length === 0) return 'no hotspots found';
  return page.items
    .map(
      (hotspot) =>
        `${hotspot.symbol.path}:${hotspot.symbol.name}  score=${hotspot.score}  ` +
        `fanIn=${hotspot.fanIn}  complexity=${hotspot.complexity}  churn=${hotspot.churn}`
    )
    .join('\n');
}

function renderArchitecture(report: ArchitectureReport): string {
  const lines = [
    `files: ${report.files.length}`,
    `modules: ${report.modules.length}`,
    `entry points: ${report.entryPoints.length}`,
  ];
  for (const file of report.files) {
    lines.push(`file ${file.path} -> ${file.imports.join(', ')}`);
  }
  for (const module of report.modules) {
    lines.push(
      `module ${module.name} files=${module.files} out=${module.outgoing} in=${module.incoming}`
    );
  }
  for (const entry of report.entryPoints) {
    lines.push(`entry ${entry.path}:${entry.name}`);
  }
  return lines.join('\n');
}

function renderSimilar(page: Page<SimilarSymbol>): string {
  if (page.items.length === 0) return 'no similar symbols found';
  return page.items
    .map((hit) => `${hit.symbol.path}:${hit.symbol.name}  similarity=${hit.similarity.toFixed(3)}`)
    .join('\n');
}

export function runAnalyze(
  db: Database.Database,
  opts: AnalyzeCommandOptions
): CommandResult {
  const parsedLimit = parseIntegerOption(opts.limit, 1);
  if (parsedLimit === null) {
    return commandError(`deepindex analyze: invalid --limit: ${String(opts.limit)}`);
  }
  const parsedOffset = parseIntegerOption(opts.offset, 0);
  if (parsedOffset === null) {
    return commandError(`deepindex analyze: invalid --offset: ${String(opts.offset)}`);
  }
  const limit = parsedLimit ?? DEFAULT_LIMIT;
  const offset = parsedOffset ?? DEFAULT_OFFSET;

  switch (opts.kind) {
    case 'dead-code': {
      const page = deadCode(db, { limit, offset });
      return commandOk(opts.json ? JSON.stringify(page, null, 2) : renderDeadCode(page));
    }
    case 'cycles': {
      // findCycles has no offset; read enough to skip then slice deterministically.
      const cycles = findCycles(db, { limit: limit + offset }).slice(offset, offset + limit);
      return commandOk(opts.json ? JSON.stringify(cycles, null, 2) : renderCycles(cycles));
    }
    case 'hotspots': {
      const page = hotspots(db, { limit, offset });
      return commandOk(opts.json ? JSON.stringify(page, null, 2) : renderHotspots(page));
    }
    case 'architecture': {
      const report = architecture(db, { limit });
      return commandOk(opts.json ? JSON.stringify(report, null, 2) : renderArchitecture(report));
    }
    case 'similar': {
      if (opts.target === undefined || String(opts.target).trim() === '') {
        return commandError('deepindex analyze: similar requires a target symbol');
      }
      const target = resolveSymbolOrError(db, 'analyze', opts.target);
      if (!target.ok) return target.result;
      const page = similarSymbols(db, target.symbol.id, { limit, offset });
      return commandOk(opts.json ? JSON.stringify(page, null, 2) : renderSimilar(page));
    }
    default:
      return commandError(
        `deepindex analyze: unknown kind: ${opts.kind} ` +
          '(expected dead-code | cycles | hotspots | architecture | similar)'
      );
  }
}
