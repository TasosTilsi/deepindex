// Composite `explain` query: one deterministic, read-only answer to
// "what is this symbol and why does it matter?".
//
// Sections are always emitted in a fixed order. Every variable-size list section
// (definitions, usages, callers, callees, impact callers/transitive callers/
// affected files/affected tests, history commits) participates in the token
// budget. Fixed metadata is always included; when it alone exceeds the budget the
// response reports the truthful cost and `truncated: true`.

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

/**
 * Missing/non-finite/negative budgets fall back to the default. Zero is a real
 * budget: it reduces every optional section to its skeleton and reports the
 * truthful (larger) response cost with `truncated: true`.
 */
function normalizeBudgetTokens(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value) || value < 0) {
    return DEFAULT_BUDGET_TOKENS;
  }
  return Math.min(Math.floor(value), MAX_BUDGET_TOKENS);
}

/** Approximate token count used by every budget decision. */
function tokenCost(value: unknown): number {
  return Math.ceil(JSON.stringify(value).length / 4);
}

/** The actual response cost, excluding the `budget` field itself. */
function responseTokens(result: ExplainResult): number {
  const { budget, ...withoutBudget } = result;
  void budget;
  return tokenCost(withoutBudget);
}

/**
 * Add up to three line-anchored (`<n>: <text>`) context lines to each usage hit.
 * A file is read at most once per call; unreadable files and out-of-range hits
 * simply carry no `snippet` property.
 */
function withSnippets(repoRoot: string, hits: readonly UsageHit[]): UsageHit[] {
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

  return hits.map((hit): UsageHit => {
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

/**
 * Whether the symbol sits in the top 10% of the hotspot ranking AND has a
 * positive score. A zero score means the symbol is cold even in a tiny repo and
 * must not be reported as a hotspot.
 */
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
    if (
      page.items.some(
        (hotspot) => hotspot.symbol.id === symbolId && hotspot.score > 0
      )
    ) {
      return true;
    }
    if (page.items.length === 0) break;
  }
  return false;
}

/**
 * Risk is high when any high trigger fires, medium when any medium trigger
 * fires, and low otherwise. `reasons` lists only the triggers for the level
 * that won, in a fixed order.
 *
 * Fan-in is `transitiveCallers.total`: the count of distinct callers across all
 * depths. `directCallers` is the depth-1 page and is already contained in that
 * total, so adding it again would halve every threshold.
 */
function assessRisk(
  db: Database.Database,
  symbol: SymbolDef,
  report: ImpactReport
): ExplainResult['risk'] {
  const fanIn = report.transitiveCallers.total;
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

const CONFIDENCE_RANK: Record<ResolutionConfidence, number> = {
  exact: 3,
  heuristic: 2,
  unresolved: 1,
};

/** Weakest link across all retrieved evidence (exact > heuristic > unresolved). */
function weakestConfidence(
  confidences: readonly ResolutionConfidence[]
): ResolutionConfidence {
  let weakest: ResolutionConfidence = 'exact';
  for (const confidence of confidences) {
    if (CONFIDENCE_RANK[confidence] < CONFIDENCE_RANK[weakest]) weakest = confidence;
  }
  return weakest;
}

/**
 * One truncatable list section. `cost(count)` always measures against the
 * original full item list; `apply(count)` writes the prefix into the result.
 */
interface BudgetSection {
  name: string;
  fullCount: number;
  fullCost: number;
  cost(count: number): number;
  apply(count: number): void;
}

function arraySection<T>(
  name: string,
  items: readonly T[],
  setItems: (kept: T[]) => void
): BudgetSection {
  const cost = (count: number): number => tokenCost(items.slice(0, count));
  return {
    name,
    fullCount: items.length,
    fullCost: cost(items.length),
    cost,
    apply(count) {
      setItems(items.slice(0, count));
    },
  };
}

function pageSection<T>(name: string, page: Page<T>): BudgetSection {
  const items = [...page.items];
  const cost = (count: number): number =>
    tokenCost({
      total: page.total,
      items: items.slice(0, count),
      omitted: page.total - count,
    });
  return {
    name,
    fullCount: items.length,
    fullCost: cost(items.length),
    cost,
    apply(count) {
      page.items = items.slice(0, count);
      page.omitted = page.total - count;
    },
  };
}

/**
 * Transitive callers are a list of depth groups. Truncation keeps a prefix of the
 * flattened depth order and rebuilds groups, dropping empty tails. The frozen
 * `total` is never overwritten, so the section remains truthful.
 */
function transitiveSection(
  name: string,
  transitive: ImpactReport['transitiveCallers']
): BudgetSection {
  const groups = transitive.byDepth.map((group) => ({
    depth: group.depth,
    symbols: [...group.symbols],
  }));

  const rebuild = (count: number): ImpactReport['transitiveCallers']['byDepth'] => {
    const byDepth: ImpactReport['transitiveCallers']['byDepth'] = [];
    let remaining = count;
    for (const group of groups) {
      if (remaining <= 0) break;
      const take = Math.min(remaining, group.symbols.length);
      if (take > 0) {
        byDepth.push({ depth: group.depth, symbols: group.symbols.slice(0, take) });
        remaining -= take;
      }
    }
    return byDepth;
  };

  const cost = (count: number): number =>
    tokenCost({ total: transitive.total, byDepth: rebuild(count) });
  const fullCount = groups.reduce((sum, group) => sum + group.symbols.length, 0);

  return {
    name,
    fullCount,
    fullCost: cost(fullCount),
    cost,
    apply(count) {
      transitive.byDepth = rebuild(count);
    },
  };
}

/**
 * Allocate the budget proportionally across every optional list section and
 * truncate each at an item boundary.
 *
 * `usedTokens` is the actual approximate cost of the whole response excluding the
 * `budget` field. `truncated` is true when any section was cut or when even the
 * mandatory skeleton is over budget. `dropped` records budget cuts per section.
 */
function applyBudget(
  sections: readonly BudgetSection[],
  budgetTokens: number,
  measure: () => number
): ExplainResult['budget'] {
  // Reduce to the mandatory skeleton so its true cost can be measured.
  for (const section of sections) section.apply(0);
  const skeletonCost = measure();

  const baseCosts = sections.map((section) => section.cost(0));
  const variableDemand = sections.map((section, index) =>
    Math.max(0, section.fullCost - (baseCosts[index] ?? 0))
  );
  const variableTotal = variableDemand.reduce((sum, value) => sum + value, 0);
  const available = Math.max(0, budgetTokens - skeletonCost);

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

  const kept = sections.map((section, index) => {
    const allowance = (baseCosts[index] ?? 0) + (allocations[index] ?? 0);
    if (section.fullCost <= allowance) return section.fullCount;
    let count = 0;
    for (let candidate = 0; candidate <= section.fullCount; candidate++) {
      if (section.cost(candidate) <= allowance) count = candidate;
      else break;
    }
    return count;
  });
  sections.forEach((section, index) => section.apply(kept[index] ?? 0));

  let usedTokens = measure();

  // The proportional estimate can overshoot slightly because token costs are
  // rounded per section. When the skeleton itself fits, trim deterministically
  // until the real serialized response fits too.
  if (usedTokens > budgetTokens && skeletonCost <= budgetTokens) {
    const order = sections
      .map((_, index) => index)
      .sort(
        (left, right) =>
          (kept[right] ?? 0) - (kept[left] ?? 0) || left - right
      );
    for (const index of order) {
      if (usedTokens <= budgetTokens) break;
      const section = sections[index];
      if (section === undefined) continue;
      let low = 0;
      let high = kept[index] ?? 0;
      while (low < high) {
        const mid = Math.ceil((low + high) / 2);
        section.apply(mid);
        if (measure() <= budgetTokens) low = mid;
        else high = mid - 1;
      }
      section.apply(low);
      kept[index] = low;
      usedTokens = measure();
    }
  }

  const dropped: Record<string, number> = {};
  sections.forEach((section, index) => {
    const cut = section.fullCount - (kept[index] ?? 0);
    if (cut > 0) dropped[section.name] = cut;
  });
  const truncated = Object.keys(dropped).length > 0 || usedTokens > budgetTokens;

  return {
    usedTokens,
    truncated,
    ...(Object.keys(dropped).length > 0 ? { dropped } : {}),
  };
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
    definitionsTotal: context.definitionsTotal,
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
    arraySection('definitions', result.definitions, (kept) => {
      result.definitions = kept;
    }),
    pageSection('usages', result.usages),
    pageSection('callers', result.callers),
    pageSection('callees', result.callees),
    arraySection('impactCallers', result.impact.directCallers, (kept) => {
      result.impact.directCallers = kept;
    }),
    transitiveSection('impactTransitive', result.impact.transitiveCallers),
    arraySection('affectedFiles', result.impact.affectedFiles, (kept) => {
      result.impact.affectedFiles = kept;
    }),
    arraySection('affectedTests', result.impact.affectedTests, (kept) => {
      result.impact.affectedTests = kept;
    }),
  ];
  const historyResult = result.history;
  if (historyResult !== undefined) {
    sections.push(
      arraySection('historyCommits', historyResult.commits, (kept) => {
        historyResult.commits = kept;
      })
    );
  }

  result.budget = applyBudget(
    sections,
    normalizeBudgetTokens(opts.budgetTokens),
    () => responseTokens(result)
  );
  return result;
}
