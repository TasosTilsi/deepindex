// Phase 6: MCP tools — 13 read-only tools over the merged store (D-07/D-11).
// All logging to stderr only (never stdout — corrupts MCP protocol).

import type Database from 'better-sqlite3';
import { z } from 'zod';
import { REFERENCE_KINDS } from '../types.js';
import { searchEntities, getRelatedRecursive, type SearchHit } from '../git/search.js';
import { syncSafe } from '../git/indexer.js';
import { projectFullGraph } from '../graph/projection.js';
import { hybridSearch, type HybridHit } from '../semantic/search-hybrid.js';
import { repoRootFor } from '../graph/db.js';
import { DEFAULT_LIMIT, MAX_LIMIT } from '../graph/paging.js';
import { findSymbols, resolveTarget, symbolContext, callers, callees } from '../graph/query.js';
import { impact } from '../graph/analysis.js';
import { explain } from '../explain.js';
import { recallHybrid } from '../recall.js';
import { symbolHistory, fileHistory } from '../git/history.js';
import type {
  CallHit,
  ExplainResult,
  ImpactReport,
  Page,
  RecallResult,
  ReferenceKind,
  SymbolCommit,
  SymbolDef,
  SymbolHistory,
  UsageHit,
} from '../types.js';

/** The MCP shape for an unresolvable target. */
type McpTargetError =
  | { error: 'ambiguous'; candidates: SymbolDef[] }
  | { error: 'not found'; symbol: string | number };

/** Resolve a target, mapping failure to the MCP error envelope. */
function resolveMcpTarget(
  db: Database.Database,
  input: string | number
): { symbol: SymbolDef } | McpTargetError {
  const resolution = resolveTarget(db, input);
  if (resolution.ok) return { symbol: resolution.symbol };
  if (resolution.reason === 'ambiguous') {
    return { error: 'ambiguous', candidates: resolution.candidates };
  }
  return { error: 'not found', symbol: input };
}

// --- Tool schemas (zod) ---

export const searchKnowledgeSchema = {
  query: z.string().describe('FTS5 search terms'),
  limit: z.number().int().min(1).max(100).default(20).optional(),
};

export const getEntitySchema = {
  entity_id: z.string().describe('Entity UUID or exact name'),
};

export const getBacklinksSchema = {
  entity_id: z.string().describe('Entity UUID or exact name'),
  hops: z.number().int().min(1).max(5).default(1).optional(),
};

/** semantic_search (SRSR-02): hybrid RRF search over FTS5 + vec KNN + file
 *  retrieval. Read-only; lexical degradation is server-side (SRSR-03). */
export const semanticSearchSchema = {
  query: z.string().describe('semantic/hybrid query'),
  limit: z.number().int().min(1).max(100).default(20).optional(),
  mode: z.enum(['lexical', 'semantic', 'hybrid']).default('hybrid').optional(),
};

export const typeListSchema = {
  limit: z.number().int().min(1).max(100).default(20).optional(),
};

// --- v0.4.0 symbol intelligence schemas ---

/** Shared symbol target grammar: id, `#id`, `path:name`, `path#name`, bare name,
 *  or `Class.method` (see `resolveSymbolTarget`). */
const symbolTargetSchema = z
  .union([z.string(), z.number().int()])
  .describe('Symbol id, #id, path:name, path#name, bare name, or Class.method');

export const findSymbolSchema = {
  query: z.string().describe('Symbol name or substring to search for'),
  limit: z.number().int().min(1).max(MAX_LIMIT).default(DEFAULT_LIMIT).optional(),
  kind: z.string().optional().describe('Exact symbol kind filter (e.g. function, class)'),
};

export const findUsagesSchema = {
  symbol: symbolTargetSchema,
  kind: z.enum(REFERENCE_KINDS).optional().describe('Only return this reference kind'),
  limit: z.number().int().min(1).max(MAX_LIMIT).default(DEFAULT_LIMIT).optional(),
  offset: z.number().int().min(0).default(0).optional(),
  includeUnresolved: z
    .boolean()
    .default(false)
    .optional()
    .describe('Include same-name occurrences that resolved to no symbol'),
};

export const callGraphSchema = {
  symbol: symbolTargetSchema,
  direction: z.enum(['callers', 'callees', 'both']).default('both').optional(),
  limit: z.number().int().min(1).max(MAX_LIMIT).default(DEFAULT_LIMIT).optional(),
};

export const impactSchema = {
  symbol: symbolTargetSchema,
  depth: z.number().int().min(0).max(10).default(3).optional(),
  include_tests: z.boolean().default(true).optional(),
};

export const explainSymbolSchema = {
  symbol: symbolTargetSchema,
  budget: z.number().int().min(0).max(20_000).default(4_000).optional(),
  history: z.boolean().default(true).optional(),
  include_snippets: z.boolean().default(false).optional(),
};

/** 0.4.0 task-scoped surface: one call for "what do I need for this task?". */
export const recallSchema = {
  task: z.string().describe('Task or question to gather context for'),
  maxTokens: z.number().int().min(0).max(20_000).default(4_000).optional(),
  path: z
    .string()
    .optional()
    .describe('Only match files under this repository-relative path prefix'),
  minConfidence: z
    .enum(['exact', 'heuristic', 'unresolved'])
    .default('heuristic')
    .optional()
    .describe('Attach a fallback notice when the match is weaker than this'),
  includeCode: z
    .boolean()
    .default(false)
    .optional()
    .describe('Keep verbatim source slices when the budget is tight (code requests)'),
};

/** `history` and the standalone verb default to 50 commits; the other tools page at 20. */
const HISTORY_DEFAULT_LIMIT = 50;

export const symbolHistorySchema = {
  symbol: z
    .union([z.string(), z.number().int()])
    .optional()
    .describe('Exactly one of symbol/path: symbol id, #id, path:name, path#name, or bare name'),
  path: z
    .string()
    .optional()
    .describe('Exactly one of symbol/path: repository-relative file path'),
  limit: z.number().int().min(1).max(MAX_LIMIT).default(HISTORY_DEFAULT_LIMIT).optional(),
};

// --- Tool implementations ---

/** search_knowledge — FTS5 search across entity name+content.
 *  DI-06: sync first — long-lived MCP sessions must see commits made after
 *  serve start (syncSafe is non-fatal; stderr stays protocol-clean). */
export function searchKnowledge(db: Database.Database, args: { query: string; limit?: number }) {
  syncSafe(db, repoRootFor(db));
  const hits = searchEntities(db, args.query, args.limit ?? DEFAULT_LIMIT);
  return {
    results: hits.map((h) => ({
      id: h.id,
      name: h.name,
      type: h.type,
      content: h.content,
      source_commit: h.commitSha,
      related: h.related.map((r) => ({ id: r.id, name: r.name, type: r.type, relationship: r.relationship })),
    })),
  };
}

/** semantic_search — hybrid RRF search (D-28b). ASYNC: the embedder contract
 *  is async (ONNX inference). The embedder model resolves inside hybridSearch
 *  from the [semantic] config at the repo (D-24) — no model threading. */
export interface SemanticSearchResult {
  results: HybridHit[] | SearchHit[];
  /** The mode the caller asked for (the machine escape hatch stays). */
  mode: 'lexical' | 'semantic' | 'hybrid';
  /** True when the server answered lexically because semantic was not ready. */
  degraded: boolean;
  degraded_reason?: string;
}

export async function semanticSearch(
  db: Database.Database,
  args: { query: string; limit?: number; mode?: 'lexical' | 'semantic' | 'hybrid' }
): Promise<SemanticSearchResult> {
  syncSafe(db, repoRootFor(db));
  const mode = args.mode ?? 'hybrid';
  let degradedReason: string | undefined;
  const results = await hybridSearch(db, args.query, {
    mode,
    limit: args.limit ?? DEFAULT_LIMIT,
    repoPath: repoRootFor(db),
    onDegrade: (reason) => {
      degradedReason = reason;
    },
  });
  // Degradation is a successful result with flags — never an `error`, so the
  // MCP envelope is not isError.
  return {
    results,
    mode,
    degraded: degradedReason !== undefined,
    ...(degradedReason !== undefined ? { degraded_reason: degradedReason } : {}),
  };
}

/** get_entity — fetch by UUID first, fallback to exact name. Enriched with
 *  linked symbols + data-flow context (D-11, MCP-03). Syncs first (DI-06) —
 *  an entity from a fresh commit must be findable by name. */
export function getEntity(db: Database.Database, args: { entity_id: string }) {
  syncSafe(db, repoRootFor(db));
  const row = db
    .prepare('SELECT id, type, name, content, commit_sha, created_at, last_seen FROM entities WHERE id = ?')
    .get(args.entity_id) as EntityRow | undefined;
  const byName = row
    ? row
    : (db
        .prepare('SELECT id, type, name, content, commit_sha, created_at, last_seen FROM entities WHERE name = ?')
        .get(args.entity_id) as EntityRow | undefined);
  const result = byName ? { ...byName, ...mergedContext(db, byName.id) } : null;
  if (result) return result;

  // Issue #7: a ticket id is not an entity. deriveName() strips the conventional prefix,
  // so "fix(PROJ-123): …" becomes "null-deref" and an exact-name lookup cannot find it.
  // Requirements live in their own table keyed by the tracker key, so fall back to it.
  const req = db
    .prepare(
      'SELECT id, title, description, source, status FROM requirements WHERE UPPER(id) = UPPER(?)'
    )
    .get(args.entity_id) as
    | { id: string; title: string; description: string; source: string; status: string }
    | undefined;
  if (!req) return { error: 'entity not found', id: args.entity_id };
  // Same discriminator and field names as the entity path, so a caller can branch on `type` and
  // read `name`/`content` without special-casing requirements.
  return {
    ...req,
    type: 'requirement',
    name: req.id,
    content: req.title,
    ...requirementContext(db, req.id),
  };
}

/**
 * The ticket-to-commit link is DERIVED, not stored (issue #7): a stored table would go
 * stale the moment new commits land, and get_entity already syncs git on entry.
 * Matching is done with a word boundary so WV-12 cannot match WV-123.
 */
function requirementContext(db: Database.Database, reqId: string) {
  const statements = db
    .prepare(
      'SELECT statement, type, "order" FROM atomic_requirements WHERE req_id = ? ORDER BY "order"'
    )
    .all(reqId) as { statement: string; type: string; order: number }[];

  let entities: { id: string; type: string; name: string; content: string }[] = [];
  try {
    const candidates = db
      .prepare(
        `SELECT e.id, e.type, e.name, e.content, c.message
         FROM commits c JOIN entities e ON e.commit_sha = c.sha
         WHERE c.message LIKE '%' || ? || '%'`
      )
      .all(reqId) as { id: string; type: string; name: string; content: string; message: string }[];
    const escaped = reqId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const boundary = new RegExp(`(?<![A-Za-z0-9])${escaped}(?![0-9])`);
    entities = candidates
      .filter((row) => boundary.test(row.message))
      .map(({ id, type, name, content }) => ({ id, type, name, content }));
  } catch {
    // No git history indexed: the requirement is still a useful answer.
    entities = [];
  }

  const symbols = db
    .prepare(
      `SELECT s.id, s.name, s.kind, f.path FROM requirement_code_links l
       JOIN symbols s ON s.id = l.symbol_id JOIN files f ON f.id = s.file_id
       WHERE l.req_id = ?`
    )
    .all(reqId) as { id: number; name: string; kind: string; path: string }[];

  return { statements, entities, symbols };
}

/** get_backlinks — multi-hop traversal with cycle guard. Enriched with
 *  linked symbols + data-flow (D-11). Syncs first (DI-06). */
export function getBacklinks(db: Database.Database, args: { entity_id: string; hops?: number }) {
  syncSafe(db, repoRootFor(db));
  const row = db.prepare('SELECT id FROM entities WHERE id = ? OR name = ?').get(args.entity_id, args.entity_id) as
    | { id: string }
    | undefined;
  if (!row) return { error: 'entity not found', id: args.entity_id };
  const related = getRelatedRecursive(db, row.id, args.hops ?? 1);
  return {
    entity_id: row.id,
    hops: args.hops ?? 1,
    related: related.map((r) => ({
      id: r.id,
      name: r.name,
      type: r.type,
      relationship: r.relationship,
      context: r.context,
    })),
  };
}

/** Type-filtered entity lists. Syncs first (DI-06) — covers the
 *  get_decisions/get_bugs/get_patterns tools. */
export function listByType(db: Database.Database, type: string, limit: number) {
  syncSafe(db, repoRootFor(db));
  const rows = db
    .prepare('SELECT id, type, name, content, commit_sha FROM entities WHERE type = ? ORDER BY created_at DESC LIMIT ?')
    .all(type, limit) as EntityRow[];
  return { results: rows };
}

export function getDecisions(db: Database.Database, args: { limit?: number }) {
  return listByType(db, 'decision', args.limit ?? DEFAULT_LIMIT);
}
export function getBugs(db: Database.Database, args: { limit?: number }) {
  return listByType(db, 'bug_fix', args.limit ?? DEFAULT_LIMIT);
}
export function getPatterns(db: Database.Database, args: { limit?: number }) {
  return listByType(db, 'pattern', args.limit ?? DEFAULT_LIMIT);
}

// --- v0.4.0 symbol intelligence tools ---
// Every handler is read-only and syncs git index metadata first (DI-06), exactly
// like the existing query tools. Results are JSON-serializable and bounded by
// explicit defaults (limit 20).

/** find_symbol — ranked, bounded symbol declaration lookup. */
export function findSymbol(
  db: Database.Database,
  args: { query: string; limit?: number; kind?: string }
): { definitions: SymbolDef[] } {
  syncSafe(db, repoRootFor(db));
  return {
    definitions: findSymbols(db, args.query, {
      limit: args.limit ?? DEFAULT_LIMIT,
      kind: args.kind,
    }),
  };
}

/** find_usages — one resolved symbol plus a truthful page of its occurrences.
 *  Ambiguous and unknown targets are reported explicitly, never as an empty page. */
export function findUsages(
  db: Database.Database,
  args: {
    symbol: string | number;
    kind?: ReferenceKind;
    limit?: number;
    offset?: number;
    includeUnresolved?: boolean;
  }
):
  | { symbol: SymbolDef; usages: Page<UsageHit> }
  | { error: 'ambiguous'; candidates: SymbolDef[] }
  | { error: 'not found'; symbol: string | number } {
  syncSafe(db, repoRootFor(db));
  const context = symbolContext(db, args.symbol, {
    usageLimit: args.limit ?? DEFAULT_LIMIT,
    offset: args.offset ?? 0,
    kinds: args.kind !== undefined ? [args.kind] : undefined,
    includeUnresolved: args.includeUnresolved === true,
  });
  if (context === null) return { error: 'not found', symbol: args.symbol };
  if ('error' in context) return context;
  return { symbol: context.symbol, usages: context.usages };
}

/** call_graph — direct caller and/or callee pages for one resolved symbol.
 *  Each `CallHit` pairs the occurrence's `callSitePath`/`line` with the target
 *  symbol's definition (`symbol.path`/`symbol.name`).
 *  These are direct pages; no depth parameter is advertised or accepted. */
export function callGraph(
  db: Database.Database,
  args: {
    symbol: string | number;
    direction?: 'callers' | 'callees' | 'both';
    limit?: number;
  }
):
  | { callers?: Page<CallHit>; callees?: Page<CallHit> }
  | { error: 'ambiguous'; candidates: SymbolDef[] }
  | { error: 'not found'; symbol: string | number } {
  syncSafe(db, repoRootFor(db));
  const target = resolveMcpTarget(db, args.symbol);
  if ('error' in target) return target;

  const direction = args.direction ?? 'both';
  const limit = args.limit ?? DEFAULT_LIMIT;
  const result: { callers?: Page<CallHit>; callees?: Page<CallHit> } = {};
  if (direction === 'callers' || direction === 'both') {
    result.callers = callers(db, target.symbol.id, { limit });
  }
  if (direction === 'callees' || direction === 'both') {
    result.callees = callees(db, target.symbol.id, { limit });
  }
  return result;
}

/** impact — blast radius for one resolved symbol. */
export function impactTool(
  db: Database.Database,
  args: { symbol: string | number; depth?: number; include_tests?: boolean }
):
  | ImpactReport
  | { error: 'ambiguous'; candidates: SymbolDef[] }
  | { error: 'not found'; symbol: string | number } {
  syncSafe(db, repoRootFor(db));
  const target = resolveMcpTarget(db, args.symbol);
  if ('error' in target) return target;

  const report = impact(db, target.symbol.id, {
    depth: args.depth,
    includeTests: args.include_tests ?? true,
  });
  return report ?? { error: 'not found', symbol: args.symbol };
}

/** explain_symbol — composite answer, budgeted and history-on by default. */
export function explainSymbol(
  db: Database.Database,
  args: {
    symbol: string | number;
    budget?: number;
    history?: boolean;
    include_snippets?: boolean;
  }
):
  | ExplainResult
  | { error: 'ambiguous'; candidates: SymbolDef[] }
  | { error: 'not found'; symbol: string | number } {
  syncSafe(db, repoRootFor(db));
  const result = explain(db, repoRootFor(db), args.symbol, {
    budgetTokens: args.budget ?? 4_000,
    history: args.history ?? true,
    includeSnippets: args.include_snippets ?? false,
  });
  if (result === null) return { error: 'not found', symbol: args.symbol };
  return result;
}

/** deepindex_recall — task-scoped composite: symbols, source, paths, knowledge. */
export async function recallTool(
  db: Database.Database,
  args: {
    task: string;
    maxTokens?: number;
    path?: string;
    minConfidence?: 'exact' | 'heuristic' | 'unresolved';
    includeCode?: boolean;
  }
): Promise<RecallResult> {
  syncSafe(db, repoRootFor(db));
  // Hybrid when vectors are ready; the lexical answer otherwise, byte-identical
  // to the sync `recall` library call.
  return recallHybrid(db, repoRootFor(db), args.task, {
    budgetTokens: args.maxTokens ?? 4_000,
    path: args.path,
    confidenceFloor: args.minConfidence ?? 'heuristic',
    includeCode: args.includeCode ?? false,
  });
}

/** symbol_history — exactly one of `symbol` (timeline) or `path` (file page). */
export function symbolHistoryTool(
  db: Database.Database,
  args: { symbol?: string | number; path?: string; limit?: number }
):
  | { history: SymbolHistory }
  | { history: Page<SymbolCommit> }
  | { error: 'missing argument' }
  | { error: 'ambiguous'; candidates: SymbolDef[] }
  | { error: 'not found'; symbol: string | number } {
  syncSafe(db, repoRootFor(db));
  const hasSymbol = args.symbol !== undefined;
  const hasPath = args.path !== undefined && args.path !== '';
  if (hasSymbol === hasPath) return { error: 'missing argument' };

  const limit = args.limit ?? HISTORY_DEFAULT_LIMIT;
  if (hasPath) {
    return { history: fileHistory(db, args.path!, { limit }) };
  }

  const target = resolveMcpTarget(db, args.symbol!);
  if ('error' in target) return target;
  const history = symbolHistory(db, repoRootFor(db), target.symbol.id, { limit });
  if (history === null) return { error: 'not found', symbol: args.symbol! };
  return { history };
}

// --- Helpers ---

interface EntityRow {
  id: string;
  type: string;
  name: string;
  content: string;
  commit_sha: string | null;
  created_at: string;
  last_seen: string;
}

/** Merged-store context: linked symbols (entity_symbols) + data-flow (D-11). */
function mergedContext(db: Database.Database, entityId: string) {
  const symbols = db
    .prepare(
      `SELECT s.id, s.name, s.kind, f.path
       FROM entity_symbols es
       JOIN symbols s ON s.id = es.symbol_id
       JOIN files f ON f.id = s.file_id
       WHERE es.entity_id = ?`
    )
    .all(entityId) as { id: number; name: string; kind: string; path: string }[];
  let dataFlow: { tables: number; queries: number; services: number } | undefined;
  try {
    const g = projectFullGraph(db);
    dataFlow = { tables: g.tables.size, queries: g.queries.size, services: g.files.size };
  } catch {
    dataFlow = undefined;
  }
  return { symbols, dataFlow };
}
