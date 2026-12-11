import type Database from 'better-sqlite3';
import type { ParsedReference } from './parse.js';

/**
 * Persistence for the reference graph (schema v8).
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

/** Remove every occurrence recorded for a file. Must run before a re-parse: deleting
 *  symbols cascades to rows with a `from_symbol_id`, but top-level occurrences (NULL
 *  enclosing symbol) would otherwise survive and duplicate on the next build. */
export function deleteRefsForFile(db: Database.Database, fileId: number): void {
  db.prepare('DELETE FROM symbol_refs WHERE file_id = ?').run(fileId);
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
  symbols: FingerprintSymbol[]
): number {
  if (refs.length === 0) return 0;

  const ownerAtLine = buildLineOwners(symbols);
  const insert = db.prepare(
    `INSERT INTO symbol_refs
       (file_id, from_symbol_id, name, kind, start_line, start_col, end_line, end_col,
        receiver, receiver_type, target_symbol_id, confidence)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 'unresolved')`
  );

  let inserted = 0;
  const writeAll = db.transaction(() => {
    for (const ref of refs) {
      const row = ref.startLine - 1;
      const owner =
        ownerAtLine !== null && row >= 0 && row < ownerAtLine.length
          ? (ownerAtLine[row] ?? -1)
          : -1;
      insert.run(
        fileId,
        owner >= 0 ? owner : null,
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

/**
 * Line -> innermost symbol id. Symbols are assigned smallest span first, so a nested
 * declaration wins over its enclosing one; each line is claimed exactly once.
 */
function buildLineOwners(symbols: FingerprintSymbol[]): Int32Array | null {
  if (symbols.length === 0) return null;
  let maxLine = -1;
  for (const symbol of symbols) {
    if (symbol.endLine > maxLine) maxLine = symbol.endLine;
  }
  if (maxLine < 0) return null;

  const owner = new Int32Array(maxLine + 1).fill(-1);
  const bySpan = [...symbols].sort((a, b) => {
    const spanA = a.endLine - a.startLine;
    const spanB = b.endLine - b.startLine;
    return spanA - spanB || a.startLine - b.startLine || a.id - b.id;
  });
  for (const symbol of bySpan) {
    const start = Math.max(0, symbol.startLine);
    const end = Math.min(maxLine, symbol.endLine);
    for (let line = start; line <= end; line++) {
      if (owner[line] === -1) owner[line] = symbol.id;
    }
  }
  return owner;
}

const TOKEN_RE = /[A-Za-z_][A-Za-z0-9_]*|\d+|[^\sA-Za-z0-9_]+/g;
const IDENTIFIER_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const NUMBER_RE = /^\d+$/;

function normalizeToken(token: string): string {
  // Idempotent: `writeFingerprints` passes raw tokens, but callers may pass an already
  // normalized stream. `I` and `L` themselves must survive (mapping `L` to `I` would
  // collapse literal and identifier structure).
  if (token === 'I' || token === 'L') return token;
  if (NUMBER_RE.test(token)) return 'L';
  if (IDENTIFIER_RE.test(token)) return 'I';
  return token;
}

/** Tokenize a source body: identifiers, numbers and punctuation runs. */
function tokenize(body: string): string[] {
  return body.match(TOKEN_RE) ?? [];
}

/**
 * Deterministic 64-bit SimHash over the (normalized) tokens, hex-encoded to 16 chars.
 * Identifier names are replaced by `I` and numeric literals by `L`, so two bodies with
 * the same structure hash identically regardless of what they are named.
 */
export function simhash(tokens: string[]): string {
  const weights = new Int32Array(64);
  for (const raw of tokens) {
    const h = fnv1a64(normalizeToken(raw));
    for (let bit = 0; bit < 64; bit++) {
      const mask = 1n << BigInt(bit);
      weights[bit] = (weights[bit] ?? 0) + ((h & mask) === 0n ? -1 : 1);
    }
  }

  let hash = 0n;
  for (let bit = 0; bit < 64; bit++) {
    if ((weights[bit] ?? 0) > 0) hash |= 1n << BigInt(bit);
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
  const writeAll = db.transaction(() => {
    for (const symbol of symbols) {
      const start = Math.max(0, symbol.startLine);
      const end = Math.min(lines.length - 1, symbol.endLine);
      if (end < start) continue;
      const body = lines.slice(start, end + 1).join('\n');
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
