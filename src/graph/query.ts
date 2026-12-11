import type Database from 'better-sqlite3';
import type { SymbolDef } from '../types.js';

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

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 200;

/** Escape LIKE metacharacters so user input matches literally under `ESCAPE '\'`. */
function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

function normalizeLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit) || limit < 0) {
    return DEFAULT_LIMIT;
  }
  return Math.min(Math.floor(limit), MAX_LIMIT);
}

function normalizeOffset(offset: number | undefined): number {
  if (offset === undefined || !Number.isFinite(offset) || offset < 0) {
    return 0;
  }
  return Math.floor(offset);
}

interface SymbolRow {
  id: number;
  name: string;
  kind: string;
  path: string;
  startLine: number;
  endLine: number;
  exported: number;
  docstring: string;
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
      `SELECT s.id AS id, s.name AS name, s.kind AS kind, f.path AS path,
              s.start_line AS startLine, s.end_line AS endLine,
              s.exported AS exported, s.docstring AS docstring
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

  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    kind: row.kind,
    path: row.path,
    startLine: row.startLine,
    endLine: row.endLine,
    exported: row.exported === 1,
    docstring: row.docstring,
  }));
}
