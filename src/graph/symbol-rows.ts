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
  exported: number;
  docstring: string | null;
}

export const SYMBOL_COLUMNS = `s.id AS id, s.name AS name, s.kind AS kind, f.path AS path,
       s.start_line AS startLine, s.end_line AS endLine, s.exported AS exported,
       s.docstring AS docstring`;

export function mapSymbol(row: SymbolRow): SymbolDef {
  return {
    id: row.id,
    name: row.name,
    kind: row.kind,
    path: row.path,
    startLine: row.startLine,
    endLine: row.endLine,
    exported: row.exported === 1,
    docstring: row.docstring ?? '',
  };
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
