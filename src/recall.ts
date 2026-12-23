// 0.4.0 `deepindex_recall`: one task-scoped call that answers "what do I need to
// know about this task?" — matched symbols, verbatim line-numbered source, call
// paths and blast radius, and the knowledge tied to them, all fitted to a token
// budget.
//
// It reads the existing store and working tree only. Nothing here writes, and a
// missing store, unreadable file or empty index degrades to a smaller truthful
// answer, never to an exception.

import type Database from 'better-sqlite3';
import { basename } from 'node:path';
import { readTextWithin } from './fs-safe.js';
import { clampInt, DEFAULT_LIMIT } from './graph/paging.js';
import { belowConfidence } from './graph/taxonomy.js';
import { callPath } from './graph/query.js';
import { impact, isTestPath, testsFor } from './graph/analysis.js';
import { pathKind } from './graph/path-noise.js';
import { searchEntities, getRelatedRecursive } from './git/search.js';
import { retrieve, tokenize } from './retrieve.js';
import { hybridSearch, type HybridHit } from './semantic/search-hybrid.js';
import type { Embedder } from './semantic/embedder.js';
import { DEFAULT_BUDGET_TOKENS, MAX_BUDGET_TOKENS, tokenCost } from './explain.js';
import type {
  RecallCallPath,
  RecallKnowledgeItem,
  RecallResult,
  RecallSourceGroup,
  RecallSymbol,
  ResolutionConfidence,
  SymbolDef,
} from './types.js';

export interface RecallOptions {
  /** Token budget. Defaults to 4000, clamped to 20 000 like `explain`. */
  budgetTokens?: number;
  /** Only match files under this repository-relative prefix. */
  path?: string;
  /**
   * Weakest confidence this answer may carry without a `fallback` notice.
   * Defaults to `heuristic`, which means only a zero-match (`unresolved`) answer falls back.
   */
  confidenceFloor?: ResolutionConfidence;
  /**
   * Keep the verbatim source slices when the budget is tight: sections drop
   * symbols before source, so "show me the code" answers keep the code.
   */
  includeCode?: boolean;
  /** Test seam: injected embedder for the hybrid candidate pass. */
  embedder?: Embedder;
  /** Test seam: loader used to resolve the cached model. */
  loader?: (model: string) => Promise<Embedder>;
}

const MAX_TOP_FILES = 5;
/** Retrieval candidates, wider than the matched set so source files can be found. */
const RETRIEVAL_TOP_K = 10;
/** Declarations a recall answer carries; the hook nudge reports the same bound. */
export const MAX_SYMBOLS = 12;
const MAX_CALL_PATHS = 3;
const MAX_IMPACT_SYMBOLS = 3;
const MAX_TESTS_SYMBOLS = 3;
const MAX_KNOWLEDGE = 8;
const MAX_RELATED = 3;
const SIGNATURE_LIMIT = 120;
const KNOWLEDGE_TYPES = ['decision', 'bug_fix', 'pattern'] as const;

/** From weakest to strongest, for the confidence-floor comparison. */
/** A symbol row with the file path its declaration lives in. */
interface SymbolRow {
  id: number;
  name: string;
  kind: string;
  start_line: number;
  end_line: number;
  start_col: number;
  end_col: number;
  path: string;
}

/** Matched declarations, in task-rank order, deduplicated across files. */
function matchedSymbols(
  db: Database.Database,
  repoPath: string,
  task: string,
  pathPrefix?: string,
  boost: { symbols: SymbolDef[]; paths: string[] } = { symbols: [], paths: [] }
): { symbols: SymbolDef[]; files: string[] } {
  const hits = retrieve(db, task, { topK: RETRIEVAL_TOP_K, repoPath });
  const allowed = (path: string): boolean =>
    pathPrefix === undefined || path.startsWith(pathPrefix);
  const ranked = [
    ...new Set([
      ...boost.paths.filter(allowed),
      ...hits.map((hit) => hit.path).filter(allowed),
    ]),
  ];
  if (ranked.length === 0 && boost.symbols.length === 0) return { symbols: [], files: [] };
  // Vendored/generated matches are only meaningful when the caller asked for
  // that path explicitly; otherwise they are the pdf.js-bundle problem: 4,753
  // generic symbols that answer nothing.
  const candidates = ranked.filter(
    (path) =>
      pathPrefix !== undefined ||
      (pathKind(path) !== 'generated' && pathKind(path) !== 'vendored')
  );
  // Implementation before tests: a test can outrank its source file, and an
  // agent asking how something works wants the source. `paths.tests` still
  // surfaces the test files for the symbols the task names.
  const paths = [
    ...candidates.filter((path) => !isTestPath(path)),
    ...candidates.filter((path) => isTestPath(path)),
  ].slice(0, MAX_TOP_FILES);

  const rows = db
    .prepare(
      `SELECT s.id, s.name, s.kind, s.start_line, s.end_line, s.start_col, s.end_col, f.path
         FROM symbols s
         JOIN files f ON f.id = s.file_id
        WHERE f.path IN (${paths.map(() => '?').join(',')})
        ORDER BY s.start_line ASC, s.id ASC`
    )
    .all(...paths) as SymbolRow[];

  // Group rows by file so the order follows the retrieval rank, not the table.
  const byPath = new Map<string, SymbolRow[]>();
  for (const row of rows) {
    const bucket = byPath.get(row.path) ?? [];
    bucket.push(row);
    byPath.set(row.path, bucket);
  }

  // One symbol per matched file per round, so a large first-ranked file cannot
  // consume the whole budget and hide the task-specific file further down the
  // ranking.
  const buckets = paths.map((path) => byPath.get(path) ?? []);
  const seen = new Set<number>();
  const symbols: SymbolDef[] = [];
  for (let round = 0; symbols.length < MAX_SYMBOLS; round++) {
    let placed = false;
    for (const bucket of buckets) {
      const row = bucket[round];
      if (row === undefined || seen.has(row.id)) continue;
      placed = true;
      seen.add(row.id);
      symbols.push({
        id: row.id,
        name: row.name,
        kind: row.kind,
        path: row.path,
        startLine: row.start_line,
        endLine: row.end_line,
        startCol: row.start_col,
        endCol: row.end_col,
        exported: true,
      });
      if (symbols.length >= MAX_SYMBOLS) break;
    }
    if (!placed) break;
  }
  // A minified file repeats the same identifier; one entry per (name, path)
  // keeps the answer readable without hiding distinct declarations. Symbols
  // surfaced by the semantic pass lead, then the file-ranked ones fill up.
  const deduped: SymbolDef[] = [];
  const seenIds = new Set<number>();
  const seenNamePath = new Set<string>();
  const boostSymbols = boost.symbols.filter(
    (symbol) =>
      allowed(symbol.path) &&
      (pathPrefix !== undefined ||
        (pathKind(symbol.path) !== 'generated' && pathKind(symbol.path) !== 'vendored'))
  );
  for (const symbol of [...boostSymbols, ...symbols]) {
    if (seenIds.has(symbol.id)) continue;
    const key = `${symbol.name}\u0000${symbol.path}`;
    if (seenNamePath.has(key)) continue;
    seenIds.add(symbol.id);
    seenNamePath.add(key);
    deduped.push(symbol);
    if (deduped.length >= MAX_SYMBOLS) break;
  }
  return {
    symbols: deduped,
    files: paths.length > 0 ? paths : [...new Set(ranked)].slice(0, MAX_TOP_FILES),
  };
}

/** Merge overlapping 0-based row spans per file, then render numbered lines. */
function sourceFor(
  repoPath: string,
  symbols: readonly SymbolDef[]
): { groups: RecallSourceGroup[]; missing: number } {
  const spans = new Map<string, Array<{ start: number; end: number }>>();
  for (const symbol of symbols) {
    const bucket = spans.get(symbol.path) ?? [];
    bucket.push({ start: symbol.startLine, end: symbol.endLine });
    spans.set(symbol.path, bucket);
  }

  const groups: RecallSourceGroup[] = [];
  let missing = 0;
  for (const [path, ranges] of spans) {
    let content: string;
    try {
      content = readTextWithin(repoPath, path);
    } catch {
      missing += ranges.length;
      continue;
    }
    const lines = content.split('\n');
    if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
    const merged = [...ranges].sort((left, right) => left.start - right.start);
    const rendered: string[] = [];
    let last = -1;
    for (const range of merged) {
      const start = Math.max(0, range.start);
      const end = Math.min(lines.length - 1, range.end);
      for (let index = Math.max(start, last + 1); index <= end; index++) {
        rendered.push(`${index + 1}: ${lines[index] ?? ''}`);
        last = index;
      }
    }
    if (rendered.length > 0) groups.push({ path, lines: rendered });
  }
  groups.sort((left, right) => left.path.localeCompare(right.path));
  return { groups, missing };
}

/**
 * The signature is the first non-blank source line INSIDE this symbol's own
 * span. Taking the group's first line would give every declaration in a file
 * the signature of the first one.
 */
function signatureFor(source: readonly RecallSourceGroup[], symbol: SymbolDef): string {
  const group = source.find((entry) => entry.path === symbol.path);
  const line = group?.lines.find((entry) => {
    const numbered = /^(\d+): /.exec(entry);
    const row = numbered === null ? -1 : Number(numbered[1]) - 1;
    if (row < symbol.startLine || row > symbol.endLine) return false;
    const text = entry.replace(/^\d+: /, '').trim();
    return text !== '' && !text.startsWith('//') && !text.startsWith('/*') && !text.startsWith('*');
  });
  const text = line?.replace(/^\d+: /, '').trim() ?? `${symbol.kind} ${symbol.name}`;
  return text.length > SIGNATURE_LIMIT ? `${text.slice(0, SIGNATURE_LIMIT - 3)}...` : text;
}

/** Entity ids whose linked symbols, or whose commit's files, intersect the match. */
function linkedEntityIds(
  db: Database.Database,
  entityIds: readonly string[],
  fileIds: readonly number[],
  symbolIds: readonly number[]
): Set<string> {
  const linked = new Set<string>();
  if (entityIds.length === 0) return linked;

  const placeholders = (count: number): string => Array.from({ length: count }, () => '?').join(',');
  const rows = db
    .prepare(
      `SELECT DISTINCT e.id AS id
         FROM entities e
         LEFT JOIN entity_symbols es ON es.entity_id = e.id
         LEFT JOIN commit_files cf ON cf.commit_sha = e.commit_sha
        WHERE e.id IN (${placeholders(entityIds.length)})
          AND (
            ${symbolIds.length > 0 ? `es.symbol_id IN (${placeholders(symbolIds.length)})` : '0'}
            ${fileIds.length > 0 ? `OR cf.file_id IN (${placeholders(fileIds.length)})` : ''}
          )`
    )
    .all(...entityIds, ...symbolIds, ...fileIds) as { id: string }[];
  for (const row of rows) linked.add(row.id);
  return linked;
}

function fileIdsForPaths(db: Database.Database, paths: readonly string[]): number[] {
  if (paths.length === 0) return [];
  const rows = db
    .prepare(`SELECT id FROM files WHERE path IN (${paths.map(() => '?').join(',')})`)
    .all(...paths) as { id: number }[];
  return rows.map((row) => row.id);
}

function oneLine(text: string, limit = 200): string {
  const line = text.split('\n').find((entry) => entry.trim() !== '') ?? '';
  const trimmed = line.trim();
  return trimmed.length > limit ? `${trimmed.slice(0, limit - 3)}...` : trimmed;
}

/**
 * The single-call answer to "what do I need for this task?".
 *
 * Sections are emitted in the fixed order declared by `RecallResult` and omitted
 * when empty. Under budget pressure they drop from last to first (knowledge,
 * paths, source, symbols), and `coverage.dropped` names what went. `usedTokens`
 * is measured with the same formula the composite symbol tool reports.
 */
function buildRecall(
  db: Database.Database,
  repoPath: string,
  task: string,
  opts: RecallOptions,
  boost: { symbols: SymbolDef[]; paths: string[] }
): RecallResult {
  const budgetTokens = clampInt(opts.budgetTokens, DEFAULT_BUDGET_TOKENS, MAX_BUDGET_TOKENS);
  const match = matchedSymbols(db, repoPath, task, opts.path, boost);
  const matchedIds = match.symbols.map((symbol) => symbol.id);
  const taskWords = new Set(tokenize(task));

  const source = sourceFor(repoPath, match.symbols);
  const symbols: RecallSymbol[] = match.symbols.map((symbol) => ({
    id: symbol.id,
    name: symbol.name,
    kind: symbol.kind,
    path: symbol.path,
    startLine: symbol.startLine,
    endLine: symbol.endLine,
    signature: signatureFor(source.groups, symbol),
  }));

  // Exact when every task word lands on a matched declaration or a matched
  // path; heuristic when the match came from retrieval ranking alone.
  const everyWordLands =
    taskWords.size > 0 &&
    [...taskWords].every(
      (word) =>
        symbols.some((symbol) => symbol.name.toLowerCase().includes(word)) ||
        match.files.some((path) => path.toLowerCase().includes(word))
    );
  const confidence: ResolutionConfidence =
    symbols.length === 0 ? 'unresolved' : everyWordLands ? 'exact' : 'heuristic';

  // Call paths between the top matched symbols; endpoints resolved by id, so
  // the shared symbol grammar cannot make this ambiguous.
  const callPaths: RecallCallPath[] = [];
  for (let left = 0; left < symbols.length && callPaths.length < MAX_CALL_PATHS; left++) {
    for (let right = left + 1; right < Math.min(symbols.length, 4); right++) {
      const from = symbols[left];
      const to = symbols[right];
      if (from === undefined || to === undefined) continue;
      for (const path of callPath(db, from.id, to.id, { maxPaths: 1, maxDepth: 4 })) {
        callPaths.push({
          from: from.name,
          to: to.name,
          nodes: path.nodes.map((node) => node.name),
        });
        if (callPaths.length >= MAX_CALL_PATHS) break;
      }
      if (callPaths.length >= MAX_CALL_PATHS) break;
    }
  }

  // Blast radius and affected tests only for the declarations the task names.
  const named = match.symbols.filter((symbol) => taskWords.has(symbol.name.toLowerCase()));
  const impactItems: NonNullable<RecallResult['paths']>['impact'] = [];
  const testItems: NonNullable<RecallResult['paths']>['tests'] = [];
  for (const symbol of named.slice(0, Math.max(MAX_IMPACT_SYMBOLS, MAX_TESTS_SYMBOLS))) {
    if (impactItems.length < MAX_IMPACT_SYMBOLS) {
      const report = impact(db, symbol.id, { depth: 3 });
      if (report !== null) {
        impactItems.push({
          symbol: symbol.name,
          affectedFiles: report.affectedFiles.slice(0, 10).map((file) => file.path),
          affectedTests: report.affectedTests.slice(0, 10).map((file) => file.path),
          breakingChange: report.breakingChange,
        });
      }
    }
    if (testItems.length < MAX_TESTS_SYMBOLS) {
      const tests = testsFor(db, symbol.id, { limit: DEFAULT_LIMIT });
      if (tests.items.length > 0) {
        testItems.push({
          symbol: symbol.name,
          paths: tests.items.slice(0, 10).map((test) => test.path),
        });
      }
    }
  }

  // Knowledge: entities tied to the matched symbols or to the matched files.
  const fileIds = fileIdsForPaths(db, match.files);
  const entityHits = searchEntities(db, task, 50).filter((hit) =>
    (KNOWLEDGE_TYPES as readonly string[]).includes(hit.type)
  );
  const linked = linkedEntityIds(
    db,
    entityHits.map((hit) => hit.id),
    fileIds,
    matchedIds
  );
  // First-run stores link a commit to a file only when the file row already
  // existed at git-sync time, so a one-shot index leaves those joins empty. The
  // entity's own text still names the files it touched ("files: src/x.ts"): fall
  // back to a deterministic path/stem match rather than dropping real knowledge.
  const stems = match.files.map((path) => basename(path).replace(/\.[^.]+$/, '').toLowerCase());
  for (const hit of entityHits) {
    if (linked.has(hit.id)) continue;
    const text = `${hit.name} ${hit.content}`.toLowerCase();
    const namesFile = match.files.some((path) => text.includes(path.toLowerCase()));
    const namesStem = stems.some(
      (stem) =>
        stem.length > 2 &&
        new RegExp(`(?<![a-z0-9])${stem.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![a-z0-9])`).test(
          text
        )
    );
    if (namesFile || namesStem) linked.add(hit.id);
  }
  const knowledge: RecallKnowledgeItem[] = [];
  for (const hit of entityHits) {
    if (knowledge.length >= MAX_KNOWLEDGE) break;
    if (!linked.has(hit.id)) continue;
    const related = getRelatedRecursive(db, hit.id, 1)
      .slice(0, MAX_RELATED)
      .map((entity) => ({
        id: entity.id,
        type: entity.type,
        name: entity.name,
        relationship: entity.relationship,
      }));
    knowledge.push({
      id: hit.id,
      type: hit.type,
      name: hit.name,
      summary: oneLine(hit.content),
      related,
    });
  }

  // Requirements linked to a matched symbol, in the same knowledge section.
  const requirements = matchedIds.length
    ? (db
        .prepare(
          `SELECT r.id AS id, r.title AS title, r.description AS description
             FROM requirements r
             JOIN requirement_code_links l ON l.req_id = r.id
            WHERE l.symbol_id IN (${matchedIds.map(() => '?').join(',')})
            GROUP BY r.id
            ORDER BY r.id ASC
            LIMIT ?`
        )
        .all(...matchedIds, MAX_KNOWLEDGE) as {
        id: string;
        title: string;
        description: string | null;
      }[])
    : [];
  for (const requirement of requirements) {
    if (knowledge.length >= MAX_KNOWLEDGE) break;
    knowledge.push({
      id: requirement.id,
      type: 'requirement',
      name: requirement.title,
      summary: oneLine(requirement.description ?? requirement.title),
      related: [],
    });
  }

  const result: RecallResult = {
    coverage: {
      files: match.files.length,
      symbols: symbols.length,
      decisions: knowledge.filter((item) => item.type === 'decision').length,
      bugs: knowledge.filter((item) => item.type === 'bug_fix').length,
      patterns: knowledge.filter((item) => item.type === 'pattern').length,
      requirements: knowledge.filter((item) => item.type === 'requirement').length,
      confidence,
      usedTokens: 0,
    },
    ...(symbols.length > 0 ? { symbols } : {}),
    ...(source.groups.length > 0 ? { source: source.groups } : {}),
    ...(callPaths.length + impactItems.length + testItems.length > 0
      ? { paths: { callPaths, impact: impactItems, tests: testItems } }
      : {}),
    ...(knowledge.length > 0 ? { knowledge } : {}),
    ...(belowConfidence(confidence, opts.confidenceFloor ?? 'heuristic')
      ? {
          fallback:
            confidence === 'unresolved'
              ? `No indexed evidence for "${task}". Run a native search; if the index is stale, run deepindex index.`
              : `Only ${confidence} evidence linked "${task}" to this code. Verify with a native search before relying on it.`,
        }
      : {}),
  };

  const responseTokens = (): number => {
    const { coverage, ...sections } = result;
    const { usedTokens, ...coverageRest } = coverage;
    void usedTokens;
    return tokenCost({ coverage: coverageRest, ...sections });
  };

  // Last-to-first: knowledge goes before paths, paths before source, source
  // before symbols. The coverage section always survives so the caller can see
  // what was searched even when everything else was cut.
  const dropped: Record<string, number> = {};
  if (source.missing > 0) dropped.source = source.missing;
  // A code request keeps source longer: symbols drop before the verbatim code.
  const dropOrder = opts.includeCode
    ? (['knowledge', 'paths', 'symbols', 'source'] as const)
    : (['knowledge', 'paths', 'source', 'symbols'] as const);
  for (const section of dropOrder) {
    if (responseTokens() <= budgetTokens) break;
    const value = result[section];
    if (value === undefined) continue;
    if (section === 'paths') {
      const paths = value as NonNullable<RecallResult['paths']>;
      dropped.paths =
        paths.callPaths.length + paths.impact.length + paths.tests.length;
      delete result.paths;
    } else if (section === 'source') {
      // The section may already carry unreadable-span drops; report the total.
      dropped.source = (dropped.source ?? 0) + source.groups.length;
      delete result.source;
    } else {
      dropped[section] = (value as readonly unknown[]).length;
      delete result[section];
    }
  }
  if (Object.keys(dropped).length > 0) result.coverage.dropped = dropped;
  // A code request overrides the budget for the source section: the caller asked
  // for the code, so the truthful cost is reported instead of silently dropping it.
  // The drop bookkeeping is already assigned, so the restore has to delete from it:
  // reporting a section as present and dropped at once is a contradiction.
  if (opts.includeCode && result.source === undefined && source.groups.length > 0) {
    result.source = source.groups;
    delete dropped.source;
    if (Object.keys(dropped).length === 0) delete result.coverage.dropped;
  }
  result.coverage.usedTokens = responseTokens();
  return result;
}

/**
 * Synchronous lexical recall. Same answer as `recallHybrid` when the semantic
 * layer is unavailable, and the one library callers without an embedder can use.
 */
export function recall(
  db: Database.Database,
  repoPath: string,
  task: string,
  opts: RecallOptions = {}
): RecallResult {
  return buildRecall(db, repoPath, task, opts, { symbols: [], paths: [] });
}

/** Symbols/paths surfaced by the hybrid (vector + FTS + file) pass, or none. */
async function semanticBoost(
  db: Database.Database,
  repoPath: string,
  task: string,
  opts: RecallOptions
): Promise<{ symbols: SymbolDef[]; paths: string[] }> {
  let degraded = false;
  try {
    const hits = (await hybridSearch(db, task, {
      mode: 'hybrid',
      limit: 30,
      repoPath,
      embedder: opts.embedder,
      loader: opts.loader,
      onDegrade: () => {
        degraded = true;
      },
    })) as HybridHit[];
    if (degraded) return { symbols: [], paths: [] };
    const symbolIds: number[] = [];
    const paths: string[] = [];
    for (const hit of hits) {
      if (hit.kind === 'symbol' && hit.id.startsWith('sym:')) {
        const id = Number(hit.id.slice('sym:'.length));
        if (Number.isInteger(id)) symbolIds.push(id);
        if (hit.path) paths.push(hit.path);
      } else if ((hit.kind === 'file' || hit.kind === 'module') && hit.path) {
        paths.push(hit.path);
      }
    }
    if (symbolIds.length === 0) return { symbols: [], paths: [...new Set(paths)] };
    const rows = db
      .prepare(
        `SELECT s.id, s.name, s.kind, s.start_line, s.end_line, s.start_col, s.end_col, f.path
           FROM symbols s JOIN files f ON f.id = s.file_id
          WHERE s.id IN (${symbolIds.map(() => '?').join(',')})`
      )
      .all(...symbolIds) as Array<{
      id: number;
      name: string;
      kind: string;
      start_line: number;
      end_line: number;
      start_col: number;
      end_col: number;
      path: string;
    }>;
    const byId = new Map(rows.map((row) => [row.id, row]));
    const symbols: SymbolDef[] = [];
    for (const id of symbolIds) {
      const row = byId.get(id);
      if (!row) continue;
      symbols.push({
        id: row.id,
        name: row.name,
        kind: row.kind,
        path: row.path,
        startLine: row.start_line,
        endLine: row.end_line,
        startCol: row.start_col,
        endCol: row.end_col,
        exported: true,
      });
    }
    return { symbols, paths: [...new Set(paths)] };
  } catch {
    return { symbols: [], paths: [] };
  }
}

/**
 * Recall with semantic candidates: hybrid vector+FTS+file hits lead the symbol
 * and file ranking, then the lexical pass fills in. With no vectors, a disabled
 * semantic layer or an embedder failure it returns exactly the lexical answer.
 */
export async function recallHybrid(
  db: Database.Database,
  repoPath: string,
  task: string,
  opts: RecallOptions = {}
): Promise<RecallResult> {
  const boost = await semanticBoost(db, repoPath, task, opts);
  return buildRecall(db, repoPath, task, opts, boost);
}
