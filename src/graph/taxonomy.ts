// Shared graph vocabulary. Reference-kind sets and confidence ranking were
// previously re-declared in query, analysis, explain and the command layer;
// one owner keeps them from diverging.

import type { ReferenceKind, ResolutionConfidence } from '../types.js';

/** Kinds that can contain member symbols (methods, fields, nested declarations). */
export const NESTED_TYPE_KINDS: ReadonlySet<string> = new Set([
  'class',
  'interface',
  'type',
  'enum',
  'struct',
  'trait',
  'record',
  /** Rust `impl` blocks contain methods outside the struct's own span. */
  'impl',
  /** TypeScript `namespace`/`module`: members are direct members of the container. */
  'namespace',
]);

/**
 * Symbol kinds that exist only as internal member containers: they back member lookup
 * but are never a user-facing definition. Rust's `impl` block is the case today — the
 * struct/enum it implements remains the type a reader names.
 */
export const INTERNAL_SYMBOL_KINDS: ReadonlySet<string> = new Set(['impl']);

/** Reference kinds that form call-graph edges (callers/callees/impact). */
export const CALL_REFERENCE_KINDS: readonly ReferenceKind[] = [
  'call',
  'new',
  'jsx',
  'extends',
  'implements',
];

/** `edges.kind` values that form the symbol call graph (call-path traversal and rebuild). */
export const CALL_PATH_EDGE_KINDS = ['calls', 'extends', 'implements'] as const;

/**
 * Reference kinds `usages --calls-only` keeps. Deliberately narrower than the
 * call-graph set: inheritance occurrences are not call sites.
 */
export const CALL_OCCURRENCE_KINDS: readonly ReferenceKind[] = ['call', 'new', 'jsx'];

const CONFIDENCE_RANK: Record<ResolutionConfidence, number> = {
  exact: 3,
  heuristic: 2,
  unresolved: 1,
};

/** The weaker of two confidence labels (exact > heuristic > unresolved). */
export function weakerConfidence(left: string, right: string): string {
  const rank = (value: string): number =>
    CONFIDENCE_RANK[value as ResolutionConfidence] ?? 0;
  return rank(left) <= rank(right) ? left : right;
}

/** Whether `value` is weaker than `floor` (exact > heuristic > unresolved). */
export function belowConfidence(value: string, floor: ResolutionConfidence): boolean {
  return (CONFIDENCE_RANK[value as ResolutionConfidence] ?? 0) < CONFIDENCE_RANK[floor];
}

/** Weakest link across a list of evidence confidences. */
export function weakestConfidence(
  confidences: readonly ResolutionConfidence[]
): ResolutionConfidence {
  let weakest: ResolutionConfidence = 'exact';
  for (const confidence of confidences) {
    if (CONFIDENCE_RANK[confidence] < CONFIDENCE_RANK[weakest]) weakest = confidence;
  }
  return weakest;
}
