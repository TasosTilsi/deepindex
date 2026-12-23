// Phase 2: Retrieval — tokenize, tfidf, retrieve. Hybrid ranking = 0.6*tfidf + 0.4*graphProximity.

import type Database from 'better-sqlite3';
import { getSymbolByName, getDependents } from './graph/symbol-graph.js';
import { pathNoiseFactor } from './graph/path-noise.js';
import { escapeLike } from './graph/query.js';
import { readTextWithin } from './fs-safe.js';
import type { RetrieveHit, RetrieveSymbol } from './types.js';

export const DEFAULT_TOP_K = 10;

export function tokenize(text: string): string[] {
  if (!text) return [];
  // Split camelCase and PascalCase before lowercasing: a path token like
  // `FileViewer` must match the words "file" and "viewer", which it never did
  // as the single token `fileviewer`.
  const separated = text
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2');
  const lower = separated.toLowerCase();
  const parts = lower.split(/[^a-z0-9_]+/);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const p of parts) {
    if (p.length <= 1) continue;
    if (seen.has(p)) continue;
    seen.add(p);
    out.push(p);
  }
  return out;
}

/** Light plural variants (DI-08a): each token plus its plural-stripped form
 *  when plausible (len > 3, ends in 's' but not 'ss'). ADDITIVE only — the
 *  raw token is always tried, so exact behavior is never narrowed. */
function seedVariants(tokens: string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const t of tokens) {
    if (!seen.has(t)) {
      seen.add(t);
      out.push(t);
    }
    if (t.length > 3 && t.endsWith('s') && !t.endsWith('ss')) {
      const stripped = t.slice(0, -1);
      if (!seen.has(stripped)) {
        seen.add(stripped);
        out.push(stripped);
      }
    }
  }
  return out;
}

export function tfidf(query: string[], docs: string[][]): number[] {
  const N = docs.length;
  const df = new Map<string, number>();
  for (const d of docs) {
    const uniq = new Set(d);
    for (const t of uniq) {
      if (query.includes(t)) {
        df.set(t, (df.get(t) ?? 0) + 1);
      }
    }
  }
  const scores: number[] = new Array(N).fill(0);
  for (let i = 0; i < N; i++) {
    const d = docs[i];
    if (!d) continue;
    const tf = new Map<string, number>();
    for (const t of d) tf.set(t, (tf.get(t) ?? 0) + 1);
    let s = 0;
    for (const t of query) {
      const f = tf.get(t) ?? 0;
      if (f === 0) continue;
      const dfreq = df.get(t) ?? 0;
      // Smoothed IDF: log(1 + N / (1 + df)) — never NaN.
      const idf = Math.log(1 + N / (1 + dfreq));
      s += (1 + Math.log(f)) * idf;
    }
    scores[i] = s;
  }
  return scores;
}

interface SymbolLite {
  id: number;
  fileId: number;
  name: string;
  kind: string;
  startLine: number;
  endLine: number;
  exported: boolean;
}

export function retrieve(
  db: Database.Database,
  query: string,
  opts: { topK?: number; repoPath?: string } = {}
): RetrieveHit[] {
  const topK = opts.topK ?? DEFAULT_TOP_K;
  const tokens = tokenize(query);
  if (tokens.length === 0) return [];

  // 1) Find seed symbols. Combine exact-match (case-insensitive) with LIKE
  // substring match, probing light plural variants of each token additively
  // (DI-08a). File PATHS seed too — a symbol-free file (config, .properties)
  // is reachable via a path term instead of being invisible to retrieve.
  const seedTerms = seedVariants(tokens);
  const seedSymbolIds = new Set<number>();
  const allSeedRows: SymbolLite[] = [];
  const fileDepth = new Map<number, number>();
  const pathLike = db.prepare(`SELECT id FROM files WHERE LOWER(path) LIKE ? ESCAPE '\\'`);
  for (const t of seedTerms) {
    const exact = getSymbolByName(db, t);
    for (const r of exact) {
      if (seedSymbolIds.has(r.id)) continue;
      seedSymbolIds.add(r.id);
      allSeedRows.push({
        id: r.id,
        fileId: r.file_id,
        name: r.name,
        kind: r.kind,
        startLine: r.start_line,
        endLine: r.end_line,
        exported: r.exported === 1,
      });
    }
    const like = db
      .prepare(
        `SELECT id, file_id, name, kind, start_line, end_line, exported
         FROM symbols WHERE LOWER(name) LIKE ? ESCAPE '\\'`
      )
      .all(`%${escapeLike(t)}%`) as {
        id: number;
        file_id: number;
        name: string;
        kind: string;
        start_line: number;
        end_line: number;
        exported: number;
      }[];
    for (const r of like) {
      if (seedSymbolIds.has(r.id)) continue;
      seedSymbolIds.add(r.id);
      allSeedRows.push({
        id: r.id,
        fileId: r.file_id,
        name: r.name,
        kind: r.kind,
        startLine: r.start_line,
        endLine: r.end_line,
        exported: r.exported === 1,
      });
    }
    for (const r of pathLike.all(`%${escapeLike(t)}%`) as { id: number }[]) {
      if (!fileDepth.has(r.id)) fileDepth.set(r.id, 0);
    }
  }
  if (seedSymbolIds.size === 0 && fileDepth.size === 0) return [];

  // 2) Graph BFS: depth 1 + depth 2 dependents. Bucket by depth.
  for (const s of allSeedRows) {
    if (!fileDepth.has(s.fileId)) fileDepth.set(s.fileId, 0);
  }
  for (const s of allSeedRows) {
    const d1 = getDependents(db, s.id, 1);
    for (const id of d1) {
      const row = db
        .prepare('SELECT file_id FROM symbols WHERE id = ?')
        .get(id) as { file_id: number } | undefined;
      if (row && !fileDepth.has(row.file_id)) fileDepth.set(row.file_id, 1);
    }
    const d2 = getDependents(db, s.id, 2);
    for (const id of d2) {
      const row = db
        .prepare('SELECT file_id FROM symbols WHERE id = ?')
        .get(id) as { file_id: number } | undefined;
      if (row && !fileDepth.has(row.file_id)) fileDepth.set(row.file_id, 2);
    }
  }
  const fileIds = [...fileDepth.keys()];

  // 2b) Additive counts per hit file, in two grouped queries (never per symbol):
  //     usageCount = occurrence rows located in the file;
  //     callerCount = resolved rows targeting symbols declared in the file.
  const filePlaceholders = fileIds.map(() => '?').join(',');
  const usageCounts = new Map<number, number>();
  const usageRows = db
    .prepare(
      `SELECT file_id AS fileId, COUNT(*) AS count
         FROM symbol_refs
        WHERE file_id IN (${filePlaceholders})
        GROUP BY file_id`
    )
    .all(...fileIds) as { fileId: number; count: number }[];
  for (const row of usageRows) usageCounts.set(row.fileId, row.count);

  const callerCounts = new Map<number, number>();
  const callerRows = db
    .prepare(
      `SELECT s.file_id AS fileId, COUNT(*) AS count
         FROM symbol_refs r
         JOIN symbols s ON s.id = r.target_symbol_id
        WHERE s.file_id IN (${filePlaceholders})
        GROUP BY s.file_id`
    )
    .all(...fileIds) as { fileId: number; count: number }[];
  for (const row of callerRows) callerCounts.set(row.fileId, row.count);

  // 3) Build docs for tfidf: file path tokens + exported symbol name tokens.
  const fileRows = db
    .prepare(
      `SELECT id, path FROM files WHERE id IN (${fileIds.map(() => '?').join(',')})`
    )
    .all(...fileIds) as { id: number; path: string }[];
  const filePathById = new Map<number, string>(fileRows.map((f) => [f.id, f.path]));

  const symbolRows = db
    .prepare(
      `SELECT id, file_id, name, kind, start_line, end_line, exported
       FROM symbols WHERE file_id IN (${fileIds.map(() => '?').join(',')})`
    )
    .all(...fileIds) as {
      id: number;
      file_id: number;
      name: string;
      kind: string;
      start_line: number;
      end_line: number;
      exported: number;
    }[];
  const symbolsByFile = new Map<number, RetrieveSymbol[]>();
  for (const s of symbolRows) {
    const arr = symbolsByFile.get(s.file_id) ?? [];
    arr.push({
      id: s.id,
      name: s.name,
      kind: s.kind,
      startLine: s.start_line,
      endLine: s.end_line,
      exported: s.exported === 1,
    });
    symbolsByFile.set(s.file_id, arr);
  }

  const docs: string[][] = fileIds.map((fid) => {
    const path = filePathById.get(fid) ?? '';
    const pathTokens = tokenize(path);
    const symTokens = (symbolsByFile.get(fid) ?? []).flatMap((s) => tokenize(s.name));
    return [...pathTokens, ...symTokens];
  });

  // 4) Compute scores.
  const tf = tfidf(tokens, docs);
  const ranked: { fileId: number; score: number; symbols: RetrieveSymbol[] }[] =
    fileIds.map((fid, i) => {
      const depth = fileDepth.get(fid) ?? 3;
      const proximity = 1 / (1 + depth);
      // Noise penalty: tests and vendored/generated paths still compete, but a
      // genuinely better source match always outranks them on equal footing.
      const noise = pathNoiseFactor(filePathById.get(fid) ?? '');
      const score = (0.6 * (tf[i] ?? 0) + 0.4 * proximity) * noise;
      return {
        fileId: fid,
        score,
        symbols: symbolsByFile.get(fid) ?? [],
      };
    });
  ranked.sort((a, b) => b.score - a.score);
  const top = ranked.slice(0, topK);

  return top.map((r) => {
    const path = filePathById.get(r.fileId) ?? '';
    const summary = buildSummary(opts.repoPath, path, r.symbols);
    return {
      path,
      score: r.score,
      symbols: r.symbols,
      summary,
      usageCount: usageCounts.get(r.fileId) ?? 0,
      callerCount: callerCounts.get(r.fileId) ?? 0,
    };
  });
}

function buildSummary(
  repoPath: string | undefined,
  relPath: string,
  symbols: RetrieveSymbol[]
): string {
  if (!repoPath || !relPath) return '';
  let text: string;
  try {
    // `relPath` is a stored row, so a shipped database can point it outside the
    // repository. The summary must answer with nothing rather than leak a file.
    text = readTextWithin(repoPath, relPath);
  } catch {
    return '';
  }
  const lines = text.split('\n');
  // Build incrementally and cap each excerpt: a minified file is one enormous line,
  // and joining thousands of full-line excerpts exceeds the JS string limit.
  let summary = '';
  for (const s of symbols) {
    if (summary.length > 200) break;
    let excerpt = s.name;
    if (s.startLine >= 0 && s.endLine >= s.startLine) {
      // Symbol rows are 0-based tree-sitter rows; slice end is exclusive.
      const start = s.startLine;
      const end = Math.min(s.endLine + 1, lines.length);
      const slice = lines.slice(start, end);
      const found = slice.find(
        (l) => /^\s*([^/\s#*].*)$/.test(l) && !/^\s*(\/\/|\/\*|\*|#)/.test(l)
      );
      if (found) excerpt = found.trim().slice(0, 120);
    }
    if (summary !== '') summary += ' | ';
    summary += excerpt;
  }
  if (summary.length > 200) summary = summary.slice(0, 197) + '...';
  return summary;
}
