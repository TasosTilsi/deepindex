// Composite `explain` query: one deterministic, read-only answer to
// "what is this symbol and why does it matter?".
//
// Sections are always emitted in a fixed order. The variable-size list sections
// are truncated at item boundaries to honor a caller token budget; fixed metadata
// (target/impact summary/dataflow/risk/confidence) is always included.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type Database from 'better-sqlite3';
import { hotspots, impact } from './graph/analysis.js';
import { resolveSymbolTarget, symbolContext } from './graph/query.js';
import { symbolHistory } from './git/history.js';
import type {
  ExplainOptions,
  ExplainResult,
  ImpactReport,
  Page,
  ResolutionConfidence,
  SymbolDef,
  UsageHit,
} from './types.js';

export type { ExplainOptions } from './types.js';

const DEFAULT_BUDGET_TOKENS = 4_000;
const MAX_BUDGET_TOKENS = 20_000;
const DEFAULT_PAGE_SIZE = 20;
const HISTORY_COMMIT_LIMIT = 10;
const SNIPPET_LINE_LIMIT = 3;
const HOTSPOT_PAGE_SIZE = 200;

/** Ambiguous targets are reported, never guessed. */
export interface ExplainAmbiguity {
  error: 'ambiguous';
  candidates: SymbolDef[];
}

export type ExplainOutcome = ExplainResult | ExplainAmbiguity | null;

/** Missing/invalid/zero budgets fall back to the default; positive values are capped. */
function normalizeBudgetTokens(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value) || value <= 0) {
    return DEFAULT_BUDGET_TOKENS;
  }
  return Math.min(Math.floor(value), MAX_BUDGET_TOKENS);
}

/** Approximate token count used by every budget decision. */
function tokenCost(value: unknown): number {
  return Math.ceil(JSON.stringify(value).length / 4);
}

type UsageHitWithSnippet = UsageHit & { snippet?: string[] };

/**
 * Add up to three line-anchored (`<n>: <text>`) context lines to each usage hit.
 * A file is read at most once per call; unreadable files and out-of-range hits
 * simply carry no `snippet` property.
 */
function withSnippets(repoRoot: string, hits: readonly UsageHit[]): UsageHitWithSnippet[] {
  const cache = new Map<string, string[] | null>();

  const readLines = (path: string): string[] | null => {
    const cached = cache.get(path);
    if (cached !== undefined) return cached;
    let lines: string[] | null = null;
    try {
      const content = readFileSync(join(repoRoot, path), 'utf8');
      lines = content.split('\n');
      if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
    } catch {
      lines = null;
    }
    cache.set(path, lines);
    return lines;
  };

  return hits.map((hit) => {
    const lines = readLines(hit.path);
    if (lines === null) return { ...hit };
    // `UsageHit.line` is 1-based; centre a three-line window on it.
    const hitIndex = hit.line - 1;
    if (hitIndex < 0 || hitIndex >= lines.length) return { ...hit };
    const maxStart = Math.max(0, lines.length - SNIPPET_LINE_LIMIT);
    const start = Math.max(0, Math.min(hitIndex - 1, maxStart));
    const end = Math.min(lines.length, start + SNIPPET_LINE_LIMIT);
    const snippet: string[] = [];
    for (let index = start; index < end; index++) {
      snippet.push(`${index + 1}: ${lines[index] ?? ''}`);
    }
    return snippet.length > 0 ? { ...hit, snippet } : { ...hit };
  });
}

/** SQL tables and query count for the symbol's file. */
function dataflowFor(
  db: Database.Database,
  symbol: SymbolDef
): { tables: string[]; queries: number } {
  const file = db
    .prepare('SELECT id FROM files WHERE path = ?')
    .get(symbol.path) as { id: number } | undefined;
  if (file === undefined) return { tables: [], queries: 0 };

  const queryRows = db
    .prepare('SELECT id FROM sql_queries WHERE file_id = ? ORDER BY id ASC')
    .all(file.id) as { id: number }[];
  if (queryRows.length === 0) return { tables: [], queries: 0 };

  const ids = queryRows.map((row) => row.id);
  const placeholders = ids.map(() => '?').join(', ');
  const tableRows = db
    .prepare(
      `SELECT DISTINCT table_name AS name
         FROM query_tables
        WHERE query_id IN (${placeholders})
        ORDER BY table_name ASC`
    )
    .all(...ids) as { name: string }[];

  return { tables: tableRows.map((row) => row.name), queries: queryRows.length };
}

/** Requirement ids linked to the symbol, sorted. */
function requirementLinks(db: Database.Database, symbolId: number): string[] {
  const rows = db
    .prepare(
      'SELECT req_id FROM requirement_code_links WHERE symbol_id = ? ORDER BY req_id ASC'
    )
    .all(symbolId) as { req_id: string }[];
  return rows.map((row) => row.req_id);
}

/** Whether the symbol sits in the top 10% of the hotspot ranking. */
function isTopHotspot(db: Database.Database, symbolId: number): boolean {
  const total = (
    db.prepare('SELECT COUNT(*) AS total FROM symbols').get() as { total: number }
  ).total;
  if (total === 0) return false;

  const threshold = Math.max(1, Math.ceil(total * 0.1));
  for (let offset = 0; offset < threshold; offset += HOTSPOT_PAGE_SIZE) {
    const page = hotspots(db, {
      limit: Math.min(HOTSPOT_PAGE_SIZE, threshold - offset),
      offset,
    });
    if (page.items.some((hotspot) => hotspot.symbol.id === symbolId)) return true;
    if (page.items.length === 0) break;
  }
  return false;
}

/**
 * Risk is high when any high trigger fires, medium when any medium trigger
 * fires, and low otherwise. `reasons` lists only the triggers for the level
 * that won, in a fixed order.
 */
function assessRisk(
  db: Database.Database,
  symbol: SymbolDef,
  report: ImpactReport
): ExplainResult['risk'] {
  // The frozen contract defines fan-in as direct plus transitive callers.
  const fanIn = report.directCallers.length + report.transitiveCallers.total;
  const topHotspot = isTopHotspot(db, symbol.id);

  const high: string[] = [];
  if (report.breakingChange === 'likely') high.push('breaking change likely');
  if (fanIn >= 20) high.push(`fan-in ${fanIn} >= 20`);
  if (topHotspot) high.push('top 10% hotspot');
  if (high.length > 0) return { level: 'high', reasons: high };

  const medium: string[] = [];
  if (report.breakingChange === 'possible') medium.push('breaking change possible');
  if (fanIn >= 5) medium.push(`fan-in ${fanIn} >= 5`);
  if (medium.length > 0) return { level: 'medium', reasons: medium };

  return { level: 'low', reasons: [] };
}

/** Weakest link across all retrieved evidence: heuristic if any part is heuristic. */
function weakestConfidence(
  confidences: readonly ResolutionConfidence[]
): ResolutionConfidence {
  return confidences.some((confidence) => confidence !== 'exact')
    ? 'heuristic'
    : 'exact';
}

/**
 * One truncatable list section. `cost(count)` measures the section containing its
 * first `count` items; `apply` commits a truncation.
 */
interface BudgetSection {
  fullCount: number;
  fullCost: number;
  cost(count: number): number;
  apply(count: number): void;
}

function arraySection<T>(
  items: readonly T[],
  setItems: (kept: T[]) => void
): BudgetSection {
  const cost = (count: number): number => tokenCost(items.slice(0, count));
  return {
    fullCount: items.length,
    fullCost: cost(items.length),
    cost,
    apply(count) {
      setItems(items.slice(0, count));
    },
  };
}

function pageSection<T>(page: Page<T>): BudgetSection {
  const cost = (count: number): number =>
    tokenCost({
      total: page.total,
      items: page.items.slice(0, count),
      omitted: page.total - count,
    });
  return {
    fullCount: page.items.length,
    fullCost: cost(page.items.length),
    cost,
    apply(count) {
      page.items = page.items.slice(0, count);
      page.omitted = page.total - count;
    },
  };
}

/**
 * Allocate the budget proportionally across the list sections and truncate each
 * at an item boundary. `usedTokens` approximates the six budgeted list sections
 * (the only variable-size parts of the answer); fixed metadata is always included
 * and is not counted.
 */
function applyBudget(
  sections: readonly BudgetSection[],
  budgetTokens: number
): { usedTokens: number; truncated: boolean } {
  const totalDemand = sections.reduce((sum, section) => sum + section.fullCost, 0);
  if (sections.length === 0 || totalDemand <= budgetTokens) {
    return { usedTokens: totalDemand, truncated: false };
  }

  const baseCosts = sections.map((section) => section.cost(0));
  const baseTotal = baseCosts.reduce((sum, cost) => sum + cost, 0);
  const available = Math.max(0, budgetTokens - baseTotal);
  const variableDemand = sections.map((section, index) =>
    Math.max(0, section.fullCost - (baseCosts[index] ?? 0))
  );
  const variableTotal = variableDemand.reduce((sum, value) => sum + value, 0);

  const allocations = sections.map(() => 0);
  if (available > 0 && variableTotal > 0) {
    const exact = variableDemand.map((value) => (available * value) / variableTotal);
    let assigned = 0;
    for (let index = 0; index < exact.length; index++) {
      const share = Math.floor(exact[index] ?? 0);
      allocations[index] = share;
      assigned += share;
    }

    let remainder = available - assigned;
    const order = exact
      .map((value, index) => ({ index, fraction: value - Math.floor(value) }))
      .sort((left, right) => right.fraction - left.fraction || left.index - right.index);
    for (let index = 0; index < order.length && remainder > 0; index++) {
      const target = order[index];
      if (target === undefined) continue;
      allocations[target.index] = (allocations[target.index] ?? 0) + 1;
      remainder -= 1;
    }
  }

  let truncated = false;
  let usedTokens = 0;
  sections.forEach((section, index) => {
    const allowance = (baseCosts[index] ?? 0) + (allocations[index] ?? 0);
    let keep = section.fullCount;
    if (section.fullCost > allowance) {
      keep = 0;
      for (let count = 0; count <= section.fullCount; count++) {
        if (section.cost(count) <= allowance) keep = count;
        else break;
      }
      section.apply(keep);
      truncated = true;
    }
    usedTokens += section.cost(keep);
  });

  return { usedTokens, truncated };
}

/**
 * The single-call answer to "what is this symbol and why does it matter?".
 *
 * The target resolves through the shared symbol grammar. An ambiguous target
 * returns candidates instead of a result, an unknown target returns `null`, and
 * a resolved target yields every section in the fixed order declared by
 * `ExplainResult`. History is on by default (10 commits) and is skipped entirely
 * when `history: false`. Read-only and deterministic.
 */
export function explain(
  db: Database.Database,
  repoRoot: string,
  target: string | number,
  opts: ExplainOptions = {}
): ExplainOutcome {
  const resolution = resolveSymbolTarget(db, target);
  if (resolution.kind === 'ambiguous') {
    return { error: 'ambiguous', candidates: resolution.candidates };
  }
  if (resolution.kind === 'not-found') return null;

  const symbol = resolution.symbol;
  const context = symbolContext(db, symbol.id, {
    usageLimit: DEFAULT_PAGE_SIZE,
    callerLimit: DEFAULT_PAGE_SIZE,
    calleeLimit: DEFAULT_PAGE_SIZE,
  });
  // Resolution by explicit id cannot be ambiguous; this keeps the function total.
  if (context === null || 'error' in context) return null;

  const report = impact(db, symbol.id, { depth: opts.depth });
  if (report === null) return null;

  const usageItems =
    opts.includeSnippets === true
      ? withSnippets(repoRoot, context.usages.items)
      : [...context.usages.items];
  const usages: Page<UsageHit> = {
    total: context.usages.total,
    items: usageItems,
    omitted: context.usages.total - usageItems.length,
  };

  // Confidence describes all retrieved evidence, not just the budget's page.
  const confidence = weakestConfidence([
    report.confidence,
    ...context.usages.items.map((hit) => hit.confidence),
    ...context.callers.items.map((hit) => hit.confidence),
    ...context.callees.items.map((hit) => hit.confidence),
  ]);

  // `history: false` must not touch git at all, so the call itself is conditional.
  const includeHistory = opts.history !== false;
  const history = includeHistory
    ? symbolHistory(db, repoRoot, symbol.id, { limit: HISTORY_COMMIT_LIMIT })
    : undefined;

  const result: ExplainResult = {
    target: symbol,
    definitions: context.definitions,
    usages,
    callers: context.callers,
    callees: context.callees,
    impact: report,
    ...(history !== undefined && history !== null ? { history } : {}),
    dataflow: dataflowFor(db, symbol),
    requirements: requirementLinks(db, symbol.id),
    risk: assessRisk(db, symbol, report),
    confidence,
    budget: { usedTokens: 0, truncated: false },
  };

  const sections: BudgetSection[] = [
    arraySection(result.definitions, (kept) => {
      result.definitions = kept;
    }),
    pageSection(result.usages),
    pageSection(result.callers),
    pageSection(result.callees),
    arraySection(result.impact.directCallers, (kept) => {
      result.impact.directCallers = kept;
    }),
  ];
  const historyResult = result.history;
  if (historyResult !== undefined) {
    sections.push(
      arraySection(historyResult.commits, (kept) => {
        historyResult.commits = kept;
      })
    );
  }

  result.budget = applyBudget(sections, normalizeBudgetTokens(opts.budgetTokens));
  return result;
}
