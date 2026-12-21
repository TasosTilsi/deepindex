// Code-intelligence analysis over the reference graph: impact/blast radius, affected
// tests, dead exports, import cycles, hotspots, module architecture, co-change and
// similar symbols. Every function is read-only and deterministic.

import type Database from 'better-sqlite3';
import type {
  ArchitectureReport,
  CallHit,
  CoChangeHit,
  CycleReport,
  DeadSymbol,
  Hotspot,
  ImpactReport,
  Page,
  ResolutionConfidence,
  SimilarSymbol,
  SymbolDef,
  TestHit,
} from '../types.js';
import { basename } from 'node:path';
import { resolveSymbolTarget } from './query.js';
import {
  MAX_LIMIT,
  clampFloat,
  clampInt,
  emptyPage,
  normalizeLimit,
  normalizeOffset,
} from './paging.js';
import {
  SYMBOL_COLUMNS,
  callVia,
  compareByPathAndId,
  mapSymbol,
  type SymbolRow,
} from './symbol-rows.js';
import { CALL_REFERENCE_KINDS, weakerConfidence } from './taxonomy.js';

function stripFinalExtension(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(0, dot) : name;
}

/** A file is a test by the conventions the index already recognises. */
function isTestPath(path: string): boolean {
  const lower = path.toLowerCase();
  const parts = lower.split('/');
  if (parts.some((part) => part === 'tests' || part === '__tests__')) return true;

  const base = parts[parts.length - 1] ?? '';
  if (base.includes('.test.') || base.includes('.spec.')) return true;
  if (base.startsWith('test_')) return true;

  const stem = stripFinalExtension(base);
  return stem.endsWith('_test') || stem.endsWith('.test') || stem.endsWith('.spec');
}

/** The stem used for `helper.test.ts` ↔ `helper.ts` convention matching. */
function conventionStem(path: string): string {
  let stem = stripFinalExtension(basename(path));
  if (stem.endsWith('.test') || stem.endsWith('.spec')) {
    stem = stem.slice(0, stem.lastIndexOf('.'));
  }
  if (stem.startsWith('test_')) stem = stem.slice('test_'.length);
  if (stem.endsWith('_test')) stem = stem.slice(0, -'_test'.length);
  return stem;
}

function fileStem(path: string): string {
  return stripFinalExtension(basename(path));
}

/**
 * Module key shared by impact's cross-module classification and architecture's
 * rollups: the first two directory segments, or `.` for a root file. `src/lib/x.ts`
 * and `src/app/y.ts` are therefore different modules even though both sit under `src`.
 */
function moduleKey(path: string): string {
  const dirs = path.split('/').slice(0, -1);
  if (dirs.length === 0) return '.';
  return dirs.slice(0, 2).join('/');
}

interface DirectCallerRow extends SymbolRow {
  line: number;
  refKind: string;
  confidence: string;
}

function directCallers(
  db: Database.Database,
  symbol: SymbolDef
): { callers: CallHit[]; total: number } {
  const placeholders = CALL_REFERENCE_KINDS.map(() => '?').join(', ');
  const rows = db
    .prepare(
      `SELECT r.start_line AS line, r.kind AS refKind, r.confidence AS confidence,
              ${SYMBOL_COLUMNS}
         FROM symbol_refs r
         JOIN symbols s ON s.id = r.from_symbol_id
         JOIN files f ON f.id = s.file_id
        WHERE r.target_symbol_id = ?
          AND r.from_symbol_id IS NOT NULL
          AND r.from_symbol_id != r.target_symbol_id
          AND r.kind IN (${placeholders})
        ORDER BY f.path ASC, r.start_line ASC, r.start_col ASC, r.id ASC`
    )
    .all(symbol.id, ...CALL_REFERENCE_KINDS) as DirectCallerRow[];

  // One hit per caller symbol: several occurrences in one caller are the same blast
  // radius, and the first row is the deterministic representative.
  const seen = new Set<number>();
  const callers: CallHit[] = [];
  for (const row of rows) {
    if (seen.has(row.id)) continue;
    seen.add(row.id);
    callers.push({
      symbol: mapSymbol(row),
      callSitePath: row.path,
      line: row.line,
      confidence: row.confidence as ResolutionConfidence,
      via: callVia(row.refKind),
    });
  }
  // Deterministic order is already established; callers are capped only at the
  // report boundary so affected-file totals can still count every caller.
  return { callers, total: callers.length };
}

const DEFAULT_IMPACT_DEPTH = 3;
const MAX_IMPACT_DEPTH = 10;

function normalizeDepth(depth: number | undefined): number {
  return clampInt(depth, DEFAULT_IMPACT_DEPTH, MAX_IMPACT_DEPTH);
}

/** Reverse resolved-import adjacency (`target file id → importing file ids`), deduped. */
function loadReverseImports(db: Database.Database): Map<number, number[]> {
  const rows = db
    .prepare(
      `SELECT file_id AS source, resolved_file_id AS target
         FROM imports
        WHERE resolved = 1
          AND resolved_file_id IS NOT NULL
        ORDER BY file_id ASC, id ASC`
    )
    .all() as { source: number; target: number }[];

  const reverse = new Map<number, number[]>();
  for (const row of rows) {
    let sources = reverse.get(row.target);
    if (sources === undefined) {
      sources = [];
      reverse.set(row.target, sources);
    }
    if (!sources.includes(row.source)) sources.push(row.source);
  }
  return reverse;
}

/** Batch symbol lookups for one BFS depth layer (one query, not one per node). */
function selectSymbolsByIds(
  db: Database.Database,
  ids: number[]
): Map<number, SymbolDef> {
  const byId = new Map<number, SymbolDef>();
  if (ids.length === 0) return byId;
  const placeholders = ids.map(() => '?').join(', ');
  const rows = db
    .prepare(
      `SELECT ${SYMBOL_COLUMNS}
         FROM symbols s
         JOIN files f ON f.id = s.file_id
        WHERE s.id IN (${placeholders})`
    )
    .all(...ids) as SymbolRow[];
  for (const row of rows) byId.set(row.id, mapSymbol(row));
  return byId;
}

/**
 * Incoming breadth-first walk over call-like `symbol_refs` (not `edges`): refs carry
 * the resolution confidence needed for the weakest-link report. Callers of one BFS
 * frontier are queried in one batch (through `idx_refs_target`), symbols are fetched
 * one batch per depth layer, and the seen set makes cycles terminate.
 */
function transitiveCallers(
  db: Database.Database,
  start: SymbolDef,
  depth: number
): {
  total: number;
  byDepth: { depth: number; symbols: SymbolDef[] }[];
  omitted: number;
  confidence: ResolutionConfidence;
  /** Every discovered caller symbol, uncapped, in deterministic depth order. */
  allSymbols: SymbolDef[];
} {
  const kindPlaceholders = CALL_REFERENCE_KINDS.map(() => '?').join(', ');

  const byDepth: { depth: number; symbols: SymbolDef[] }[] = [];
  const seen = new Set<number>([start.id]);
  let weakest: string = 'exact';
  let frontier: number[] = [start.id];

  for (let level = 1; level <= depth; level++) {
    const placeholders = frontier.map(() => '?').join(', ');
    const refRows = db
      .prepare(
        `SELECT target_symbol_id AS target, from_symbol_id AS source,
                confidence
           FROM symbol_refs
          WHERE target_symbol_id IN (${placeholders})
            AND from_symbol_id IS NOT NULL
            AND from_symbol_id != target_symbol_id
            AND kind IN (${kindPlaceholders})
          ORDER BY target_symbol_id ASC, from_symbol_id ASC, id ASC`
      )
      .all(...frontier, ...CALL_REFERENCE_KINDS) as {
      target: number;
      source: number;
      confidence: string;
    }[];

    // target symbol id → (caller symbol id → weakest confidence on that link).
    const incoming = new Map<number, Map<number, string>>();
    for (const row of refRows) {
      let bySource = incoming.get(row.target);
      if (bySource === undefined) {
        bySource = new Map();
        incoming.set(row.target, bySource);
      }
      const previous = bySource.get(row.source);
      bySource.set(
        row.source,
        previous === undefined ? row.confidence : weakerConfidence(previous, row.confidence)
      );
    }

    // One entry per newly discovered caller, carrying the weakest link that reached it.
    const next = new Map<number, string>();
    for (const target of frontier) {
      const bySource = incoming.get(target);
      if (bySource === undefined) continue;
      for (const source of [...bySource.keys()].sort((a, b) => a - b)) {
        if (seen.has(source)) continue;
        const confidence = bySource.get(source)!;
        const previous = next.get(source);
        next.set(
          source,
          previous === undefined
            ? confidence
            : weakerConfidence(previous, confidence)
        );
      }
    }
    if (next.size === 0) break;

    for (const confidence of next.values()) {
      weakest = weakerConfidence(weakest, confidence);
    }

    const byId = selectSymbolsByIds(db, [...next.keys()]);
    const symbols = [...byId.values()].sort(compareByPathAndId);
    for (const id of next.keys()) seen.add(id);
    if (symbols.length > 0) byDepth.push({ depth: level, symbols });
    frontier = [...next.keys()];
  }

  // The walk is bounded by depth, but a wide fan-out must still not produce an
  // unbounded report. Keep the first 200 symbols in depth order (deterministic
  // within each bucket) and drop any bucket left empty by the cap.
  const flattened = byDepth.flatMap((group) => group.symbols);
  const kept = flattened.slice(0, MAX_LIMIT);
  const cappedByDepth: { depth: number; symbols: SymbolDef[] }[] = [];
  let consumed = 0;
  for (const group of byDepth) {
    if (consumed >= kept.length) break;
    const take = Math.min(group.symbols.length, kept.length - consumed);
    if (take > 0) {
      cappedByDepth.push({ depth: group.depth, symbols: group.symbols.slice(0, take) });
    }
    consumed += take;
  }

  // Distinct callers discovered within the traversed depth, before the cap.
  const total = seen.size - 1;
  return {
    total,
    byDepth: cappedByDepth,
    omitted: total - kept.length,
    confidence: weakest === 'exact' ? 'exact' : 'heuristic',
    allSymbols: flattened,
  };
}

/** Importer paths for the symbol's file, resolved through the preloaded reverse map. */
function importerPaths(
  db: Database.Database,
  reverseImports: Map<number, number[]>,
  targetPath: string
): string[] {
  const file = db
    .prepare('SELECT id FROM files WHERE path = ?')
    .get(targetPath) as { id: number } | undefined;
  if (file === undefined) return [];

  const importerIds = reverseImports.get(file.id) ?? [];
  if (importerIds.length === 0) return [];
  const placeholders = importerIds.map(() => '?').join(', ');
  const rows = db
    .prepare(
      `SELECT path FROM files
        WHERE id IN (${placeholders})
        ORDER BY path ASC`
    )
    .all(...importerIds) as { path: string }[];
  return rows.map((row) => row.path);
}

export interface ImpactOptions {
  /** Transitive caller depth. Defaults to 3, clamped to 10. */
  depth?: number;
  /** Include `affectedTests`. Defaults to true. */
  includeTests?: boolean;
}

/**
 * Blast-radius report for one symbol: direct and transitive callers, affected files
 * and tests, and the fixed breaking-change classification. Ambiguous or unknown
 * targets return `null`.
 */
export function impact(
  db: Database.Database,
  target: string | number,
  opts: ImpactOptions = {}
): ImpactReport | null {
  const resolution = resolveSymbolTarget(db, target);
  if (resolution.kind !== 'symbol') return null;
  const symbol = resolution.symbol;

  const { callers, total: directCallersTotal } = directCallers(db, symbol);
  const transitive = transitiveCallers(db, symbol, normalizeDepth(opts.depth));

  const affected = new Map<string, 'caller' | 'importer'>();
  for (const caller of callers) affected.set(caller.symbol.path, 'caller');
  for (const caller of transitive.allSymbols) affected.set(caller.path, 'caller');
  const reverseImports = loadReverseImports(db);
  for (const path of importerPaths(db, reverseImports, symbol.path)) {
    if (!affected.has(path)) affected.set(path, 'importer');
  }
  // A popular symbol must not produce an unbounded report; totals stay truthful.
  const sortedAffectedFiles = [...affected.entries()]
    .map(([path, reason]) => ({ path, reason }))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const affectedFilesTotal = sortedAffectedFiles.length;
  const affectedFiles = sortedAffectedFiles.slice(0, MAX_LIMIT);

  // Classification must see every caller, not just the first 200 returned: a cross-module
  // caller beyond the cap still makes a breaking change `likely`.
  const symbolModule = moduleKey(symbol.path);
  const callerSymbols: SymbolDef[] = [
    ...callers.map((caller) => caller.symbol),
    ...transitive.allSymbols,
  ];
  const crossModule = callerSymbols.some(
    (caller) => moduleKey(caller.path) !== symbolModule
  );

  const exportedSurface = symbol.exported;
  const breakingChange = !exportedSurface
    ? 'unlikely'
    : crossModule
      ? 'likely'
      : 'possible';

  // Weakest link in the chain: the direct refs plus every edge the BFS traversed.
  const confidence: ResolutionConfidence =
    transitive.confidence === 'heuristic' ||
    callers.some((caller) => caller.confidence !== 'exact')
      ? 'heuristic'
      : 'exact';

  const affectedTestsPage =
    opts.includeTests === false
      ? { total: 0, items: [] as { path: string; reason: string }[] }
      : testsFor(db, symbol.id, { limit: MAX_LIMIT, reverseImports });

  return {
    symbol,
    directCallers: callers.slice(0, MAX_LIMIT),
    directCallersTotal,
    transitiveCallers: {
      total: transitive.total,
      byDepth: transitive.byDepth,
      omitted: transitive.omitted,
    },
    affectedFiles,
    affectedFilesTotal,
    affectedTests: affectedTestsPage.items,
    affectedTestsTotal: affectedTestsPage.total,
    exportedSurface,
    crossModule,
    breakingChange,
    confidence,
  };
}

export interface TestsForOptions {
  /** Maximum test files to return. Defaults to 20, clamped to 200. */
  limit?: number;
  /** Test files to skip. Defaults to 0. */
  offset?: number;
  /** Pre-loaded reverse import adjacency, when the caller already has one. */
  reverseImports?: Map<number, number[]>;
}

/**
 * Test files relevant to a symbol.
 *
 * A convention test (`*.test.*`, `*.spec.*`, `test_*`, `*_test.*`, `__tests__/`,
 * `tests/`) is `reachable` when it has a resolved call occurrence of the symbol or
 * reaches the symbol's file through at most three resolved imports. A test whose
 * stem matches the symbol's file stem is listed as `convention` even without
 * reachability. Unrelated test files are never listed. A hit that is both reachable
 * and convention reports `'reachable'` (the frozen type carries one reason string).
 */
export function testsFor(
  db: Database.Database,
  target: string | number,
  opts: TestsForOptions = {}
): Page<TestHit> {
  const resolution = resolveSymbolTarget(db, target);
  if (resolution.kind !== 'symbol') return emptyPage();
  const symbol = resolution.symbol;

  const symbolFile = db
    .prepare('SELECT id FROM files WHERE path = ?')
    .get(symbol.path) as { id: number } | undefined;

  const files = db
    .prepare('SELECT id, path FROM files ORDER BY path ASC, id ASC')
    .all() as { id: number; path: string }[];
  const testFiles = files.filter((file) => isTestPath(file.path));
  if (testFiles.length === 0 || symbolFile === undefined) return emptyPage();

  const refFiles = new Set(
    (
      db
        .prepare(
          `SELECT DISTINCT file_id AS id
             FROM symbol_refs
            WHERE target_symbol_id = ?
              AND kind IN (${CALL_REFERENCE_KINDS.map(() => '?').join(', ')})`
        )
        .all(symbol.id, ...CALL_REFERENCE_KINDS) as { id: number }[]
    ).map((row) => row.id)
  );

  // Reverse import reachability from the symbol's file, up to three hops. The
  // adjacency is loaded once and walked in memory, not queried per frontier node.
  const reverseImports = opts.reverseImports ?? loadReverseImports(db);
  const importReachable = new Set<number>();
  let frontier = new Set<number>([symbolFile.id]);
  for (let hop = 0; hop < 3 && frontier.size > 0; hop++) {
    const next = new Set<number>();
    for (const id of frontier) {
      for (const source of reverseImports.get(id) ?? []) {
        if (source === symbolFile.id || importReachable.has(source)) continue;
        importReachable.add(source);
        next.add(source);
      }
    }
    frontier = next;
  }

  const symbolStem = fileStem(symbol.path);
  const hits: TestHit[] = [];
  for (const file of testFiles) {
    if (refFiles.has(file.id) || importReachable.has(file.id)) {
      hits.push({ path: file.path, reason: 'reachable' });
    } else if (conventionStem(file.path) === symbolStem) {
      hits.push({ path: file.path, reason: 'convention' });
    }
  }
  hits.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

  const limit = normalizeLimit(opts.limit);
  const offset = normalizeOffset(opts.offset);
  const items = hits.slice(offset, offset + limit);
  return { total: hits.length, items, omitted: hits.length - items.length };
}

// ---------------------------------------------------------------------------
// Dead exports and import cycles.

const ENTRY_FILE_STEMS = new Set(['main', 'index', 'cli', 'app', 'server']);

/** Route/handler conventions mark entry surfaces, not dead code. */
function isEntryName(name: string): boolean {
  const lower = name.toLowerCase();
  return lower.includes('route') || lower.includes('handler');
}

/** The first dot segment: `index.d.ts` → `index`. */
function firstDotSegment(name: string): string {
  const dot = name.indexOf('.');
  return dot === -1 ? name : name.slice(0, dot);
}

function isEntryFile(path: string): boolean {
  const lower = path.toLowerCase();
  const base = basename(lower);
  return (
    ENTRY_FILE_STEMS.has(firstDotSegment(base)) ||
    base.includes('route') ||
    base.includes('handler') ||
    lower
      .split('/')
      .some((segment) => segment === 'routes' || segment === 'handlers')
  );
}

export interface DeadCodeOptions {
  /** Maximum dead symbols returned. Defaults to 20, clamped to 200. */
  limit?: number;
  /** Dead symbols to skip. Defaults to 0. */
  offset?: number;
}

/**
 * Exported symbols with no resolved incoming references whose file *is* imported by
 * another file. Files with no importers at all are entry surfaces and are excluded,
 * as are entry-point files (including `index.d.ts` stems and `routes/`/`handlers/`
 * directories) and route/handler names. Dynamic/reflective usage is invisible to
 * this analysis, and re-export-only barrels can cause false positives: a symbol
 * consumed through a barrel may have no direct resolved reference of its own.
 *
 * One `DeadSymbol` is returned per qualifying symbol, so `limit`/`offset` bound the
 * response and `total` counts dead symbols.
 */
export function deadCode(
  db: Database.Database,
  opts: DeadCodeOptions = {}
): Page<DeadSymbol> {
  // Precomputed membership sets replace correlated EXISTS subqueries per symbol.
  const referenced = new Set(
    (
      db
        .prepare(
          `SELECT DISTINCT target_symbol_id AS id
             FROM symbol_refs
            WHERE target_symbol_id IS NOT NULL
              AND (from_symbol_id IS NULL OR from_symbol_id != target_symbol_id)`
        )
        .all() as { id: number }[]
    ).map((row) => row.id)
  );
  const importedFiles = new Set(
    (
      db
        .prepare(
          `SELECT DISTINCT resolved_file_id AS id
             FROM imports
            WHERE resolved = 1
              AND resolved_file_id IS NOT NULL`
        )
        .all() as { id: number }[]
    ).map((row) => row.id)
  );

  const rows = db
    .prepare(
      `SELECT ${SYMBOL_COLUMNS}, s.file_id AS fileId
         FROM symbols s
         JOIN files f ON f.id = s.file_id
        WHERE s.exported = 1
        ORDER BY f.path ASC, s.id ASC`
    )
    .all() as (SymbolRow & { fileId: number })[];

  const dead = rows.filter(
    (row) =>
      !referenced.has(row.id) &&
      importedFiles.has(row.fileId) &&
      !isEntryFile(row.path) &&
      !isEntryName(row.name)
  );

  const limit = normalizeLimit(opts.limit);
  const offset = normalizeOffset(opts.offset);
  const items = dead.slice(offset, offset + limit).map((row) => ({
    symbols: [mapSymbol(row)],
    reason: 'exported symbol with no resolved incoming references',
  }));
  return { total: dead.length, items, omitted: dead.length - items.length };
}

export interface FindCyclesOptions {
  /** Maximum cycles returned. Defaults to 20, clamped to 200. */
  limit?: number;
  /** Cycles to skip after canonical sorting. Defaults to 0. */
  offset?: number;
}

/**
 * Import cycles as Tarjan strongly-connected components over resolved file imports.
 * Components with more than one file, or a single self-importing file, are cycles.
 * Each cycle is canonicalised by sorting its paths, and cycles are ordered by that
 * sorted path list.
 */
function collectCycles(db: Database.Database): CycleReport[] {
  const files = db
    .prepare('SELECT id, path FROM files ORDER BY id ASC')
    .all() as { id: number; path: string }[];
  if (files.length === 0) return [];

  const pathById = new Map<number, string>();
  const adjacency = new Map<number, number[]>();
  for (const file of files) {
    pathById.set(file.id, file.path);
    adjacency.set(file.id, []);
  }

  const importRows = db
    .prepare(
      `SELECT DISTINCT file_id AS source, resolved_file_id AS target
         FROM imports
        WHERE resolved = 1
          AND resolved_file_id IS NOT NULL`
    )
    .all() as { source: number; target: number }[];
  for (const row of importRows) {
    const neighbors = adjacency.get(row.source);
    if (neighbors === undefined || !pathById.has(row.target)) continue;
    if (!neighbors.includes(row.target)) neighbors.push(row.target);
  }
  for (const neighbors of adjacency.values()) neighbors.sort((a, b) => a - b);

  let nextIndex = 0;
  const indices = new Map<number, number>();
  const lowLinks = new Map<number, number>();
  const stack: number[] = [];
  const onStack = new Set<number>();
  const components: number[][] = [];

  function strongConnect(node: number): void {
    indices.set(node, nextIndex);
    lowLinks.set(node, nextIndex);
    nextIndex++;
    stack.push(node);
    onStack.add(node);

    for (const neighbor of adjacency.get(node) ?? []) {
      if (!indices.has(neighbor)) {
        strongConnect(neighbor);
        lowLinks.set(
          node,
          Math.min(lowLinks.get(node)!, lowLinks.get(neighbor)!)
        );
      } else if (onStack.has(neighbor)) {
        lowLinks.set(
          node,
          Math.min(lowLinks.get(node)!, indices.get(neighbor)!)
        );
      }
    }

    if (lowLinks.get(node) === indices.get(node)) {
      const component: number[] = [];
      for (;;) {
        const member = stack.pop();
        if (member === undefined) break;
        onStack.delete(member);
        component.push(member);
        if (member === node) break;
      }
      components.push(component);
    }
  }

  for (const file of files) {
    if (!indices.has(file.id)) strongConnect(file.id);
  }

  const cycles: CycleReport[] = [];
  for (const component of components) {
    const only = component.length === 1 ? component[0] : undefined;
    const selfLoop =
      only !== undefined && (adjacency.get(only) ?? []).includes(only);
    if (component.length === 1 && !selfLoop) continue;

    const paths = component
      .map((id) => pathById.get(id))
      .filter((path): path is string => path !== undefined)
      .sort();
    cycles.push({ files: paths, kind: 'import' });
  }

  cycles.sort((a, b) => {
    const left = a.files.join('\u0000');
    const right = b.files.join('\u0000');
    return left < right ? -1 : left > right ? 1 : 0;
  });
  return cycles;
}

/** Cycles plus the true total before paging, so callers can say "showing X of Y".
 *  `limit` bounds the page, not the total list: slicing the full sorted list
 *  lets `offset` page past the 200-cycle boundary instead of losing cycles. */
export function findCyclesPage(
  db: Database.Database,
  opts: FindCyclesOptions = {}
): { cycles: CycleReport[]; total: number } {
  const cycles = collectCycles(db);
  const limit = normalizeLimit(opts.limit);
  const offset = normalizeOffset(opts.offset);
  return { cycles: cycles.slice(offset, offset + limit), total: cycles.length };
}

/** Array-returning form kept for existing callers. */
export function findCycles(
  db: Database.Database,
  opts: FindCyclesOptions = {}
): CycleReport[] {
  return findCyclesPage(db, opts).cycles;
}

// ---------------------------------------------------------------------------
// Hotspots, module architecture and co-change.

export interface ListOptions {
  /** Maximum rows returned. Defaults to 20, clamped to 200. */
  limit?: number;
  /** Rows skipped. Defaults to 0. */
  offset?: number;
}

interface HotspotRow extends SymbolRow {
  fanIn: number;
  complexity: number;
  churn: number;
}

/** `score = fanIn * complexity * (1 + churn)` — the ranking used by every hotspot reader. */
const HOTSPOT_SCORE =
  '(COALESCE(fan.fan_in, 0) * COALESCE(s.complexity, 0) * (1 + COALESCE(churn.churn, 0)))';

/** Symbol rows joined to their fan-in and churn aggregates. */
const HOTSPOT_JOINS = `FROM symbols s
         JOIN files f ON f.id = s.file_id
         LEFT JOIN (
           SELECT to_symbol_id AS id, COUNT(*) AS fan_in
             FROM edges
            GROUP BY to_symbol_id
         ) fan ON fan.id = s.id
         LEFT JOIN (
           SELECT file_id AS id, COUNT(*) AS churn
             FROM commit_files
            GROUP BY file_id
         ) churn ON churn.id = s.file_id`;

/**
 * Ranked complexity/risk hotspots.
 *
 * `score = fanIn * complexity * (1 + churn)`, where `fanIn` counts incoming symbol
 * edges (all kinds), `complexity` is the stored symbol complexity and `churn` counts
 * commits touching the symbol's file. Ordered by score desc, then path, then id.
 */
export function hotspots(
  db: Database.Database,
  opts: ListOptions = {}
): Page<Hotspot> {
  const total = (
    db.prepare('SELECT COUNT(*) AS total FROM symbols').get() as { total: number }
  ).total;

  const rows = db
    .prepare(
      `SELECT ${SYMBOL_COLUMNS},
              COALESCE(fan.fan_in, 0) AS fanIn,
              COALESCE(s.complexity, 0) AS complexity,
              COALESCE(churn.churn, 0) AS churn
         ${HOTSPOT_JOINS}
        ORDER BY ${HOTSPOT_SCORE} DESC,
                 f.path ASC, s.id ASC
        LIMIT ? OFFSET ?`
    )
    .all(normalizeLimit(opts.limit), normalizeOffset(opts.offset)) as HotspotRow[];

  const items = rows.map((row) => ({
    symbol: mapSymbol(row),
    score: row.fanIn * row.complexity * (1 + row.churn),
    fanIn: row.fanIn,
    complexity: row.complexity,
    churn: row.churn,
  }));
  return { total, items, omitted: total - items.length };
}

/**
 * One symbol's 1-based position in the hotspot ranking (and its score), computed in
 * a single pass. `explain` used to walk the ranked pages 200 rows at a time to decide
 * whether a symbol was in the top decile; this ranks once instead.
 */
export function hotspotRank(
  db: Database.Database,
  symbolId: number
): { rank: number; score: number } | null {
  const row = db
    .prepare(
      `SELECT rank, score FROM (
         SELECT s.id AS id, ${HOTSPOT_SCORE} AS score,
                ROW_NUMBER() OVER (
                  ORDER BY ${HOTSPOT_SCORE} DESC, f.path ASC, s.id ASC
                ) AS rank
           ${HOTSPOT_JOINS}
       )
       WHERE id = ?`
    )
    .get(symbolId) as { rank: number; score: number } | undefined;
  return row ?? null;
}

export interface ArchitectureOptions {
  /** Maximum entries per category (files, modules, entry points). Defaults to 200. */
  limit?: number;
}

const DEFAULT_ARCHITECTURE_LIMIT = 200;

function normalizeArchitectureLimit(limit: number | undefined): number {
  return clampInt(limit, DEFAULT_ARCHITECTURE_LIMIT, MAX_LIMIT);
}

/**
 * File dependency edges, per-module rollups and entry points.
 *
 * Files are the source side of resolved imports with their (deduped, sorted) target
 * paths. Modules group files by their first two directory segments (`.` for root
 * files); each module reports its file count and distinct outgoing/incoming import
 * edges. Entry points are exported symbols in conventional entry files or in files
 * that nothing imports. `limit` applies per category.
 */
export function architecture(
  db: Database.Database,
  opts: ArchitectureOptions = {}
): ArchitectureReport {
  const limit = normalizeArchitectureLimit(opts.limit);

  const edgeRows = db
    .prepare(
      `SELECT f.path AS source, target.path AS target
         FROM imports i
         JOIN files f ON f.id = i.file_id
         JOIN files target ON target.id = i.resolved_file_id
        WHERE i.resolved = 1
          AND i.resolved_file_id IS NOT NULL
        ORDER BY f.path ASC, target.path ASC`
    )
    .all() as { source: string; target: string }[];

  const fileImports = new Map<string, Set<string>>();
  for (const row of edgeRows) {
    let targets = fileImports.get(row.source);
    if (targets === undefined) {
      targets = new Set();
      fileImports.set(row.source, targets);
    }
    targets.add(row.target);
  }
  const files = [...fileImports.entries()]
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .slice(0, limit)
    .map(([path, targets]) => ({ path, imports: [...targets].sort() }));

  const allFiles = db
    .prepare('SELECT path FROM files ORDER BY path ASC')
    .all() as { path: string }[];
  const moduleFileCounts = new Map<string, number>();
  for (const file of allFiles) {
    const name = moduleKey(file.path);
    moduleFileCounts.set(name, (moduleFileCounts.get(name) ?? 0) + 1);
  }

  const outgoing = new Map<string, Set<string>>();
  const incoming = new Map<string, Set<string>>();
  for (const row of edgeRows) {
    const sourceModule = moduleKey(row.source);
    const targetModule = moduleKey(row.target);
    const edgeKey = `${row.source}\u0000${row.target}`;

    let out = outgoing.get(sourceModule);
    if (out === undefined) {
      out = new Set();
      outgoing.set(sourceModule, out);
    }
    out.add(edgeKey);

    let inc = incoming.get(targetModule);
    if (inc === undefined) {
      inc = new Set();
      incoming.set(targetModule, inc);
    }
    inc.add(edgeKey);
  }

  const modules = [...moduleFileCounts.keys()]
    .sort()
    .slice(0, limit)
    .map((name) => ({
      name,
      files: moduleFileCounts.get(name)!,
      outgoing: outgoing.get(name)?.size ?? 0,
      incoming: incoming.get(name)?.size ?? 0,
    }));

  const importedFiles = new Set(edgeRows.map((row) => row.target));
  const entryRows = db
    .prepare(
      `SELECT ${SYMBOL_COLUMNS}
         FROM symbols s
         JOIN files f ON f.id = s.file_id
        WHERE s.exported = 1
        ORDER BY f.path ASC, s.id ASC`
    )
    .all() as SymbolRow[];
  const entryPoints = entryRows
    .filter(
      (row) =>
        !isTestPath(row.path) &&
        (isEntryFile(row.path) || !importedFiles.has(row.path))
    )
    .slice(0, limit)
    .map(mapSymbol);

  return { files, entryPoints, modules };
}

export interface CoChangeOptions {
  /** Minimum shared commits. Defaults to 3. */
  minCount?: number;
  /** Maximum rows returned. Defaults to 20, clamped to 200. */
  limit?: number;
  /** Rows skipped. Defaults to 0. */
  offset?: number;
}

const DEFAULT_MIN_COUNT = 3;

function normalizeMinCount(minCount: number | undefined): number {
  return clampInt(minCount, DEFAULT_MIN_COUNT, Number.POSITIVE_INFINITY);
}

/**
 * Files that change together with the queried file, by shared commit.
 *
 * `count` is the number of commits touching both files and `support` is
 * `count / commitsTouchingInput`. Results need at least `minCount` shared commits
 * (default 3) and are ordered by count desc, then path asc.
 */
export function coChange(
  db: Database.Database,
  path: string,
  opts: CoChangeOptions = {}
): Page<CoChangeHit> {
  const file = db
    .prepare('SELECT id FROM files WHERE path = ?')
    .get(path) as { id: number } | undefined;
  if (file === undefined) return emptyPage();

  const commitsTouchingInput = (
    db
      .prepare('SELECT COUNT(*) AS total FROM commit_files WHERE file_id = ?')
      .get(file.id) as { total: number }
  ).total;

  const rows = db
    .prepare(
      `SELECT f.path AS path, COUNT(*) AS count
         FROM commit_files self
         JOIN commit_files other
           ON other.commit_sha = self.commit_sha
          AND other.file_id != self.file_id
         JOIN files f ON f.id = other.file_id
        WHERE self.file_id = ?
        GROUP BY other.file_id
       HAVING COUNT(*) >= ?
        ORDER BY count DESC, f.path ASC`
    )
    .all(file.id, normalizeMinCount(opts.minCount)) as {
    path: string;
    count: number;
  }[];

  const total = rows.length;
  const items = rows
    .slice(normalizeOffset(opts.offset), normalizeOffset(opts.offset) + normalizeLimit(opts.limit))
    .map((row) => ({
      path: row.path,
      count: row.count,
      support: commitsTouchingInput === 0 ? 0 : row.count / commitsTouchingInput,
    }));
  return { total, items, omitted: total - items.length };
}

// ---------------------------------------------------------------------------
// Similar symbols (SimHash fingerprints).

export interface SimilarSymbolsOptions {
  /** Minimum similarity. Defaults to 0.7; negative/invalid values fall back. */
  threshold?: number;
  /** Maximum rows returned. Defaults to 20, clamped to 200. */
  limit?: number;
  /** Rows skipped. Defaults to 0. */
  offset?: number;
}

const DEFAULT_SIMILARITY_THRESHOLD = 0.7;
const HASH_BITS = 64;

function normalizeThreshold(threshold: number | undefined): number {
  return clampFloat(threshold, DEFAULT_SIMILARITY_THRESHOLD, 1);
}

function parseHash(hash: string): bigint | null {
  const normalized = hash.trim().toLowerCase().replace(/^0x/, '');
  // A SimHash is exactly 64 bits; shorter or longer values are malformed and skipped.
  if (!/^[0-9a-f]{16}$/.test(normalized)) return null;
  return BigInt(`0x${normalized}`);
}

function hamming64(left: bigint, right: bigint): number {
  let bits = left ^ right;
  let distance = 0;
  while (bits > 0n) {
    distance += Number(bits & 1n);
    bits >>= 1n;
  }
  return distance;
}

/**
 * Symbols whose stored 64-bit SimHash fingerprint is similar to the target's.
 *
 * `similarity = 1 - hamming64(a, b) / 64`; the target is always excluded, the
 * default threshold is 0.7 and results are ordered by similarity desc, then path
 * and id. Ambiguous, unknown or fingerprint-less targets return an empty page.
 */
export function similarSymbols(
  db: Database.Database,
  target: string | number,
  opts: SimilarSymbolsOptions = {}
): Page<SimilarSymbol> {
  const resolution = resolveSymbolTarget(db, target);
  if (resolution.kind !== 'symbol') return emptyPage();

  const targetRow = db
    .prepare('SELECT hash FROM symbol_fingerprints WHERE symbol_id = ?')
    .get(resolution.symbol.id) as { hash: string } | undefined;
  if (targetRow === undefined) return emptyPage();
  const targetHash = parseHash(targetRow.hash);
  if (targetHash === null) return emptyPage();

  // Rank on the narrow fingerprint rows (id, hash, path): the page only needs the
  // full symbol rows for the symbols it actually returns.
  const rows = db
    .prepare(
      `SELECT sf.symbol_id AS id, sf.hash AS hash, f.path AS path
         FROM symbol_fingerprints sf
         JOIN symbols s ON s.id = sf.symbol_id
         JOIN files f ON f.id = s.file_id
        WHERE sf.symbol_id != ?
        ORDER BY sf.symbol_id ASC`
    )
    .all(resolution.symbol.id) as { id: number; hash: string; path: string }[];

  const threshold = normalizeThreshold(opts.threshold);
  const hits: { id: number; path: string; similarity: number }[] = [];
  for (const row of rows) {
    const hash = parseHash(row.hash);
    if (hash === null) continue;
    const similarity = 1 - hamming64(targetHash, hash) / HASH_BITS;
    if (similarity >= threshold) hits.push({ id: row.id, path: row.path, similarity });
  }

  hits.sort((a, b) => {
    if (a.similarity !== b.similarity) return b.similarity - a.similarity;
    if (a.path !== b.path) return a.path < b.path ? -1 : 1;
    return a.id - b.id;
  });

  const total = hits.length;
  const offset = normalizeOffset(opts.offset);
  const page = hits.slice(offset, offset + normalizeLimit(opts.limit));
  const byId = selectSymbolsByIds(db, page.map((hit) => hit.id));
  const items: SimilarSymbol[] = page.map((hit) => ({
    symbol: byId.get(hit.id)!,
    similarity: hit.similarity,
  }));
  return { total, items, omitted: total - items.length };
}
