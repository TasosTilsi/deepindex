// Shared symbol-row projection for the graph reads. `query.ts` and
// `analysis.ts` both join `symbols` to `files`; keeping the column list,
// row type and mapper in one place stops the two projections drifting apart.

import type { SymbolDef } from '../types.js';

export interface SymbolRow {
  id: number;
  name: string;
  kind: string;
  path: string;
  startLine: number;
  endLine: number;
  startCol: number;
  endCol: number;
  exported: number;
  docstring: string | null;
}

export const SYMBOL_COLUMNS = `s.id AS id, s.name AS name, s.kind AS kind, f.path AS path,
       s.start_line AS startLine, s.end_line AS endLine,
       s.start_col AS startCol, s.end_col AS endCol, s.exported AS exported,
       s.docstring AS docstring`;

export function mapSymbol(row: SymbolRow): SymbolDef {
  return {
    id: row.id,
    name: row.name,
    kind: row.kind,
    path: row.path,
    startLine: row.startLine,
    endLine: row.endLine,
    startCol: row.startCol,
    endCol: row.endCol,
    exported: row.exported === 1,
    docstring: row.docstring ?? '',
  };
}

/** A source span: 0-based, end rows inclusive, end columns exclusive. Columns are
 *  optional because `SymbolDef` is an additive public shape and hand-built literals may
 *  omit them; a missing column is treated as 0 (the pre-v10 line-only value). */
export interface SpanLike {
  startLine: number;
  endLine: number;
  startCol?: number;
  endCol?: number;
}

/** Whether `inner` sits inside `outer`. Rows decide across lines; columns decide only when
 *  the boundary rows are shared, which is what tells same-line siblings apart. */
export function isWithinSpan(inner: SpanLike, outer: SpanLike): boolean {
  const startsAfter =
    inner.startLine > outer.startLine ||
    (inner.startLine === outer.startLine && (inner.startCol ?? 0) >= (outer.startCol ?? 0));
  const endsBefore =
    inner.endLine < outer.endLine ||
    (inner.endLine === outer.endLine && (inner.endCol ?? 0) <= (outer.endCol ?? 0));
  return startsAfter && endsBefore;
}

/** Deterministic candidate order shared by every resolution branch. */
export function compareByPathAndId(a: SymbolDef, b: SymbolDef): number {
  if (a.path !== b.path) return a.path < b.path ? -1 : 1;
  return a.id - b.id;
}

/** Map a stored reference kind to the call-edge kind it represents. */
export function callVia(kind: string): 'call' | 'extends' | 'implements' {
  if (kind === 'extends') return 'extends';
  if (kind === 'implements') return 'implements';
  return 'call';
}
