import { isTestPath } from './analysis.js';

export type PathKind = 'generated' | 'vendored' | 'test' | 'source';

const VENDORED = /(^|\/)(vendor|vendors|third[-_]?party|external|node_modules)(\/|$)/i;
const MINIFIED = /\.min\.(js|mjs|cjs|css)$/i;
const GENERATED = /(^|\/)(dist|build|out|coverage|\.next|\.tmp|_next)(\/|$)/i;

/**
 * How much a path's results are trusted. Generated and vendored code is real
 * code but it is not what an agent asking about this repository wants first:
 * addup's vendor/pdf.js bundle contributed 4,753 of 16,692 symbols and topped
 * every semantic query until it was ignored.
 */
export function pathKind(path: string): PathKind {
  if (GENERATED.test(path) || MINIFIED.test(path)) return 'generated';
  if (VENDORED.test(path)) return 'vendored';
  if (isTestPath(path)) return 'test';
  return 'source';
}

/** Multiplier applied to a retrieval score for its path kind. Source is 1 so a
 *  genuinely better vendored match can still win; noise only loses ties. */
export function pathNoiseFactor(path: string): number {
  switch (pathKind(path)) {
    case 'generated':
      return 0.4;
    case 'vendored':
      return 0.45;
    case 'test':
      return 0.7;
    default:
      return 1;
  }
}
