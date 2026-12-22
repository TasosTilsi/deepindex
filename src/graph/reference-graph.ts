import type Database from 'better-sqlite3';
import type { ParsedBinding, ParsedImportBinding, ParsedReference } from './parse.js';
import { LANGUAGE_CONFIGS } from '../parser/languages.js';
import {
  CALL_PATH_EDGE_KINDS,
  INTERNAL_SYMBOL_KINDS,
  NESTED_TYPE_KINDS,
} from './taxonomy.js';
import { buildSpanLineIndex, innermostContaining } from './span-index.js';

/** 64 precomputed bit masks. Hoisting them avoids a BigInt shift per token per bit. */
const BIT_MASKS: readonly bigint[] = Array.from(
  { length: 64 },
  (_, bit) => 1n << BigInt(bit)
);

/**
 * Persistence for the reference graph (schema v8 tables; v9 adds scope/alias
 * bindings and v10 adds symbol span columns).
 *
 * Task 1.3 stores occurrences unresolved: call targets and plain usages are written
 * with `target_symbol_id = NULL` and `confidence = 'unresolved'`. A later task resolves
 * them into edges. Per-symbol SimHash fingerprints live alongside, so structural
 * duplication can be detected without keeping source bodies.
 */

/** Minimal span description of an inserted symbol. Lines are 0-based tree-sitter rows. */
export interface FingerprintSymbol {
  id: number;
  startLine: number;
  endLine: number;
}

/** A symbol span plus the declaration-name position used to break same-line ties. */
export interface ReferenceSymbol extends FingerprintSymbol {
  /** 1-based line of the declaration's name token. */
  nameLine: number;
  /** 0-based column of the declaration's name token. */
  nameStartCol: number;
}

/** Remove every occurrence recorded for a file. Must run before a re-parse: deleting
 *  symbols cascades to rows with a `from_symbol_id`, but top-level occurrences (NULL
 *  enclosing symbol) would otherwise survive and duplicate on the next build. */
export function deleteRefsForFile(db: Database.Database, fileId: number): void {
  db.prepare('DELETE FROM symbol_refs WHERE file_id = ?').run(fileId);
}

/** Remove every local binding recorded for a file. Bindings belong to the file row (v12), so
 *  this covers the ones with no owning symbol too. */
export function deleteLocalBindingsForFile(db: Database.Database, fileId: number): void {
  db.prepare('DELETE FROM local_bindings WHERE file_id = ?').run(fileId);
}

/**
 * Persist parsed parameter/local bindings (schema v12). `symbolIds` is parallel to the parse
 * result's `symbols` array (parse-order index -> inserted row id); a binding whose owner was not
 * inserted is stored with `symbol_id = NULL` rather than dropped, so a top-level callback
 * parameter still shadows inside its own scope.
 */
export function insertLocalBindings(
  db: Database.Database,
  fileId: number,
  bindings: readonly ParsedBinding[],
  symbolIds: readonly (number | undefined)[]
): number {
  if (bindings.length === 0) return 0;
  const insert = db.prepare(
    `INSERT INTO local_bindings
       (file_id, symbol_id, name, start_line, start_col, end_line, end_col,
        scope_start_line, scope_start_col, scope_end_line, scope_end_col)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );

  let inserted = 0;
  const writeAll = db.transaction(() => {
    for (const binding of bindings) {
      const symbolId = symbolIds[binding.symbolIndex] ?? null;
      insert.run(
        fileId,
        symbolId,
        binding.name,
        binding.startLine,
        binding.startCol ?? 0,
        binding.endLine,
        binding.endCol ?? 0,
        binding.scopeStartLine ?? binding.startLine,
        binding.scopeStartCol ?? 0,
        binding.scopeEndLine ?? binding.endLine,
        binding.scopeEndCol ?? 0
      );
      inserted++;
    }
  });
  writeAll();
  return inserted;
}

/** Remove every import binding recorded for a file. CASCADE only fires when the file row
 *  itself is deleted, so a re-parse needs the explicit prune to avoid stale aliases. */
export function deleteImportBindingsForFile(db: Database.Database, fileId: number): void {
  db.prepare('DELETE FROM import_bindings WHERE file_id = ?').run(fileId);
}

/**
 * Persist the namespace/module aliases an import introduces (schema v9). `targetFileId` is
 * the indexed file the import resolved to; imports with no in-repo target record nothing.
 */
export function insertImportBindings(
  db: Database.Database,
  fileId: number,
  targetFileId: number,
  bindings: readonly ParsedImportBinding[]
): number {
  if (bindings.length === 0) return 0;
  const insert = db.prepare(
    `INSERT INTO import_bindings (file_id, local_name, target_file_id, imported_name)
     VALUES (?, ?, ?, ?)`
  );

  let inserted = 0;
  const writeAll = db.transaction(() => {
    for (const binding of bindings) {
      insert.run(fileId, binding.localName, targetFileId, binding.importedName);
      inserted++;
    }
  });
  writeAll();
  return inserted;
}

/**
 * Insert one unresolved `symbol_refs` row per parsed occurrence, attributing it to the
 * innermost symbol whose line span contains the occurrence. The per-file line owner map
 * is built once, so lookups are O(1) rather than O(refs × symbols).
 */
export function insertReferences(
  db: Database.Database,
  fileId: number,
  refs: ParsedReference[],
  symbols: ReferenceSymbol[]
): number {
  if (refs.length === 0) return 0;

  const byLine = buildSpanLineIndex(symbols);
  const insert = db.prepare(
    `INSERT INTO symbol_refs
       (file_id, from_symbol_id, name, kind, start_line, start_col, end_line, end_col,
        receiver, receiver_type, target_symbol_id, confidence)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 'unresolved')`
  );

  let inserted = 0;
  const writeAll = db.transaction(() => {
    for (const ref of refs) {
      const owner =
        innermostContaining(byLine, { line: ref.startLine, col: ref.startCol })?.item.id ?? null;
      insert.run(
        fileId,
        owner,
        ref.name,
        ref.kind,
        ref.startLine,
        ref.startCol,
        ref.endLine,
        ref.endCol,
        ref.receiver ?? null,
        ref.receiverType ?? null
      );
      inserted++;
    }
  });
  writeAll();
  return inserted;
}

const TOKEN_RE = /[A-Za-z_][A-Za-z0-9_]*|\d+|[^\sA-Za-z0-9_]+/g;
const IDENTIFIER_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const NUMBER_RE = /^\d+$/;
/** k-gram width for the fingerprint stream. 4 measured best on a 250-body sample (see simhash). */
const SHINGLE_SIZE = 4;
/** Distinct identifiers tracked by position; past this they share the last bucket. */
const IDENTIFIER_BUCKETS = 64;

/**
 * Canonicalize a token stream so that renaming cannot change it.
 *
 * Identifiers become `#<order of first appearance>` (capped at `IDENTIFIER_BUCKETS`),
 * numeric literals become `L`, punctuation is kept. A consistent rename leaves this
 * stream byte-identical, which is the property `similarSymbols` promises.
 *
 * Collapsing every identifier to one token (the previous `I`) is what broke the hash:
 * code bodies are identifier-majority, so the bit vote was decided by a single bucket
 * and every body hashed to `fnv1a64('I')` — measured 178 distinct hashes across 4775
 * symbols, with a 3-token symbol sharing a hash with a 3673-token one. An ordinal keeps
 * the rename invariance and restores the entropy SimHash needs.
 */
function canonicalize(tokens: string[]): string[] {
  const seen = new Map<string, number>();
  return tokens.map((token) => {
    // Idempotent: callers may hand over an already canonical stream.
    if (token === 'L' || /^#\d+$/.test(token)) return token;
    if (NUMBER_RE.test(token)) return 'L';
    if (!IDENTIFIER_RE.test(token)) return token;
    let index = seen.get(token);
    if (index === undefined) {
      index = seen.size < IDENTIFIER_BUCKETS ? seen.size : IDENTIFIER_BUCKETS;
      seen.set(token, index);
    }
    return `#${index}`;
  });
}

/**
 * Overlapping k-grams of the canonical stream. A SimHash over single tokens is
 * order-blind, so `if (x) { return y }` and `{ return y } if (x)` were indistinguishable;
 * shingles make the fingerprint structural without giving up rename invariance.
 */
function shingles(stream: string[], size: number): string[] {
  if (stream.length < size) return stream.slice();
  const out: string[] = [];
  for (let i = 0; i + size <= stream.length; i++) {
    out.push(stream.slice(i, i + size).join('\u0001'));
  }
  return out;
}

/** Tokenize a source body: identifiers, numbers and punctuation runs. */
function tokenize(body: string): string[] {
  return body.match(TOKEN_RE) ?? [];
}

/**
 * Deterministic 64-bit SimHash over the canonicalized token stream, hex-encoded to 16
 * chars. Identifier names are canonicalized by first appearance and numeric literals by
 * `L`, so two bodies with the same structure hash identically regardless of what they are
 * named, while structurally different bodies still land far apart.
 */
export function simhash(tokens: string[]): string {
  const features = shingles(canonicalize(tokens), SHINGLE_SIZE);
  const weights = new Int32Array(64);
  for (const feature of features) {
    const h = fnv1a64(feature);
    for (let bit = 0; bit < 64; bit++) {
      const mask = BIT_MASKS[bit]!;
      weights[bit] = (weights[bit] ?? 0) + ((h & mask) === 0n ? -1 : 1);
    }
  }

  // An even number of features can tie a bit at zero. Resolve ties from the feature
  // stream itself so the result stays a pure function of the body (and an all-tie body
  // is still stable across builds).
  const tiebreak = fnv1a64(features.join('\u0002'));
  let hash = 0n;
  for (let bit = 0; bit < 64; bit++) {
    const weight = weights[bit] ?? 0;
    const set = weight > 0 ? true : weight < 0 ? false : (tiebreak & BIT_MASKS[bit]!) !== 0n;
    if (set) hash |= BIT_MASKS[bit]!;
  }
  return hash.toString(16).padStart(16, '0');
}

/** FNV-1a over UTF-16 code units, mod 2^64. BigInt keeps the 64 bits exact. */
function fnv1a64(text: string): bigint {
  let hash = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  for (let i = 0; i < text.length; i++) {
    hash ^= BigInt(text.charCodeAt(i));
    hash = (hash * prime) & mask;
  }
  return hash;
}

/**
 * Compute and upsert a fingerprint for every symbol whose source body is non-empty.
 * `content` is the whole file; `symbols`' lines are 0-based, end-inclusive tree-sitter
 * rows. Returns how many fingerprints were written.
 */
export function writeFingerprints(
  db: Database.Database,
  fileId: number,
  content: string,
  symbols: FingerprintSymbol[]
): number {
  // Symbols are re-inserted on every re-parse, so their fingerprints cascade away.
  // Clearing per file also keeps direct callers (tests, repairs) from leaving stale rows.
  db.prepare(
    `DELETE FROM symbol_fingerprints
      WHERE symbol_id IN (SELECT id FROM symbols WHERE file_id = ?)`
  ).run(fileId);

  if (symbols.length === 0) return 0;

  const lines = content.split('\n');
  const upsert = db.prepare(
    `INSERT INTO symbol_fingerprints (symbol_id, hash, token_count)
     VALUES (?, ?, ?)
     ON CONFLICT(symbol_id) DO UPDATE SET
       hash = excluded.hash,
       token_count = excluded.token_count`
  );

  let written = 0;
  // A minified file can put thousands of symbols on one enormous line; slicing and
  // tokenizing that line once per symbol made a rebuild take minutes. The body is
  // bounded, which is enough for a similarity hash.
  const MAX_BODY_CHARS = 8_192;
  const boundedBody = (start: number, end: number): string => {
    let body = '';
    for (let line = start; line <= end && body.length < MAX_BODY_CHARS; line++) {
      const text = lines[line] ?? '';
      const remaining = MAX_BODY_CHARS - body.length;
      body += text.length > remaining ? text.slice(0, remaining) : text;
      if (line < end) body += '\n';
    }
    return body;
  };
  const writeAll = db.transaction(() => {
    for (const symbol of symbols) {
      const start = Math.max(0, symbol.startLine);
      const end = Math.min(lines.length - 1, symbol.endLine);
      if (end < start) continue;
      const body = boundedBody(start, end);
      if (body.trim().length === 0) continue;
      const tokens = tokenize(body);
      if (tokens.length === 0) continue;
      upsert.run(symbol.id, simhash(tokens), tokens.length);
      written++;
    }
  });
  writeAll();
  return written;
}

/** Resolution outcome for every stored occurrence. Counts sum to the number of refs. */
export interface ResolutionCounts {
  exact: number;
  heuristic: number;
  unresolved: number;
}

interface RefRow {
  id: number;
  file_id: number;
  name: string;
  kind: string;
  start_line: number;
  start_col: number;
  receiver: string | null;
  receiver_type: string | null;
  from_symbol_id: number | null;
  target_symbol_id: number | null;
  confidence: string;
}

/** Restricts a resolution pass to the refs a build can have affected. Omitted fields
 *  resolve every ref (a full pass), which is what a fresh or forced build does. */
export interface ResolveReferencesOptions {
  /** Ref names (and receiver types) whose candidate set changed this build. */
  dirtyNames?: ReadonlySet<string>;
  /** Files whose refs were rewritten by this build. */
  dirtyFileIds?: ReadonlySet<number>;
}

interface ResolvedSymbolRow {
  id: number;
  file_id: number;
  name: string;
  kind: string;
  exported: number;
  start_line: number;
  end_line: number;
  start_col: number;
  end_col: number;
  /** Repo-relative file path; part of the deterministic candidate tie-break. */
  path: string;
}

/** A zero-width span for a reference's own position, in the symbols' 0-based space. */
function positionSpan(ref: { start_line: number; start_col: number }): Span {
  const line = ref.start_line - 1;
  return { start_line: line, end_line: line, start_col: ref.start_col, end_col: ref.start_col };
}

/** The narrowest binding scope that contains a declaration point. */
function innermostScopeAt(scopes: readonly Span[], line: number, col: number): Span | undefined {
  let best: Span | undefined;
  for (const scope of scopes) {
    if (line < scope.start_line || line > scope.end_line) continue;
    if (line === scope.start_line && col < scope.start_col) continue;
    if (line === scope.end_line && col > scope.end_col) continue;
    if (
      best === undefined ||
      scope.end_line - scope.start_line < best.end_line - best.start_line
    ) {
      best = scope;
    }
  }
  return best;
}

/** Symbol kinds that declare a type whose methods can be receiver-resolved. */
const TYPE_KINDS: ReadonlySet<string> = new Set(['class', 'interface', 'type', 'enum']);

/** A symbol's 0-based span. End rows are inclusive; end columns are exclusive on that row. */
interface Span {
  start_line: number;
  end_line: number;
  start_col: number;
  end_col: number;
}

/**
 * Whether `inner`'s span sits inside `outer`'s. Rows decide across lines; on a shared
 * boundary row the columns decide. That is what tells two declarations on one line apart.
 *
 * This mirrors `symbol-rows.ts#isWithinSpan` rather than sharing it: the resolver rows are
 * snake_case SQL projections and the comparison runs in a hot per-candidate loop, so a
 * camelCase view would allocate on every check. Keep the point rule identical.
 */
function isWithinSpan(inner: Span, outer: Span): boolean {
  const startsAfter =
    inner.start_line > outer.start_line ||
    (inner.start_line === outer.start_line && inner.start_col >= outer.start_col);
  const endsBefore =
    inner.end_line < outer.end_line ||
    (inner.end_line === outer.end_line && inner.end_col <= outer.end_col);
  return startsAfter && endsBefore;
}

/** Whether a 0-based (row, column) position sits inside a stored binding scope. Scope spans are
 *  end-exclusive, unlike symbol spans: a scope ending at row 3 column 0 contains nothing on
 *  row 3. */
function positionInScope(scope: Span, row: number, col: number): boolean {
  if (row < scope.start_line || row > scope.end_line) return false;
  if (row === scope.end_line && col >= scope.end_col) return false;
  if (row === scope.start_line && col < scope.start_col) return false;
  return true;
}

/**
 * Strict span containment, used to tell a local function from a member declared on the
 * same row as its container. It needs one boundary strictly outside the inner span — a
 * shared row alone is not enough, because a column range can separate siblings.
 */
function strictlyWithinSpan(inner: Span, outer: Span): boolean {
  return (
    isWithinSpan(inner, outer) &&
    (outer.start_line < inner.start_line ||
      (outer.start_line === inner.start_line && outer.start_col < inner.start_col) ||
      outer.end_line > inner.end_line ||
      (outer.end_line === inner.end_line && outer.end_col > inner.end_col))
  );
}

/**
 * The nearest non-type symbol that strictly encloses each symbol of one file.
 *
 * Cached per file list: `isDirectMember` used to answer this with a `list.some`
 * scan for every (symbol, container) pair, which is O(containers x n^2) and
 * measured 15.4 s of a 16.3 s build for one 8k-symbol file. One span-ordered pass
 * gives the same answer in O(n log n).
 */
const nearestNonTypeCache = new WeakMap<
  readonly ResolvedSymbolRow[],
  Map<number, ResolvedSymbolRow>
>();

function nearestNonTypeByFile(
  list: readonly ResolvedSymbolRow[]
): Map<number, ResolvedSymbolRow> {
  const cached = nearestNonTypeCache.get(list);
  if (cached !== undefined) return cached;
  const nearest = new Map<number, ResolvedSymbolRow>();
  // Outer before inner: ascending start, and at an equal start the wider span first.
  const sorted = [...list].sort(
    (a, b) =>
      a.start_line - b.start_line ||
      a.start_col - b.start_col ||
      b.end_line - a.end_line ||
      b.end_col - a.end_col ||
      a.id - b.id
  );
  const stack: ResolvedSymbolRow[] = [];
  for (const symbol of sorted) {
    while (stack.length > 0 && !isWithinSpan(symbol, stack[stack.length - 1]!)) {
      stack.pop();
    }
    for (let index = stack.length - 1; index >= 0; index--) {
      const ancestor = stack[index]!;
      if (NESTED_TYPE_KINDS.has(ancestor.kind)) continue;
      if (strictlyWithinSpan(symbol, ancestor)) {
        nearest.set(symbol.id, ancestor);
        break;
      }
    }
    stack.push(symbol);
  }
  nearestNonTypeCache.set(list, nearest);
  return nearest;
}

/**
 * Whether `symbol` is a DIRECT member of `container`: inside its span, not itself a
 * type (inner classes stay resolvable), and not owned by a non-type symbol declared
 * inside the container (a local helper or nested function stays module-level for name
 * matching, so calls to it resolve).
 */
function isDirectMember(
  symbol: ResolvedSymbolRow,
  container: ResolvedSymbolRow,
  list: readonly ResolvedSymbolRow[]
): boolean {
  if (symbol.id === container.id) return false;
  if (NESTED_TYPE_KINDS.has(symbol.kind)) return false;
  if (!isWithinSpan(symbol, container)) return false;
  const nearest = nearestNonTypeByFile(list).get(symbol.id);
  return nearest === undefined || !isWithinSpan(nearest, container);
}

/** Direct members of every type-like container. `byFile` is built once by the caller. */
function nestedSymbolIds(
  byFile: ReadonlyMap<number, readonly ResolvedSymbolRow[]>
): Set<number> {
  const nested = new Set<number>();
  for (const list of byFile.values()) {
    for (const container of list) {
      if (!NESTED_TYPE_KINDS.has(container.kind)) continue;
      for (const symbol of list) {
        if (isDirectMember(symbol, container, list)) nested.add(symbol.id);
      }
    }
  }
  return nested;
}

function directMembersOf(
  container: ResolvedSymbolRow,
  list: readonly ResolvedSymbolRow[]
): ResolvedSymbolRow[] {
  return list.filter((symbol) => isDirectMember(symbol, container, list));
}

/** Languages where a bare call inside a member names a direct member (implicit `this`). */
const IMPLICIT_THIS_LANGUAGES: ReadonlySet<string> = new Set([
  'c_sharp',
  'kotlin',
  'ruby',
  'scala',
  // Java, C++ and Swift resolve an unqualified member call against the enclosing type.
  'java',
  'cpp',
  'swift',
]);

/** Innermost type-like container of `symbol` in the same file. */
function enclosingContainer(
  symbol: ResolvedSymbolRow,
  list: readonly ResolvedSymbolRow[]
): ResolvedSymbolRow | undefined {
  let best: ResolvedSymbolRow | undefined;
  for (const container of list) {
    if (container.id === symbol.id) continue;
    if (!NESTED_TYPE_KINDS.has(container.kind)) continue;
    if (!isWithinSpan(symbol, container)) continue;
    const span = container.end_line - container.start_line;
    const bestSpan = best === undefined ? Infinity : best.end_line - best.start_line;
    if (
      best === undefined ||
      span < bestSpan ||
      (span === bestSpan && container.start_line > best.start_line) ||
      (span === bestSpan &&
        container.start_line === best.start_line &&
        container.start_col > best.start_col)
    ) {
      best = container;
    }
  }
  return best;
}

/** Kinds that can be the member named by a receiver-typed access (`s.run`). */
const RECEIVER_MEMBER_KINDS: ReadonlySet<string> = new Set([
  'method',
  'function',
  'const',
  'unknown',
]);

/** Reference kind → graph edge kind. Plain usages (`reference`, `type`, `decorator`)
 *  are not call edges and stay out of the edge table. */
const EDGE_KIND_BY_REFERENCE_KIND: Readonly<
  Record<string, (typeof CALL_PATH_EDGE_KINDS)[number] | undefined>
> = {
  call: 'calls',
  new: 'calls',
  jsx: 'calls',
  extends: 'extends',
  implements: 'implements',
};

/**
 * Whether a symbol of `symbolKind` is a plausible `exact` target for a reference of
 * `referenceKind`. A kind mismatch still allows a heuristic fallback, but never a
 * certainty claim.
 */
function kindCompatibleForExact(referenceKind: string, symbolKind: string): boolean {
  switch (referenceKind) {
    case 'call':
      return (
        symbolKind === 'method' ||
        symbolKind === 'function' ||
        symbolKind === 'const' ||
        symbolKind === 'unknown'
      );
    case 'new':
    case 'jsx':
      return symbolKind === 'class' || symbolKind === 'interface' || symbolKind === 'unknown';
    case 'extends':
      return symbolKind === 'class' || symbolKind === 'interface' || symbolKind === 'unknown';
    case 'implements':
      return symbolKind === 'interface' || symbolKind === 'class' || symbolKind === 'unknown';
    case 'reference':
    case 'type':
    case 'decorator':
      return true;
    default:
      return true;
  }
}

/**
 * Deterministic candidate order: exported first, then a kind compatible with the
 * reference, then `(path, start_line, name)`. File paths and line numbers survive
 * re-parsing; symbol ids do not, so they are deliberately not part of the tie-break.
 */
function compareCandidates(
  a: ResolvedSymbolRow,
  b: ResolvedSymbolRow,
  referenceKind: string
): number {
  if (a.exported !== b.exported) return b.exported - a.exported;
  const aMatches = kindCompatibleForExact(referenceKind, a.kind) ? 1 : 0;
  const bMatches = kindCompatibleForExact(referenceKind, b.kind) ? 1 : 0;
  if (aMatches !== bMatches) return bMatches - aMatches;
  if (a.path !== b.path) return a.path < b.path ? -1 : 1;
  if (a.start_line !== b.start_line) return a.start_line - b.start_line;
  if (a.name !== b.name) return a.name < b.name ? -1 : 1;
  return 0;
}

function pickCandidate(
  candidates: ResolvedSymbolRow[],
  referenceKind: string
): ResolvedSymbolRow {
  let best = candidates[0]!;
  for (let i = 1; i < candidates.length; i++) {
    const candidate = candidates[i]!;
    if (compareCandidates(candidate, best, referenceKind) < 0) best = candidate;
  }
  return best;
}

/**
 * The method a receiver-typed access names, or null when the evidence is not unique.
 * Nested-method grammars require the member to be a DIRECT member of the type — a
 * local declared inside another method's body shares the type's span but is not a
 * member, so it must never satisfy `s.method()`. Go declares methods outside the
 * struct, so the type's file is the narrowest stored scope there. Rust declares them
 * in `impl` containers outside the struct's span, so the type's own span and every
 * same-named `impl` container in the file form one member scope (`self.render()` in
 * one `impl Service` reaches a method declared in another). A free call still cannot
 * bind: `impl` containers are not type-like, so name matching never enters them.
 */
function findReceiverMethod(
  ref: RefRow,
  type: ResolvedSymbolRow,
  byFile: Map<number, ResolvedSymbolRow[]>,
  languageByFile: Map<number, string | null>
): ResolvedSymbolRow | null {
  const list = byFile.get(type.file_id) ?? [];
  const candidates = list.filter(
    (symbol) =>
      symbol.id !== type.id &&
      symbol.name === ref.name &&
      RECEIVER_MEMBER_KINDS.has(symbol.kind)
  );
  if (candidates.length === 0) return null;

  const language = languageByFile.get(type.file_id);
  if (language === 'go') {
    // Go declares methods outside the struct, so the type's file is the narrowest stored
    // scope. Only a genuine `method_declaration` member may satisfy a receiver call: a
    // same-named package-level function is a different kind and must not bind (Important 2).
    const methods = candidates.filter((symbol) => symbol.kind === 'method');
    return methods.length === 1 ? methods[0]! : null;
  }

  // Rust's `impl` container is keyed by the implemented type's base name, so it shares
  // the struct's name. Only Rust emits `impl` rows; the language guard keeps the rule
  // honest if another grammar ever adopts the kind.
  const implContainers =
    language === 'rust'
      ? list.filter((c) => c.kind === 'impl' && c.name === type.name)
      : [];
  const containers = [type, ...implContainers];
  const nested = candidates.filter((symbol) =>
    containers.some((container) => isDirectMember(symbol, container, list))
  );
  return nested.length === 1 ? nested[0]! : null;
}

/** Key for the (importing file, local alias) lookup. Kept separate so both sides of the
 *  resolver build the identical string (a NUL cannot appear in an identifier). */
function importBindingKey(fileId: number, localName: string): string {
  return `${fileId}\u0000${localName}`;
}

/** One named-import proof: the local alias is known to introduce `importedName` from
 *  `targetFileId`. */
interface ImportProof {
  targetFileId: number;
  importedName: string;
}

/** Languages whose import extractor records the exact name each import introduces. A missing
 *  proof in one of these means the import did not introduce the name, so the file-level
 *  fallback must not claim it. */
function hasNamedImportBindings(language: string | null | undefined): boolean {
  return language !== null && language !== undefined
    ? LANGUAGE_CONFIGS[language]?.namedImportBindings === true
    : false;
}

/**
 * Resolve every stored occurrence to a symbol id with an explicit confidence. Runs on
 * every build (not only changed files): an unchanged caller of a symbol added later must
 * pick up the new definition on the next resolution pass.
 *
 * Order per ref: receiver-typed member call (or namespace/module alias member), same-file
 * definition, imported-file definition, unique global definition. Names are matched
 * case-sensitively — identifiers are case-sensitive; only the future query-target grammar is
 * case-insensitive. A receiver-typed ref runs only the receiver rule: when the receiver's
 * declared type or the member it names is not uniquely identifiable, the ref stays
 * `unresolved` and never falls through to same-file/imported/global name matching, so it
 * cannot bind to an unrelated same-named free function. A receiver with no derivable type is
 * looked up in `import_bindings`; the imported file's unique exported member resolves as
 * `exact`, and a missing/ambiguous member stays `unresolved`. Non-receiver refs keep the
 * name-matching order. Ambiguity is left `unresolved`.
 */
export function resolveReferences(
  db: Database.Database,
  opts: ResolveReferencesOptions = {}
): ResolutionCounts {
  const symbols = db
    .prepare(
      `SELECT s.id, s.file_id, s.name, s.kind, s.exported,
              s.start_line, s.end_line, s.start_col, s.end_col, f.path
         FROM symbols s
         JOIN files f ON f.id = s.file_id
        ORDER BY s.id`
    )
    .all() as ResolvedSymbolRow[];
  // References are paged, not loaded: a 13k-file repository holds ~2.5M refs, and
  // materializing them as JS objects was the peak-memory cause of the build
  // (3.35 GB before this change). Keyset pagination keeps the pass flat.
  const REF_PAGE_SIZE = 50_000;
  const selectRefsPage = db.prepare(
    `SELECT id, file_id, name, kind, start_line, start_col, receiver, receiver_type,
            from_symbol_id, target_symbol_id, confidence
       FROM symbol_refs
      WHERE id > ?
      ORDER BY id
      LIMIT ?`
  );
  const importRows = db
    .prepare(
      `SELECT file_id, resolved_file_id
         FROM imports
        WHERE resolved = 1 AND resolved_file_id IS NOT NULL`
    )
    .all() as Array<{ file_id: number; resolved_file_id: number }>;
  // Namespace/module aliases per importing file (schema v9). A receiver with no derivable
  // type is looked up here: `lib` in `lib.helper()` is the local name an import bound.
  // `imported_name IS NULL` excludes default imports: `import def from './x'` binds one
  // export, not the module, so `def.helper()` must not resolve to a same-named export.
  const importBindingRows = db
    .prepare(
      `SELECT file_id, local_name, target_file_id
         FROM import_bindings
        WHERE target_file_id IS NOT NULL AND imported_name IS NULL`
    )
    .all() as Array<{ file_id: number; local_name: string; target_file_id: number }>;
  // Named-import proofs (schema v12): the exact name each import introduced. `default` rows
  // are kept here so a bare use of a default import is refused rather than guessed.
  const proofRows = db
    .prepare(
      `SELECT file_id, local_name, target_file_id, imported_name
         FROM import_bindings
        WHERE target_file_id IS NOT NULL AND imported_name IS NOT NULL`
    )
    .all() as Array<{
    file_id: number;
    local_name: string;
    target_file_id: number;
    imported_name: string;
  }>;
  const proofs = new Map<string, ImportProof[]>();
  for (const row of proofRows) {
    const key = importBindingKey(row.file_id, row.local_name);
    const proof: ImportProof = {
      targetFileId: row.target_file_id,
      importedName: row.imported_name,
    };
    const list = proofs.get(key);
    if (!list) proofs.set(key, [proof]);
    else if (
      // The same import written twice is not an ambiguity; only a different target is.
      !list.some(
        (existing) =>
          existing.targetFileId === proof.targetFileId &&
          existing.importedName === proof.importedName
      )
    ) {
      list.push(proof);
    }
  }
  // Ref files need not own a symbol (top-level calls), so read languages from `files`
  // rather than deriving them from the symbol rows.
  const fileRows = db.prepare('SELECT id, language FROM files').all() as Array<{
    id: number;
    language: string | null;
  }>;
  // Parameter/local bindings per file (schema v12). A bare occurrence is shadowed only when
  // the binding's lexical scope contains it, so a callback parameter no longer shadows the
  // rest of the symbol that contains the callback.
  const bindingRows = db
    .prepare(
      `SELECT file_id, name, scope_start_line, scope_start_col, scope_end_line, scope_end_col
         FROM local_bindings`
    )
    .all() as Array<{
    file_id: number;
    name: string;
    scope_start_line: number;
    scope_start_col: number;
    scope_end_line: number;
    scope_end_col: number;
  }>;
  const bindingsByFile = new Map<number, Map<string, Span[]>>();
  for (const row of bindingRows) {
    let byName = bindingsByFile.get(row.file_id);
    if (!byName) {
      byName = new Map();
      bindingsByFile.set(row.file_id, byName);
    }
    const scopes = byName.get(row.name);
    const scope: Span = {
      start_line: row.scope_start_line,
      start_col: row.scope_start_col,
      end_line: row.scope_end_line,
      end_col: row.scope_end_col,
    };
    if (scopes) scopes.push(scope);
    else byName.set(row.name, [scope]);
  }
  /** Whether a binding of `name` in `fileId` lexically contains the reference position.
   *  `symbol_refs.start_line` is 1-based; binding scopes are 0-based and end-exclusive. */
  const isShadowed = (fileId: number, name: string, ref: RefRow): boolean => {
    const scopes = bindingsByFile.get(fileId)?.get(name);
    if (!scopes) return false;
    const row = ref.start_line - 1;
    const col = ref.start_col;
    return scopes.some((scope) => positionInScope(scope, row, col));
  };

  // Name-based resolution only considers module-level symbols: a free call must never
  // bind to a class/type member. `byFile` keeps every symbol so receiver-typed lookups
  // (`findReceiverMethod`) can still find the member; `byId` lets a bare implicit-`this`
  // call find the type member its enclosing symbol belongs to.
  const byFile = new Map<number, ResolvedSymbolRow[]>();
  const byId = new Map<number, ResolvedSymbolRow>();
  const languageByFile = new Map<number, string | null>();
  for (const file of fileRows) languageByFile.set(file.id, file.language);
  for (const symbol of symbols) {
    const inFile = byFile.get(symbol.file_id);
    if (inFile) inFile.push(symbol);
    else byFile.set(symbol.file_id, [symbol]);
    byId.set(symbol.id, symbol);
  }
  const nested = nestedSymbolIds(byFile);

  const byName = new Map<string, ResolvedSymbolRow[]>();
  const byNameAndFile = new Map<string, Map<number, ResolvedSymbolRow[]>>();
  const exportedByName = new Map<string, ResolvedSymbolRow[]>();
  for (const symbol of symbols) {
    if (nested.has(symbol.id)) continue; // module-level indexes only
    // Internal containers (`impl`) back member lookup through `byFile` but are never a
    // user-facing definition: a bare or impl-header reference must not bind to them.
    if (INTERNAL_SYMBOL_KINDS.has(symbol.kind)) continue;

    const named = byName.get(symbol.name);
    if (named) named.push(symbol);
    else byName.set(symbol.name, [symbol]);

    if (symbol.exported === 1) {
      const exported = exportedByName.get(symbol.name);
      if (exported) exported.push(symbol);
      else exportedByName.set(symbol.name, [symbol]);
    }

    let namedFiles = byNameAndFile.get(symbol.name);
    if (namedFiles === undefined) {
      namedFiles = new Map();
      byNameAndFile.set(symbol.name, namedFiles);
    }
    const inNamedFile = namedFiles.get(symbol.file_id);
    if (inNamedFile) inNamedFile.push(symbol);
    else namedFiles.set(symbol.file_id, [symbol]);
  }

  // Proof candidates: every module-level symbol in a target file PLUS direct type members.
  // An explicit named import is proof of access, so `exported` is deliberately not required
  // (that would hide Java static-import members and private Rust items). Function-local
  // symbols stay out: an import cannot reach a name declared inside another function.
  const typeMembers = new Set<number>();
  for (const container of symbols) {
    if (!NESTED_TYPE_KINDS.has(container.kind)) continue;
    const list = byFile.get(container.file_id);
    if (!list) continue;
    for (const member of directMembersOf(container, list)) typeMembers.add(member.id);
  }
  // `nested` only marks direct type members, so a local inside another symbol would otherwise
  // look module-level. Strict containment in a non-type symbol is what makes it a function
  // local, including a member of a class declared inside a function: the method is reachable
  // through the type, but the type itself is not import-reachable.
  const functionLocals = new Set<number>();
  for (const list of byFile.values()) {
    for (const id of nearestNonTypeByFile(list).keys()) functionLocals.add(id);
  }
  const proofCandidates = new Map<string, Map<number, ResolvedSymbolRow[]>>();
  for (const symbol of symbols) {
    if (INTERNAL_SYMBOL_KINDS.has(symbol.kind)) continue;
    // A function local is never import-reachable, even when it is a member of a local type.
    if (functionLocals.has(symbol.id)) continue;
    // A direct type member is reachable through its (module-level) type.
    if (nested.has(symbol.id) && !typeMembers.has(symbol.id)) continue;
    let byFileForName = proofCandidates.get(symbol.name);
    if (!byFileForName) {
      byFileForName = new Map();
      proofCandidates.set(symbol.name, byFileForName);
    }
    const inFile = byFileForName.get(symbol.file_id);
    if (inFile) inFile.push(symbol);
    else byFileForName.set(symbol.file_id, [symbol]);
  }

  const importsByFile = new Map<number, Set<number>>();
  for (const row of importRows) {
    let targets = importsByFile.get(row.file_id);
    if (!targets) {
      targets = new Set();
      importsByFile.set(row.file_id, targets);
    }
    targets.add(row.resolved_file_id);
  }

  // (file, local alias) -> imported target files. More than one distinct target means the
  // alias is ambiguous, so a qualified call stays unresolved rather than picking one.
  const importTargets = new Map<string, Set<number>>();
  for (const row of importBindingRows) {
    const key = importBindingKey(row.file_id, row.local_name);
    let targets = importTargets.get(key);
    if (!targets) {
      targets = new Set();
      importTargets.set(key, targets);
    }
    targets.add(row.target_file_id);
  }

  const update = db.prepare(
    'UPDATE symbol_refs SET target_symbol_id = ?, confidence = ? WHERE id = ?'
  );
  const counts: ResolutionCounts = { exact: 0, heuristic: 0, unresolved: 0 };
  // Receiver lookups repeat for every call to the same method name on the same type.
  const receiverMethodCache = new Map<string, ResolvedSymbolRow | null>();

  const resolve = (
    refId: number,
    targetId: number | null,
    confidence: 'exact' | 'heuristic' | 'unresolved'
  ): void => {
    counts[confidence]++;
    update.run(targetId, confidence, refId);
  };

  const writeAll = db.transaction(() => {
    let lastId = 0;
    for (;;) {
      const page = selectRefsPage.all(lastId, REF_PAGE_SIZE) as RefRow[];
      if (page.length === 0) break;
      lastId = page[page.length - 1]!.id;
      for (const ref of page) {
        // A narrowed pass skips a ref only when nothing it reads can have changed: its
        // file was not rewritten, neither its name nor its receiver type saw a candidate
        // change, and it is not a previously-resolved ref whose target a re-parse deleted.
        if (
          opts.dirtyNames !== undefined &&
          opts.dirtyFileIds?.has(ref.file_id) !== true &&
          !opts.dirtyNames.has(ref.name) &&
          !(ref.receiver_type !== null && opts.dirtyNames.has(ref.receiver_type)) &&
          !(ref.target_symbol_id === null && ref.confidence !== 'unresolved')
        ) {
          continue;
        }
      const imported = importsByFile.get(ref.file_id);

      // 0. Shadowing. A bare occurrence whose position is inside a same-file binding's
      //    lexical scope is that local, never a call to a same-named function elsewhere.
      //    This runs before every name-matching rule (including the implicit-`this` member
      //    rule) so a shadowed name cannot bind anywhere. Value bindings do not shadow TYPE
      //    names in TS/Java/C#/Rust, so `type` occurrences keep resolving. Receiver-qualified
      //    occurrences follow the receiver rule instead: a local named like the member does
      //    not make `s.foo()` a local call.
      if (ref.kind !== 'type' && !ref.receiver && !ref.receiver_type && isShadowed(ref.file_id, ref.name, ref)) {
        resolve(ref.id, null, 'unresolved');
        continue;
      }

      // 0b. Implicit `this`: a bare call inside a type member names a direct member of
      //    that type. The member is still excluded from the name indexes below, so a
      //    free call elsewhere cannot bind to it; only the enclosing type resolves it.
      if (
        ref.kind === 'call' &&
        !ref.receiver &&
        !ref.receiver_type &&
        IMPLICIT_THIS_LANGUAGES.has(languageByFile.get(ref.file_id) ?? '')
      ) {
        const from = ref.from_symbol_id === null ? undefined : byId.get(ref.from_symbol_id);
        const list = byFile.get(ref.file_id);
        const container = from && list ? enclosingContainer(from, list) : undefined;
        if (container && list) {
          const members = directMembersOf(container, list).filter(
            (member) => member.name === ref.name && kindCompatibleForExact('call', member.kind)
          );
          if (members.length === 1) {
            resolve(ref.id, members[0]!.id, 'heuristic');
            continue;
          }
          // Overloads: the graph cannot pick one, and falling through would bind an
          // unrelated free function instead.
          if (members.length > 1) {
            resolve(ref.id, null, 'unresolved');
            continue;
          }
        }
      }

      // 1. Receiver-typed member call. This runs before the same-file rule: a free
      //    `run()` beside `s.run()` must not capture a member access as exact. When
      //    the receiver rule cannot uniquely name the member, the ref is left
      //    unresolved rather than guessed against an unrelated free function. The
      //    same holds for a member access whose receiver type could not be derived
      //    (a compound annotation such as `A | B`, or a non-`this`/`self` receiver
      //    with no annotation): name matching could bind it to an unrelated
      //    same-named symbol, so it stays unresolved.
      if (ref.receiver_type || ref.receiver) {
        if (ref.receiver_type) {
          const types = (byName.get(ref.receiver_type) ?? []).filter(
            (symbol) =>
              TYPE_KINDS.has(symbol.kind) &&
              (symbol.file_id === ref.file_id
                ? true
                : imported?.has(symbol.file_id) === true && symbol.exported === 1)
          );
          if (types.length === 1) {
            const cacheKey = `${types[0]!.id}:${ref.name}`;
            let method = receiverMethodCache.get(cacheKey);
            if (method === undefined) {
              method = findReceiverMethod(ref, types[0]!, byFile, languageByFile);
              receiverMethodCache.set(cacheKey, method);
            }
            if (method) {
              resolve(ref.id, method.id, 'heuristic');
              continue;
            }
          }
        } else if (ref.receiver) {
          // 1b. Namespace/package membership. The receiver names an import alias
          //     (`import * as lib`, Python `import lib`, Rust `use ... as ns`), so the
          //     imported file's unique exported member with this name is the target.
          //     A local/parameter whose lexical scope contains this use shadows the alias,
          //     so the alias rule is skipped. A missing or ambiguous member stays
          //     unresolved instead of falling through to a same-named free function.
          const targets = isShadowed(ref.file_id, ref.receiver, ref)
            ? undefined
            : importTargets.get(importBindingKey(ref.file_id, ref.receiver));
          if (targets?.size === 1) {
            const targetFileId = [...targets][0]!;
            const exported = (exportedByName.get(ref.name) ?? []).filter(
              (symbol) => symbol.file_id === targetFileId
            );
            if (exported.length === 1 && kindCompatibleForExact(ref.kind, exported[0]!.kind)) {
              resolve(ref.id, exported[0]!.id, 'exact');
              continue;
            }
          }
        }
        resolve(ref.id, null, 'unresolved');
        continue;
      } else {
        // 2. Same-file definition.
        const sameFileCandidates = byNameAndFile.get(ref.name)?.get(ref.file_id) ?? [];
        // A declaration nested inside another function is in scope only within that
        // function. From outside it is out of scope, so it must not capture the name:
        // `if (flag) { const helper = ... } helper()` still names the module function.
        const fileList = byFile.get(ref.file_id);
        const ownerOf = fileList ? nearestNonTypeByFile(fileList) : undefined;
        // A declaration nested inside another non-type symbol (a local `const`, a nested
        // function) owns the name only inside its own lexical scope. Step 0 already sent
        // the ref to `unresolved` when a binding shadowed it, but reaching here does not
        // prove the ref is in scope: `if (flag) { const helper = ... } helper()` outside the
        // block must still name the module function. Prefer the candidate's own binding
        // scope (the innermost one containing its declaration), then its owner span.
        const refPoint = positionSpan(ref);
        const sameFile = ownerOf
          ? sameFileCandidates.filter((symbol) => {
              const owner = ownerOf.get(symbol.id);
              if (owner === undefined) return true;
              const scopes = bindingsByFile.get(ref.file_id)?.get(symbol.name);
              const declarationScope =
                scopes === undefined
                  ? undefined
                  : innermostScopeAt(scopes, symbol.start_line, symbol.start_col);
              if (declarationScope !== undefined) {
                return (
                  refPoint.start_line >= declarationScope.start_line &&
                  refPoint.start_line <= declarationScope.end_line &&
                  (refPoint.start_line !== declarationScope.start_line ||
                    refPoint.start_col >= declarationScope.start_col) &&
                  (refPoint.start_line !== declarationScope.end_line ||
                    refPoint.start_col <= declarationScope.end_col)
                );
              }
              return isWithinSpan(refPoint, owner);
            })
          : sameFileCandidates;
        if (sameFile.length === 1) {
          if (kindCompatibleForExact(ref.kind, sameFile[0]!.kind)) {
            resolve(ref.id, sameFile[0]!.id, 'exact');
            continue;
          }
          // A lone but implausible kind (e.g. an interface used as a call) is not exact.
        } else if (sameFile.length > 1) {
          resolve(ref.id, pickCandidate(sameFile, ref.kind).id, 'heuristic');
          continue;
        }
      }

      // 3. Cross-file binding. A named-import proof decides: the name is exact only when the
      //    import uniquely names ONE target file and ONE imported name, and that file holds
      //    exactly one compatible symbol with that name. Anything else stays unresolved —
      //    never falling through to "some export of some imported file", which is how a call
      //    could be claimed exact for a name the import never introduced (the C1 fix).
      const proof = proofs.get(importBindingKey(ref.file_id, ref.name));
      if (proof) {
        if (proof.length === 1 && proof[0]!.importedName !== 'default') {
          const target = proof[0]!;
          // A named import proves a name the module exports. A direct type member is
          // import-reachable only for a Java static import (`import static pkg.C.member`),
          // so another language must not claim `Service.run` as `import { run }`.
          const javaStaticImport = languageByFile.get(ref.file_id) === 'java';
          const candidates = (proofCandidates.get(target.importedName)?.get(target.targetFileId) ?? [])
            .filter(
              (symbol) =>
                kindCompatibleForExact(ref.kind, symbol.kind) &&
                (javaStaticImport || !typeMembers.has(symbol.id))
            );
          if (candidates.length === 1) {
            resolve(ref.id, candidates[0]!.id, 'exact');
            continue;
          }
        }
        // Default exports are not modelled, and multiple proof rows mean no unique target.
        resolve(ref.id, null, 'unresolved');
        continue;
      }

      if (imported) {
        // A language with named-import extraction that has no proof for this name did not
        // import it. The file-level fallback would reintroduce the false exact, so skip to
        // the global-unique heuristic. Other languages keep the fallback, capped at heuristic.
        if (!hasNamedImportBindings(languageByFile.get(ref.file_id))) {
          const exported = (exportedByName.get(ref.name) ?? []).filter((symbol) =>
            imported.has(symbol.file_id)
          );
          const compatible = exported.filter((symbol) =>
            kindCompatibleForExact(ref.kind, symbol.kind)
          );
          if (compatible.length > 0) {
            resolve(ref.id, pickCandidate(compatible, ref.kind).id, 'heuristic');
            continue;
          }
        }
      }

      // 4. A unique repository-wide definition: exported, or in the same language.
      const global = byName.get(ref.name) ?? [];
      if (global.length === 1) {
        const only = global[0]!;
        if (
          only.exported === 1 ||
          languageByFile.get(only.file_id) === languageByFile.get(ref.file_id)
        ) {
          resolve(ref.id, only.id, 'heuristic');
          continue;
        }
      }

      // 5. Never guess between equally plausible targets.
      resolve(ref.id, null, 'unresolved');
      }
    }
  });
  writeAll();
  return counts;
}

/**
 * Rebuild call-graph edges from the current resolved occurrences. Clears only the
 * reference-derived kinds first — import edges are owned by the import pass — so a ref
 * that became unresolved or changed target cannot leave a stale edge behind. Safe to
 * call standalone and repeatedly; relies on the unique `(from, to, kind)` index for
 * idempotency. Returns how many rows were actually inserted.
 */
export function buildReferenceEdges(db: Database.Database): number {
  const rows = db
    .prepare(
      `SELECT from_symbol_id AS fromId, target_symbol_id AS toId, kind
         FROM symbol_refs
        WHERE from_symbol_id IS NOT NULL
          AND target_symbol_id IS NOT NULL
          AND target_symbol_id != from_symbol_id
        ORDER BY id`
    )
    .all() as Array<{ fromId: number; toId: number; kind: string }>;

  const deleteStale = db.prepare(
    `DELETE FROM edges WHERE kind IN (${CALL_PATH_EDGE_KINDS.map(() => '?').join(', ')})`
  );
  const insert = db.prepare(
    'INSERT OR IGNORE INTO edges (from_symbol_id, to_symbol_id, kind) VALUES (?, ?, ?)'
  );

  const rebuild = db.transaction(() => {
    deleteStale.run(...CALL_PATH_EDGE_KINDS);
    let inserted = 0;
    for (const row of rows) {
      const edgeKind = EDGE_KIND_BY_REFERENCE_KIND[row.kind];
      if (!edgeKind) continue;
      inserted += insert.run(row.fromId, row.toId, edgeKind).changes;
    }
    return inserted;
  });
  return rebuild();
}
