// Git history primitives. The implementation lives in walker.ts next to the
// existing `git` helper; this module is the public entry point that Task 4.2's
// `symbolHistory` builds on.

export type { RawSymbolCommit } from './walker.js';
export { fetchSymbolLog, SYMBOL_LOG_DEFAULT_LIMIT } from './walker.js';
