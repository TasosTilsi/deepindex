/**
 * Shared line-span index for attributing an occurrence to its innermost enclosing
 * declaration. Both the reference extractor and the binding collector build the same
 * map once per file; lookups then cost O(candidates on one line) instead of O(symbols).
 */

/** The span and declaration-name position of an indexable item. */
export interface SpanLineItem {
  startLine: number;
  endLine: number;
  /** 1-based line of the declaration's name token. */
  nameLine: number;
  /** 0-based column of the declaration's name token. */
  nameStartCol: number;
}

/** One indexed item, carrying the values the tie-break rules compare. */
export interface SpanLineCandidate<T> {
  /** Position of the item in the array passed to `buildSpanLineIndex`. */
  index: number;
  item: T;
  span: number;
  nameLine: number;
  nameStartCol: number;
}

/** Line -> every item whose span covers that line. */
export type SpanLineIndex<T> = Array<SpanLineCandidate<T>[] | undefined>;

/** Build the per-file index once. Empty when `items` is empty. */
export function buildSpanLineIndex<T extends SpanLineItem>(items: readonly T[]): SpanLineIndex<T> {
  let maxLine = -1;
  for (const item of items) if (item.endLine > maxLine) maxLine = item.endLine;
  if (maxLine < 0) return [];

  const byLine: SpanLineIndex<T> = new Array(maxLine + 1);
  for (let index = 0; index < items.length; index++) {
    const item = items[index]!;
    const candidate: SpanLineCandidate<T> = {
      index,
      item,
      span: item.endLine - item.startLine,
      nameLine: item.nameLine,
      nameStartCol: item.nameStartCol,
    };
    const start = Math.max(0, item.startLine);
    const end = Math.min(maxLine, item.endLine);
    for (let line = start; line <= end; line++) {
      const list = byLine[line];
      if (list) list.push(candidate);
      else byLine[line] = [candidate];
    }
  }
  return byLine;
}

/** An occurrence position: 1-based line, 0-based column. */
export interface SpanRef {
  line: number;
  col: number;
}

/**
 * Innermost item whose span covers `ref`. Smallest line span wins; a span tie prefers
 * the item whose name sits latest at or before `ref` (several declarations on one row
 * do not capture each other), then the rightmost name. A reference preceding every
 * candidate name (a decorator/annotation) falls back to the tightest span. `exclude`
 * skips candidates such as the declaration being resolved.
 */
export function innermostContaining<T extends SpanLineItem>(
  index: ReadonlyArray<SpanLineCandidate<T>[] | undefined>,
  ref: SpanRef,
  exclude?: (candidate: SpanLineCandidate<T>) => boolean
): SpanLineCandidate<T> | null {
  const row = ref.line - 1;
  if (row < 0 || row >= index.length) return null;
  const candidates = index[row];
  if (!candidates || candidates.length === 0) return null;

  let best: SpanLineCandidate<T> | undefined;
  for (const candidate of candidates) {
    if (exclude?.(candidate)) continue;
    if (!namePrecedes(candidate, ref)) continue;
    if (isInnermost(candidate, best)) best = candidate;
  }
  if (!best) {
    for (const candidate of candidates) {
      if (exclude?.(candidate)) continue;
      if (isInnermost(candidate, best)) best = candidate;
    }
  }
  return best ?? null;
}

function namePrecedes<T>(candidate: SpanLineCandidate<T>, ref: SpanRef): boolean {
  return (
    candidate.nameLine < ref.line ||
    (candidate.nameLine === ref.line && candidate.nameStartCol <= ref.col)
  );
}

function isInnermost<T>(
  candidate: SpanLineCandidate<T>,
  best: SpanLineCandidate<T> | undefined
): boolean {
  if (!best) return true;
  if (candidate.span !== best.span) return candidate.span < best.span;
  if (candidate.nameLine !== best.nameLine) return candidate.nameLine > best.nameLine;
  return candidate.nameStartCol > best.nameStartCol;
}
