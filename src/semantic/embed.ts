import type Database from 'better-sqlite3';
import { sha256 } from '../fingerprint.js';
import {
  buildCorpus,
  entityDocs,
  firstLine,
  markdownChunks,
  moduleCards,
  symbolDocs,
  type SemanticDoc,
} from './knowledge.js';
import {
  ensureVecTables,
  deleteVecRow,
  EMBEDDING_DIM,
  type VecTable,
} from './vec.js';
import {
  type Embedder,
  getEmbedder,
  resolveModelName,
  hasCachedModel,
  FETCH_MODEL_COMMAND,
} from './embedder.js';
import {
  loadSemanticConfig,
  DEFAULT_SEMANTIC_CONFIG,
} from './config.js';

// Hash-guarded embedding lifecycle (D-25/D-26/D-21b). Doc texts are pure
// functions of db rows (+ one fs read per markdown file), so staleness is
// decidable with sha256 alone — the model is loaded lazily, only when stale
// docs actually need embedding (D-26c).

export interface EmbedResult {
  embedded: number;
  skipped: number;
  model: string;
  dim: number;
  corpusCounts: { entity: number; symbol: number; module: number; doc: number };
}

export interface EmbedOptions {
  rootDir: string;
  /** Fake/injected embedder — wins over every resolution path (D-24b: unit
   *  tests never touch native code). */
  embedder?: Embedder;
  /** Loader-spy injection (HOOK-04): called with the resolved model name. */
  loader?: (model: string) => Promise<Embedder>;
  /** Explicit model override; default is config-derived (rewired in Task 2
   *  to resolveModelName(loadSemanticConfig(rootDir)), D-24). */
  model?: string;
  /** Explicit local model directory override; default is config-derived the same
   *  way as `model`, so no call site has to thread it (issue #6). */
  modelPath?: string;
  /** Force re-embedding of every doc regardless of hash. */
  full?: boolean;
  /** Set only by an explicit `deepindex embed`/`semantic setup` invocation: authorizes the
   *  repository's own `[semantic] model_path` for this run. Ambient callers (index auto-embed,
   *  session hooks, install, search) leave it unset, because the repository is untrusted. */
  allowRepoModelPath?: boolean;
  /** TEST SEAM (plan 01 F-3): forwarded to ensureVecTables so tests can force
   *  the extension-unavailable degradation without monkey-patching. */
  vecLoadablePath?: string;
}

const KIND_TO_TABLE: Record<SemanticDoc['kind'], VecTable> = {
  entity: 'entity_vecs',
  symbol: 'symbol_vecs',
  module: 'doc_vecs',
  doc: 'doc_vecs',
};

function corpusCounts(corpus: SemanticDoc[]): EmbedResult['corpusCounts'] {
  const counts = { entity: 0, symbol: 0, module: 0, doc: 0 };
  for (const d of corpus) counts[d.kind]++;
  return counts;
}

interface MetaRow {
  kind: string;
  doc_id: string;
  vec_rowid: number;
  hash: string;
  model: string;
  dim: number;
}

/** Pure staleness check — NEVER loads the model (D-26c). Recomputes doc texts
 *  (db-only for entity/symbol/module; one fs read per markdown file) and
 *  compares sha256 against embeddings_meta.hash. Entity rows have sourcePath
 *  null → always hash-checked, cheap since their text comes from db. */
export function stalenessScan(
  db: Database.Database,
  rootDir: string
): {
  stale: Array<{ kind: string; docId: string; sourcePath: string | null }>;
  corpusCounts: EmbedResult['corpusCounts'];
} {
  const corpus = buildCorpus(db, rootDir);
  const meta = db
    .prepare('SELECT kind, doc_id, vec_rowid, hash, model, dim FROM embeddings_meta')
    .all() as MetaRow[];
  const byKey = new Map(meta.map((m) => [`${m.kind}:${m.doc_id}`, m]));
  const stale: Array<{ kind: string; docId: string; sourcePath: string | null }> = [];
  for (const doc of corpus) {
    const existing = byKey.get(`${doc.kind}:${doc.id}`);
    if (!existing || existing.hash !== sha256(doc.text)) {
      stale.push({ kind: doc.kind, docId: doc.id, sourcePath: doc.sourcePath });
    }
  }
  return { stale, corpusCounts: corpusCounts(corpus) };
}

/** Dashboard /api/embed-status payload (plan 03 consumes; UI-SPEC §1.2).
 *  Pure db + fs — NEVER loads the model (D-26c). */
export interface EmbedStatusPayload {
  available: boolean;
  hint?: string;
  model?: string;
  dim?: number;
  lastEmbedAt?: string;
  coverage?: number;
  staleCount?: number;
  corpusCounts: { entity: number; symbol: number; module: number; doc: number };
}

const VEC_TABLE_NAMES = ['entity_vecs', 'symbol_vecs', 'doc_vecs'] as const;

function countVecRows(db: Database.Database): number {
  const existing = new Set(
    (
      db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all() as { name: string }[]
    ).map((r) => r.name)
  );
  let total = 0;
  for (const table of VEC_TABLE_NAMES) {
    if (!existing.has(table)) continue;
    const row = db.prepare(`SELECT COUNT(*) c FROM ${table}`).get() as { c: number };
    total += row.c;
  }
  return total;
}

/** Embedding status for the dashboard: coverage, staleness, model info.
 *  `available` is the shared `ready` state (enabled + model + vec extension +
 *  rows), and the hint is the same degradation reason search/index report. */
export function embedStatus(db: Database.Database, repoPath: string): EmbedStatusPayload {
  const state = semanticState(db, repoPath);
  const scan = stalenessScan(db, repoPath);
  const corpusSize = scan.corpusCounts.entity + scan.corpusCounts.symbol +
    scan.corpusCounts.module + scan.corpusCounts.doc;
  const embeddedRows = (
    db.prepare('SELECT COUNT(*) c FROM embeddings_meta').get() as { c: number }
  ).c;
  const available = state.state === 'ready';
  const lastRow = db
    .prepare('SELECT MAX(embedded_at) m FROM embeddings_meta')
    .get() as { m: number | null };
  const payload: EmbedStatusPayload = {
    available,
    corpusCounts: scan.corpusCounts,
  };
  if (!available) {
    payload.hint =
      state.state === 'lexical-disabled'
        ? 'semantic is disabled — run `deepindex semantic on` to enable it'
        : state.reason;
  }
  payload.model = state.model;
  payload.dim = EMBEDDING_DIM;
  payload.coverage = corpusSize === 0 ? 0 : embeddedRows / corpusSize;
  payload.staleCount = scan.stale.length;
  if (lastRow.m !== null) payload.lastEmbedAt = new Date(lastRow.m).toISOString();
  return payload;
}

/** One warning per reason per process (v0.4.0 degradation contract). */
const warnedSemantic = new Set<string>();

export function warnSemanticOnce(key: string, message: string): void {
  if (warnedSemantic.has(key)) return;
  warnedSemantic.add(key);
  console.error(message);
}

/** Test seam: forget the per-process warnings so a test can assert the first one. */
export function resetSemanticWarnings(): void {
  warnedSemantic.clear();
}

export type SemanticStateName = 'ready' | 'lexical-disabled' | 'lexical-uncached' | 'degraded';

/**
 * The one trust decision for a local model directory (SEC-05).
 *
 * `[semantic] model_path` lives in the repository, so it is attacker-controlled: a checkout can
 * ship ONNX weights. Only the user's environment (`DEEPINDEX_MODEL_PATH`) or an explicit
 * invocation (`deepindex embed`, `semantic setup --model-path`) may authorize loading it.
 * Everything ambient — index auto-embed, the session-start hook, install, search — must see
 * `undefined` here.
 */
export function trustedModelPath(
  cfg: { modelPath?: string },
  opts: { explicit?: boolean } = {}
): string | undefined {
  if (cfg.modelPath === undefined) return undefined;
  if (opts.explicit === true) return cfg.modelPath;
  return process.env.DEEPINDEX_MODEL_PATH?.trim() ? cfg.modelPath : undefined;
}

/** One degradation contract for every surface (v0.4.0): search, index, MCP,
 *  dashboard and `semantic status` classify the same four states. */
export interface SemanticState {
  state: SemanticStateName;
  enabled: boolean;
  cached: boolean;
  model: string;
  /** Configured local dir, for diagnostics. Loading it still requires `modelPathTrusted`. */
  modelPath?: string;
  /** Whether an ambient load may use `modelPath` (env-authorized or explicit). */
  modelPathTrusted: boolean;
  vectors: number;
  vecOk: boolean;
  reason?: string;
}

/** Classify the semantic layer without loading the model. `ready` requires an
 *  enabled config, an available model, a usable vec extension and at least one
 *  embedded row; every other state names why the lexical path is in effect. */
export function semanticState(
  db: Database.Database | null,
  repoPath: string,
  opts: { modelAvailable?: boolean } = {}
): SemanticState {
  const cfg = loadSemanticConfig(repoPath) ?? DEFAULT_SEMANTIC_CONFIG;
  const model = resolveModelName(cfg);
  // An injected embedder/loader is the model for this run (tests, and any
  // caller that supplies one); otherwise the cache/local export decides.
  const cached = opts.modelAvailable === true || hasCachedModel(model, cfg.modelPath);
  const base = {
    enabled: cfg.enabled,
    cached,
    model,
    modelPathTrusted: trustedModelPath(cfg) !== undefined,
    vectors: 0,
    vecOk: false,
  };
  const state = (name: SemanticStateName, extra: Partial<SemanticState> = {}): SemanticState => ({
    ...base,
    state: name,
    ...(cfg.modelPath ? { modelPath: cfg.modelPath } : {}),
    ...extra,
  });

  if (!cfg.enabled) return state('lexical-disabled');
  if (!cached) {
    return state('lexical-uncached', {
      reason: `semantic is enabled but the model is not cached — run ${FETCH_MODEL_COMMAND}`,
    });
  }
  if (!db) {
    return state('degraded', { reason: 'no index — run `deepindex index <repo>` first' });
  }
  const vectors = (
    db.prepare('SELECT COUNT(*) c FROM embeddings_meta').get() as { c: number }
  ).c;
  // Check before touching the extension: the common "nothing embedded yet"
  // state must not create vec tables (status stays a read).
  if (vectors === 0) {
    return state('degraded', {
      vectors,
      vecOk: false,
      reason: 'no embedded docs — run `deepindex embed` to build the vector layer',
    });
  }
  const cap = ensureVecTables(db);
  if (!cap.ok) return state('degraded', { vectors, reason: cap.error });
  if (countVecRows(db) === 0) {
    return state('degraded', {
      vectors,
      vecOk: true,
      reason: 'embeddings_meta is populated but the vec tables are empty — run `deepindex embed --full`',
    });
  }
  return state('ready', { vectors, vecOk: true });
}

/** D-26b auto-embed gate, run after index and git-sync. Uses the same
 *  `semanticState` as search/status: disabled stays silent; uncached and
 *  degraded warn once per process; otherwise stale docs are embedded. Never
 *  downloads — there is no network outside setup/install (D-23). The model
 *  loads lazily, only when stalenessScan finds changed docs (D-26c).
 *  `opts.loader` is a test pass-through to embed(). */
export async function autoEmbedStep(
  db: Database.Database,
  repoPath: string,
  opts: { loader?: (m: string) => Promise<Embedder>; mode?: 'auto' | 'force' | 'off' } = {}
): Promise<void> {
  if (opts.mode === 'off') return;
  const state = semanticState(db, repoPath);
  if (state.state === 'lexical-disabled') return; // never opted in: stay quiet
  // SEC-05: a repo-shipped `[semantic] model_path` is untrusted input. Indexing a
  // hostile repository must not make onnxruntime load its weights silently; only the
  // user-controlled env var (or an explicit `deepindex embed`) may do that.
  if (state.modelPath !== undefined && !process.env.DEEPINDEX_MODEL_PATH?.trim()) {
    warnSemanticOnce(
      'repo-model-path',
      'deepindex: [semantic] model_path is repository-supplied and is not auto-loaded — ' +
        'run `deepindex embed` or set DEEPINDEX_MODEL_PATH to use it'
    );
    return;
  }
  if (!state.cached) {
    if (opts.mode === 'force') {
      warnSemanticOnce(
        'uncached-forced',
        'deepindex: --embed needs a cached model — run `deepindex semantic setup` first'
      );
      return;
    }
    warnSemanticOnce(
      'uncached',
      `deepindex: ${state.reason ?? 'semantic is enabled but the model is not cached'}`
    );
    return;
  }
  const scan = stalenessScan(db, repoPath);
  if (scan.stale.length > 0) {
    await embed(db, { rootDir: repoPath, loader: opts.loader });
  } else if (!state.vecOk) {
    warnSemanticOnce(
      'degraded',
      `deepindex: semantic degraded (${state.reason ?? state.state}) — lexical results`
    );
  }
}

/** Hash-guarded incremental embedding (POC embed.mjs pattern, EMBD-01/05):
 *  embed every stale doc, skip the rest. Model/dim mismatch against
 *  embeddings_meta forces a full re-embed with a warning (D-21b) — never
 *  silent reuse. Returns early with vec tables untouched when the sqlite-vec
 *  extension is unavailable (SRSR-03 degradation). */
const EMBED_BATCH_SIZE = 8;

export async function embed(
  db: Database.Database,
  opts: EmbedOptions
): Promise<EmbedResult> {
  // CONFIG-AWARE model default (D-24): a `[semantic] model = bge` user gets
  // bge end-to-end without ANY call site threading model — the embed verb,
  // autoEmbedStep and the sessionStart chain all call embed() with no model
  // and inherit this resolution.
  const cfg = loadSemanticConfig(opts.rootDir);
  const model = opts.model ?? resolveModelName(cfg);
  // Same config-aware default as `model`: a repo that configures `model_path` gets it
  // end-to-end without any caller passing it (issue #6).
  const modelPath =
    opts.modelPath ?? trustedModelPath(cfg, { explicit: opts.allowRepoModelPath === true });

  // REVIEW-FIX W2: capability check moved BEFORE the empty-stale early return —
  // orphan purge below must run even when nothing is stale (deleted/renamed
  // docs otherwise orphan their meta+vec rows forever).
  const cap = ensureVecTables(db, opts.vecLoadablePath);
  if (!cap.ok) {
    // Degraded path only: nothing is embedded, so one corpus array is fine here.
    const corpus = buildCorpus(db, opts.rootDir);
    console.warn(`embed: ${cap.error} — embedding disabled this run`);
    return {
      embedded: 0,
      skipped: corpus.length,
      model,
      dim: EMBEDDING_DIM,
      corpusCounts: corpusCounts(corpus),
    };
  }

  const metaRows = db
    .prepare('SELECT kind, doc_id, vec_rowid, hash, model, dim FROM embeddings_meta')
    .all() as MetaRow[];
  const byKey = new Map(metaRows.map((m) => [`${m.kind}:${m.doc_id}`, m]));

  // REVIEW-FIX W2: mismatch wipes ALL rows first — rows recorded under the old
  // model/dim are invalid even when their doc still exists, so a purge-by-
  // absence alone could never converge (mismatch would stay true forever).
  // The full re-embed below then repopulates from scratch and the hash guard
  // converges on the next run.
  if (metaRows.some((m) => m.model !== model || m.dim !== EMBEDDING_DIM)) {
    console.warn('embed: model/dim mismatch — re-embedding all docs');
    db.transaction(() => {
      for (const m of metaRows) deleteVecRow(db, KIND_TO_TABLE[m.kind as SemanticDoc['kind']], m.vec_rowid);
      db.prepare('DELETE FROM embeddings_meta').run();
    })();
  }

  const upsertMeta = db.prepare(
    `INSERT INTO embeddings_meta (kind, doc_id, vec_rowid, hash, model, dim, source_path, embedded_at, label, snippet)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(kind, doc_id) DO UPDATE SET
       vec_rowid = excluded.vec_rowid,
       hash = excluded.hash,
       model = excluded.model,
       dim = excluded.dim,
       source_path = excluded.source_path,
       embedded_at = excluded.embedded_at,
       label = excluded.label,
       snippet = excluded.snippet`
  );
  const selectMeta = db.prepare(
    'SELECT vec_rowid FROM embeddings_meta WHERE kind = ? AND doc_id = ?'
  );

  // Bounded embedder calls, one transaction per chunk. Streaming happens at three
  // levels: kinds are built lazily, symbols arrive in pages, and every page is
  // embedded in 64-doc chunks. The corpus array the old version built up front no
  // longer exists, so peak memory is one page plus one chunk.
  const counts = { entity: 0, symbol: 0, module: 0, doc: 0 };
  const corpusKeys = new Set<string>();
  let total = 0;
  let skipped = 0;
  let embedded = 0;
  let chunksDone = 0;
  let embedderPromise: Promise<Embedder> | null = null;
  const getEmbedderLazy = (): Promise<Embedder> =>
    (embedderPromise ??= getEmbedder(model, {
      modelPath,
      embedder: opts.embedder,
      loader: opts.loader,
    }));

  const embedDocs = async (kind: SemanticDoc['kind'], docs: SemanticDoc[]): Promise<void> => {
    counts[kind] += docs.length;
    total += docs.length;
    const stale: SemanticDoc[] = [];
    for (const doc of docs) {
      corpusKeys.add(`${doc.kind}:${doc.id}`);
      const existing = byKey.get(`${doc.kind}:${doc.id}`);
      const nowMismatched =
        existing && (existing.model !== model || existing.dim !== EMBEDDING_DIM);
      if (!opts.full && existing && existing.hash === sha256(doc.text) && !nowMismatched) {
        skipped++;
        continue;
      }
      stale.push(doc);
    }
    if (stale.length === 0) return;
    console.log(`embedding ${stale.length} ${kind} docs`);
    const embedder = await getEmbedderLazy();
    const table = KIND_TO_TABLE[kind];
    for (let start = 0; start < stale.length; start += EMBED_BATCH_SIZE) {
      const batch = stale.slice(start, start + EMBED_BATCH_SIZE);
      const vectors = await embedder.embed(batch.map((d) => d.text));
      const insertVec = db.prepare(`INSERT INTO ${table}(embedding) VALUES (?)`);
      db.transaction(() => {
        for (const [i, doc] of batch.entries()) {
          const existing = selectMeta.get(kind, doc.id) as
            | { vec_rowid: number }
            | undefined;
          if (existing) deleteVecRow(db, table, existing.vec_rowid);
          const buf = Buffer.from(new Float32Array(vectors[i]!).buffer);
          const info = insertVec.run(buf);
          const rowid = Number(info.lastInsertRowid);
          upsertMeta.run(
            kind,
            doc.id,
            rowid,
            sha256(doc.text),
            model,
            EMBEDDING_DIM,
            doc.sourcePath,
            Date.now(),
            doc.label,
            firstLine(doc.text)
          );
          embedded++;
        }
      })();
      chunksDone++;
      if (chunksDone % 8 === 0) console.log(`embed: ${embedded} docs`);
    }
  };

  await embedDocs('entity', entityDocs(db));
  const SYMBOL_PAGE = 2_000;
  for (let offset = 0; ; offset += SYMBOL_PAGE) {
    const page = symbolDocs(db, { limit: SYMBOL_PAGE, offset });
    if (page.length === 0) break;
    await embedDocs('symbol', page);
  }
  await embedDocs('module', moduleCards(db));
  await embedDocs('doc', markdownChunks(opts.rootDir));

  // Orphan purge last: the key set is complete only after the streamed corpus has
  // been visited. Rows whose doc no longer exists lose their vec row too, so a
  // deleted doc stops consuming KNN k-slots and coverage converges.
  db.transaction(() => {
    const del = db.prepare('DELETE FROM embeddings_meta WHERE kind = ? AND doc_id = ?');
    for (const m of metaRows) {
      if (corpusKeys.has(`${m.kind}:${m.doc_id}`)) continue;
      const table = KIND_TO_TABLE[m.kind as SemanticDoc['kind']];
      if (table) deleteVecRow(db, table, m.vec_rowid);
      del.run(m.kind, m.doc_id);
    }
  })();

  return {
    embedded,
    skipped,
    model,
    dim: EMBEDDING_DIM,
    corpusCounts: counts,
  };
}
