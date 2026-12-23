import type Database from 'better-sqlite3';
import type {
  CallHit,
  Page,
  ReferenceKind,
  ResolutionConfidence,
  SymbolContext,
  SymbolDef,
  TargetResolution,
  UsageHit,
} from '../types.js';
import { MAX_LIMIT, clampInt, emptyPage, normalizeLimit, normalizeOffset, pageOf } from './paging.js';
import {
  SYMBOL_COLUMNS,
  callVia,
  compareByPathAndId,
  isWithinSpan,
  mapSymbol,
  type SymbolRow,
} from './symbol-rows.js';
import {
  CALL_PATH_EDGE_KINDS,
  CALL_REFERENCE_KINDS,
  INTERNAL_SYMBOL_KINDS,
  NESTED_TYPE_KINDS,
} from './taxonomy.js';

/**
 * User-facing symbol queries hide internal containers (Rust `impl`). Member lookup still
 * sees them through `NESTED_TYPE_KINDS`, so `Service.run` keeps working.
 */
const NON_USER_FACING_KIND_SQL = `s.kind NOT IN (${[...INTERNAL_SYMBOL_KINDS]
  .map((kind) => `'${kind.replace(/'/g, "''")}'`)
  .join(', ')})`;

export interface FindSymbolsOptions {
  /** Maximum rows to return. Defaults to 20, clamped to 200. */
  limit?: number;
  /** Rows to skip before returning results. Defaults to 0. */
  offset?: number;
  /** Exact symbol kind filter (e.g. `function`, `class`). */
  kind?: string;
  /** When true, only exported symbols are returned. */
  exportedOnly?: boolean;
  /** Only symbols whose file path starts with this prefix. */
  pathPrefix?: string;
}

/** Escape LIKE metacharacters so user input matches literally under `ESCAPE '\'`. */
export function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

/**
 * Ranked, paged lookup of symbol declarations by name.
 *
 * Matches an exact (case-insensitive) name or a substring, ranking exact
 * matches first, then exported symbols, then shorter names. Ordering is fully
 * deterministic: `(exact desc, exported desc, length(name), path, id)`.
 */
export function findSymbols(
  db: Database.Database,
  query: string,
  opts: FindSymbolsOptions = {}
): SymbolDef[] {
  const trimmed = query.trim();
  if (trimmed === '') return [];

  const conditions = [
    "(LOWER(s.name) = LOWER(?) OR LOWER(s.name) LIKE ? ESCAPE '\\')",
    NON_USER_FACING_KIND_SQL,
  ];
  // Bind order mirrors placeholder appearance:
  //   WHERE exact, WHERE substring, [kind], [exported], [pathPrefix],
  //   ORDER BY exact, LIMIT, OFFSET.
  const params: Array<string | number> = [
    trimmed,
    `%${escapeLike(trimmed.toLowerCase())}%`,
  ];

  if (opts.kind !== undefined) {
    conditions.push('s.kind = ?');
    params.push(opts.kind);
  }
  if (opts.exportedOnly) {
    conditions.push('s.exported = 1');
  }
  if (opts.pathPrefix !== undefined) {
    conditions.push("f.path LIKE ? ESCAPE '\\'");
    params.push(`${escapeLike(opts.pathPrefix)}%`);
  }

  params.push(trimmed);
  params.push(normalizeLimit(opts.limit));
  params.push(normalizeOffset(opts.offset));

  const rows = db
    .prepare(
      `SELECT ${SYMBOL_COLUMNS}
         FROM symbols s
         JOIN files f ON f.id = s.file_id
        WHERE (${conditions.join(' AND ')})
        ORDER BY (LOWER(s.name) = LOWER(?)) DESC,
                 s.exported DESC,
                 LENGTH(s.name) ASC,
                 f.path ASC,
                 s.id ASC
        LIMIT ? OFFSET ?`
    )
    .all(...params) as SymbolRow[];

  return rows.map(mapSymbol);
}

// ---------------------------------------------------------------------------
// v0.4.0 code-intelligence read API: target resolution, symbol context,
// callers and callees. Every function here is read-only and deterministic.
// ---------------------------------------------------------------------------

export interface SymbolContextOptions {
  /** Usages returned. Defaults to 20, clamped to 200. */
  usageLimit?: number;
  /** Callers returned. Defaults to 20, clamped to 200. */
  callerLimit?: number;
  /** Callees returned. Defaults to 20, clamped to 200. */
  calleeLimit?: number;
  /** Rows skipped in each section independently. Defaults to 0. */
  offset?: number;
  /** Usage kinds to include; all kinds when omitted. */
  kinds?: ReferenceKind[];
  /** Include same-name occurrences that resolved to no symbol. Defaults to false. */
  includeUnresolved?: boolean;
}

export interface CallPageOptions {
  /** Rows returned. Defaults to 20, clamped to 200. */
  limit?: number;
  /** Rows skipped. Defaults to 0. */
  offset?: number;
}

function selectSymbols(
  db: Database.Database,
  where: string,
  params: Array<string | number>
): SymbolDef[] {
  const rows = db
    .prepare(
      `SELECT ${SYMBOL_COLUMNS}
         FROM symbols s
         JOIN files f ON f.id = s.file_id
        WHERE ${where}
        ORDER BY f.path ASC, s.id ASC`
    )
    .all(...params) as SymbolRow[];
  return rows.map(mapSymbol);
}

function getSymbolById(db: Database.Database, id: number): SymbolDef | null {
  const row = db
    .prepare(
      `SELECT ${SYMBOL_COLUMNS}
         FROM symbols s
         JOIN files f ON f.id = s.file_id
        WHERE s.id = ?`
    )
    .get(id) as SymbolRow | undefined;
  return row ? mapSymbol(row) : null;
}

/** Bare-name grammar: exact case first, then case-insensitive; never pick between matches. */
function resolveBareName(db: Database.Database, name: string): TargetResolution {
  let rows = selectSymbols(db, `s.name = ? AND ${NON_USER_FACING_KIND_SQL}`, [name]);
  if (rows.length === 0) {
    rows = selectSymbols(db, `LOWER(s.name) = LOWER(?) AND ${NON_USER_FACING_KIND_SQL}`, [
      name,
    ]);
  }
  if (rows.length === 0) return { kind: 'not-found' };
  if (rows.length === 1) return { kind: 'symbol', symbol: rows[0]! };
  return { kind: 'ambiguous', candidates: rows };
}

/** Path-qualified grammar: exact path and exact name; ambiguity is reported, not resolved. */
function resolvePathQualified(
  db: Database.Database,
  path: string,
  name: string
): TargetResolution {
  const rows = selectSymbols(db, `f.path = ? AND s.name = ? AND ${NON_USER_FACING_KIND_SQL}`, [
    path,
    name,
  ]);
  if (rows.length === 0) return { kind: 'not-found' };
  if (rows.length === 1) return { kind: 'symbol', symbol: rows[0]! };
  return { kind: 'ambiguous', candidates: rows };
}

/** `Class.method`: a method whose span sits inside a class/type of that name. */
function resolveNestedMethod(
  db: Database.Database,
  className: string,
  methodName: string
): TargetResolution {
  const nestedKinds = [...NESTED_TYPE_KINDS];
  const placeholders = nestedKinds.map(() => '?').join(', ');
  let types = selectSymbols(db, `s.name = ? AND s.kind IN (${placeholders})`, [
    className,
    ...nestedKinds,
  ]);
  if (types.length === 0) {
    types = selectSymbols(db, `LOWER(s.name) = LOWER(?) AND s.kind IN (${placeholders})`, [
      className,
      ...nestedKinds,
    ]);
  }
  if (types.length === 0) return { kind: 'not-found' };

  // Two matching classes may be in the same file; dedupe before deciding ambiguity.
  const candidates = new Map<number, SymbolDef>();
  for (const type of types) {
    // The SQL line bounds are a cheap prefilter; columns then decide the boundary rows so
    // two sibling classes declared on one line do not each claim the other's methods.
    const methods = selectSymbols(
      db,
      'f.path = ? AND s.name = ? AND s.start_line >= ? AND s.end_line <= ? AND s.id != ?',
      [type.path, methodName, type.startLine, type.endLine, type.id]
    ).filter((method) => isWithinSpan(method, type));
    // A method is a direct member of `type` only when no other stored symbol strictly
    // contains it inside the type. That covers a declared nested type (`Inner.run`), a
    // class expression (`x = class Inner {…}`, now its own symbol) and a Java anonymous
    // class, whose methods sit inside the enclosing method's span.
    const containers = selectSymbols(db, 'f.path = ? AND s.id != ?', [type.path, type.id]).filter(
      (other) => isWithinSpan(other, type)
    );
    for (const method of methods) {
      const owned = containers.some(
        (other) =>
          other.id !== method.id &&
          isWithinSpan(method, other) &&
          (other.startLine < method.startLine ||
            (other.startLine === method.startLine && (other.startCol ?? 0) < (method.startCol ?? 0)) ||
            other.endLine > method.endLine ||
            (other.endLine === method.endLine && (other.endCol ?? 0) > (method.endCol ?? 0)))
      );
      if (owned) continue;
      candidates.set(method.id, method);
    }
  }

  const matches = [...candidates.values()].sort(compareByPathAndId);
  if (matches.length === 0) return { kind: 'not-found' };
  if (matches.length === 1) return { kind: 'symbol', symbol: matches[0]! };
  return { kind: 'ambiguous', candidates: matches };
}

/**
 * Shared target grammar for every symbol-facing surface:
 *   `123` / `#123`             → symbol id;
 *   `path/to/file.ts:name`     → path-qualified (split on the last `:` or `#`);
 *   `path/to/file.ts#name`     → path-qualified;
 *   `name`                     → exact name, then case-insensitive;
 *   `Class.method`             → a method nested inside a class/type span;
 *                              → else a bare name (Elixir's `App.Web` module).
 *
 * Ambiguity always returns `ambiguous` with candidates; no surface silently picks one.
 */
export function resolveSymbolTarget(
  db: Database.Database,
  input: string | number
): TargetResolution {
  if (typeof input === 'number') {
    if (!Number.isInteger(input)) return { kind: 'not-found' };
    const symbol = getSymbolById(db, input);
    return symbol ? { kind: 'symbol', symbol } : { kind: 'not-found' };
  }

  const raw = input.trim();
  if (raw === '') return { kind: 'not-found' };

  // Numeric targets are ids before anything else; `#123` is the explicit form.
  const idMatch = /^#?(\d+)$/.exec(raw);
  if (idMatch) {
    const symbol = getSymbolById(db, Number(idMatch[1]));
    return symbol ? { kind: 'symbol', symbol } : { kind: 'not-found' };
  }

  // Path-qualified targets split on the LAST `:` or `#`, so a name may itself contain
  // the other separator.
  const separator = Math.max(raw.lastIndexOf(':'), raw.lastIndexOf('#'));
  if (separator > 0) {
    const path = raw.slice(0, separator);
    const name = raw.slice(separator + 1);
    if (path !== '' && name !== '') {
      const resolved = resolvePathQualified(db, path, name);
      // A target that looks path-qualified may still be a literal symbol name; try the
      // bare-name grammar before reporting not-found.
      return resolved.kind === 'not-found' ? resolveBareName(db, raw) : resolved;
    }
    return { kind: 'not-found' };
  }
  if (separator === 0) {
    // A leading separator is not a valid target (`#name` is not an id).
    return { kind: 'not-found' };
  }

  // `Class.method`: exactly one dot and no path separator. A path never reaches here
  // because path-qualified inputs contain `:`/`#`; a bare dotted path such as `a.ts`
  // simply resolves as a nested method and reports not-found.
  const dot = raw.indexOf('.');
  if (
    dot > 0 &&
    dot === raw.lastIndexOf('.') &&
    !raw.includes('/') &&
    !raw.includes('\\')
  ) {
    const nested = resolveNestedMethod(db, raw.slice(0, dot), raw.slice(dot + 1));
    if (nested.kind !== 'not-found') return nested;
  }

  // Elixir names a module with a dot (`App.Web`), which the nested-method grammar above
  // cannot find. Bare-name resolution accepts the dotted name when the class lookup fails.
  return resolveBareName(db, raw);
}

/** Resolve-or-reason envelope shared by every string-target surface. */
export type ResolveTargetResult =
  | { ok: true; symbol: SymbolDef }
  | { ok: false; reason: 'ambiguous'; candidates: SymbolDef[] }
  | { ok: false; reason: 'not found' };

/** {@link resolveSymbolTarget} in the ok/reason shape each surface maps to its own. */
export function resolveTarget(
  db: Database.Database,
  input: string | number
): ResolveTargetResult {
  const resolution = resolveSymbolTarget(db, input);
  if (resolution.kind === 'symbol') return { ok: true, symbol: resolution.symbol };
  if (resolution.kind === 'ambiguous') {
    return { ok: false, reason: 'ambiguous', candidates: resolution.candidates };
  }
  return { ok: false, reason: 'not found' };
}

function normalizeKinds(
  column: string,
  kinds: readonly ReferenceKind[] | undefined
): { sql: string; params: string[] } {
  if (kinds === undefined) return { sql: '', params: [] };
  // An explicit empty list matches nothing rather than silently disabling the filter.
  if (kinds.length === 0) return { sql: ' AND 0', params: [] };
  return {
    sql: ` AND ${column} IN (${kinds.map(() => '?').join(', ')})`,
    params: [...kinds],
  };
}

interface UsageSqlRow {
  refId: number;
  path: string;
  line: number;
  col: number;
  kind: string;
  receiver: string | null;
  confidence: string;
  enclosingId: number | null;
  enclosingName: string | null;
  enclosingKind: string | null;
  enclosingPath: string | null;
  enclosingStartLine: number | null;
  enclosingEndLine: number | null;
  enclosingStartCol: number | null;
  enclosingEndCol: number | null;
  enclosingExported: number | null;
  enclosingDocstring: string | null;
}

function mapUsage(row: UsageSqlRow): UsageHit {
  const hit: UsageHit = {
    path: row.path,
    line: row.line,
    col: row.col,
    kind: row.kind as ReferenceKind,
    confidence: row.confidence as ResolutionConfidence,
  };
  if (row.receiver !== null) hit.receiver = row.receiver;
  if (
    row.enclosingId !== null &&
    row.enclosingName !== null &&
    row.enclosingKind !== null &&
    row.enclosingPath !== null &&
    row.enclosingStartLine !== null &&
    row.enclosingEndLine !== null &&
    row.enclosingStartCol !== null &&
    row.enclosingEndCol !== null &&
    row.enclosingExported !== null
  ) {
    hit.enclosing = {
      id: row.enclosingId,
      name: row.enclosingName,
      kind: row.enclosingKind,
      path: row.enclosingPath,
      startLine: row.enclosingStartLine,
      endLine: row.enclosingEndLine,
      startCol: row.enclosingStartCol,
      endCol: row.enclosingEndCol,
      exported: row.enclosingExported === 1,
      docstring: row.enclosingDocstring ?? '',
    };
  }
  return hit;
}

interface CallSqlRow extends SymbolRow {
  refId: number;
  callSitePath: string;
  line: number;
  col: number;
  refKind: string;
  confidence: string;
}

function mapCall(row: CallSqlRow): CallHit {
  return {
    symbol: mapSymbol(row),
    callSitePath: row.callSitePath,
    line: row.line,
    confidence: row.confidence as ResolutionConfidence,
    via: callVia(row.refKind),
  };
}

function queryUsages(
  db: Database.Database,
  symbol: SymbolDef,
  opts: {
    limit: number;
    offset: number;
    kinds?: ReferenceKind[];
    includeUnresolved: boolean;
  }
): Page<UsageHit> {
  const includeUnresolved = opts.includeUnresolved;
  const where = includeUnresolved
    ? '(r.target_symbol_id = ? OR (r.target_symbol_id IS NULL AND r.name = ?))'
    : 'r.target_symbol_id = ?';
  const whereParams: Array<string | number> = includeUnresolved
    ? [symbol.id, symbol.name]
    : [symbol.id];
  const kinds = normalizeKinds('r.kind', opts.kinds);
  const params = [...whereParams, ...kinds.params];

  const total = (
    db
      .prepare(`SELECT COUNT(*) AS total FROM symbol_refs r WHERE ${where}${kinds.sql}`)
      .get(...params) as { total: number }
  ).total;

  const rows = db
    .prepare(
      `SELECT r.id AS refId, f.path AS path, r.start_line AS line, r.start_col AS col,
              r.kind AS kind, r.receiver AS receiver, r.confidence AS confidence,
              es.id AS enclosingId, es.name AS enclosingName, es.kind AS enclosingKind,
              ef.path AS enclosingPath, es.start_line AS enclosingStartLine,
              es.end_line AS enclosingEndLine, es.start_col AS enclosingStartCol,
              es.end_col AS enclosingEndCol, es.exported AS enclosingExported,
              es.docstring AS enclosingDocstring
         FROM symbol_refs r
         JOIN files f ON f.id = r.file_id
         LEFT JOIN symbols es ON es.id = r.from_symbol_id
         LEFT JOIN files ef ON ef.id = es.file_id
        WHERE ${where}${kinds.sql}
        ORDER BY f.path ASC, r.start_line ASC, r.start_col ASC, r.id ASC
        LIMIT ? OFFSET ?`
    )
    .all(...params, opts.limit, opts.offset) as UsageSqlRow[];

  const items = rows.map(mapUsage);
  return pageOf(total, items);
}

interface CallEdgeOptions {
  /** Page size; omit for every row. */
  limit?: number;
  offset?: number;
  /** Keep one hit per caller symbol. `total` then counts distinct callers, not occurrences. */
  dedupe?: boolean;
}

/**
 * Direct call edges in one direction. Callers project the calling symbol and its file as
 * the call site; callees project the occurrence's own file, since the reference may sit
 * anywhere. Both order deterministically; only the caller side sorts by call-site path.
 */
export function callEdgePage(
  db: Database.Database,
  symbol: SymbolDef,
  direction: 'callers' | 'callees',
  opts: CallEdgeOptions = {}
): Page<CallHit> {
  const isCallers = direction === 'callers';
  const kindPlaceholders = CALL_REFERENCE_KINDS.map(() => '?').join(', ');
  const where = isCallers
    ? `r.target_symbol_id = ? AND r.kind IN (${kindPlaceholders})
                 AND r.from_symbol_id != r.target_symbol_id`
    : `r.from_symbol_id = ? AND r.target_symbol_id IS NOT NULL
                   AND r.kind IN (${kindPlaceholders})`;
  const params: Array<string | number> = [symbol.id, ...CALL_REFERENCE_KINDS];
  const joinSymbol = isCallers ? 'r.from_symbol_id' : 'r.target_symbol_id';
  const callSitePath = isCallers ? 'f.path' : 'rf.path';
  const callSiteJoin = isCallers ? '' : 'JOIN files rf ON rf.id = r.file_id';
  const orderBy = isCallers
    ? 'f.path ASC, r.start_line ASC, r.start_col ASC, r.id ASC'
    : 'r.start_line ASC, r.start_col ASC, r.id ASC';

  let total = 0;
  if (!opts.dedupe) {
    total = (
      db
        .prepare(
          `SELECT COUNT(*) AS total
             FROM symbol_refs r
             JOIN symbols s ON s.id = ${joinSymbol}
            WHERE ${where}`
        )
        .get(...params) as { total: number }
    ).total;
  }

  const paged = opts.limit !== undefined;
  const rows = db
    .prepare(
      `SELECT r.id AS refId, r.start_line AS line, r.start_col AS col,
              ${callSitePath} AS callSitePath, r.kind AS refKind, r.confidence AS confidence,
              ${SYMBOL_COLUMNS}
         FROM symbol_refs r
         JOIN symbols s ON s.id = ${joinSymbol}
         JOIN files f ON f.id = s.file_id
         ${callSiteJoin}
        WHERE ${where}
        ORDER BY ${orderBy}
        ${paged ? 'LIMIT ? OFFSET ?' : ''}`
    )
    .all(...params, ...(paged ? [opts.limit!, opts.offset ?? 0] : [])) as CallSqlRow[];

  const items = rows.map(mapCall);
  if (!opts.dedupe) return pageOf(total, items);

  // One hit per caller symbol: several occurrences in one caller are the same blast radius,
  // and the first row is the deterministic representative.
  const seen = new Set<number>();
  const distinct: CallHit[] = [];
  for (const hit of items) {
    if (seen.has(hit.symbol.id)) continue;
    seen.add(hit.symbol.id);
    distinct.push(hit);
  }
  return pageOf(distinct.length, distinct);
}

/**
 * Resolve one target and return its definitions, usages, callers and callees.
 *
 * Definitions are every symbol with the target's exact name in any file, capped at 200
 * (ordered by path then id) with the true count in `definitionsTotal`. Usages are the
 * resolved occurrences targeting it, plus (optionally) same-name unresolved occurrences.
 * Callers/callees walk the resolved call/construction/inheritance occurrences in each
 * direction. Each section is paged independently and reports a truthful total.
 */
export function symbolContext(
  db: Database.Database,
  target: string | number,
  opts: SymbolContextOptions = {}
): SymbolContext | { error: 'ambiguous'; candidates: SymbolDef[] } | null {
  const resolution = resolveSymbolTarget(db, target);
  if (resolution.kind === 'ambiguous') {
    return { error: 'ambiguous', candidates: resolution.candidates };
  }
  if (resolution.kind === 'not-found') return null;

  const symbol = resolution.symbol;
  const offset = normalizeOffset(opts.offset);
  const definitions = selectSymbols(db, `s.name = ? AND ${NON_USER_FACING_KIND_SQL}`, [
    symbol.name,
  ]);

  return {
    symbol,
    definitions: definitions.slice(0, MAX_LIMIT),
    definitionsTotal: definitions.length,
    usages: queryUsages(db, symbol, {
      limit: normalizeLimit(opts.usageLimit),
      offset,
      kinds: opts.kinds,
      includeUnresolved: opts.includeUnresolved === true,
    }),
    callers: callEdgePage(db, symbol, 'callers', {
      limit: normalizeLimit(opts.callerLimit),
      offset,
    }),
    callees: callEdgePage(db, symbol, 'callees', {
      limit: normalizeLimit(opts.calleeLimit),
      offset,
    }),
  };
}

/** Callers of a target. Not-found and ambiguous targets return an empty page; surfaces
 *  use `resolveSymbolTarget` when they need to explain the failure. */
export function callers(
  db: Database.Database,
  target: string | number,
  opts: CallPageOptions = {}
): Page<CallHit> {
  const resolution = resolveSymbolTarget(db, target);
  if (resolution.kind !== 'symbol') return emptyPage();
  return callEdgePage(db, resolution.symbol, 'callers', {
    limit: normalizeLimit(opts.limit),
    offset: normalizeOffset(opts.offset),
  });
}

/** Callees of a target. Not-found and ambiguous targets return an empty page. */
export function callees(
  db: Database.Database,
  target: string | number,
  opts: CallPageOptions = {}
): Page<CallHit> {
  const resolution = resolveSymbolTarget(db, target);
  if (resolution.kind !== 'symbol') return emptyPage();
  return callEdgePage(db, resolution.symbol, 'callees', {
    limit: normalizeLimit(opts.limit),
    offset: normalizeOffset(opts.offset),
  });
}

const DEFAULT_MAX_DEPTH = 5;
const MAX_MAX_DEPTH = 10;
const DEFAULT_MAX_PATHS = 10;
const MAX_MAX_PATHS = 50;

export interface CallPathOptions {
  /** Maximum number of edges in a path. Defaults to 5, clamped to 10. */
  maxDepth?: number;
  /** Maximum number of paths returned. Defaults to 10, clamped to 50. */
  maxPaths?: number;
}

/**
 * Every simple call path from `from` to `to`, as node lists.
 *
 * Traverses `edges` of kind `calls`/`extends`/`implements`, never revisiting a node within
 * one path (so cycles terminate), and visits neighbours in ascending symbol-id order. Both
 * endpoints resolve through `resolveSymbolTarget`; ambiguous or unknown endpoints return no
 * paths. Depth is counted in edges, so a direct edge is a 2-node path at depth 1.
 */
export function callPath(
  db: Database.Database,
  from: string | number,
  to: string | number,
  opts: CallPathOptions = {}
): { nodes: SymbolDef[] }[] {
  const fromResolution = resolveSymbolTarget(db, from);
  const toResolution = resolveSymbolTarget(db, to);
  if (fromResolution.kind !== 'symbol' || toResolution.kind !== 'symbol') return [];

  const start = fromResolution.symbol;
  const goal = toResolution.symbol;
  if (start.id === goal.id) return [];

  const maxDepth = clampInt(opts.maxDepth, DEFAULT_MAX_DEPTH, MAX_MAX_DEPTH);
  const maxPaths = clampInt(opts.maxPaths, DEFAULT_MAX_PATHS, MAX_MAX_PATHS);
  if (maxDepth === 0 || maxPaths === 0) return [];

  // DISTINCT: one ordered pair can carry several traversable kinds (for example a
  // class both extending and constructing the same target), and would otherwise be
  // visited twice and emit the identical path twice.
  const neighborStmt = db.prepare(
    `SELECT DISTINCT to_symbol_id AS id
       FROM edges
      WHERE from_symbol_id = ?
        AND kind IN (${CALL_PATH_EDGE_KINDS.map(() => '?').join(', ')})
      ORDER BY to_symbol_id ASC`
  );

  const symbols = new Map<number, SymbolDef>([
    [start.id, start],
    [goal.id, goal],
  ]);
  function requireSymbol(id: number): SymbolDef | null {
    const cached = symbols.get(id);
    if (cached) return cached;
    const symbol = getSymbolById(db, id);
    if (symbol) symbols.set(id, symbol);
    return symbol;
  }

  const paths: { nodes: SymbolDef[] }[] = [];
  const path: SymbolDef[] = [start];
  const visited = new Set<number>([start.id]);

  function visit(current: SymbolDef, depth: number): void {
    if (paths.length >= maxPaths || depth >= maxDepth) return;
    const neighbors = neighborStmt.all(
      current.id,
      ...CALL_PATH_EDGE_KINDS
    ) as { id: number }[];
    for (const neighbor of neighbors) {
      if (paths.length >= maxPaths) return;
      if (visited.has(neighbor.id)) continue;
      const next = requireSymbol(neighbor.id);
      if (next === null) continue;
      visited.add(neighbor.id);
      path.push(next);
      if (neighbor.id === goal.id) {
        paths.push({ nodes: [...path] });
      } else {
        visit(next, depth + 1);
      }
      path.pop();
      visited.delete(neighbor.id);
    }
  }

  visit(start, 0);
  return paths;
}
