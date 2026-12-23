import Database from 'better-sqlite3';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

// v12: `local_bindings` is rebuilt with file ownership and lexical scope spans, and a
// `graph_format` marker (below) records which build wrote the parsed rows. The table is
// disposable: the version bump forces one re-parse that refills it from source.
const SCHEMA_VERSION = 12;
export { SCHEMA_VERSION };

const SCHEMA_V2 = `
CREATE TABLE IF NOT EXISTS health_signals (
  key TEXT PRIMARY KEY,
  value REAL NOT NULL,
  source TEXT,
  updated_at INTEGER NOT NULL
);
`;

const SCHEMA_V3 = `
CREATE TABLE IF NOT EXISTS sql_queries (
  id INTEGER PRIMARY KEY,
  query_text TEXT NOT NULL,
  file_id INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS query_tables (
  query_id INTEGER NOT NULL REFERENCES sql_queries(id) ON DELETE CASCADE,
  table_name TEXT NOT NULL,
  PRIMARY KEY (query_id, table_name)
);
CREATE INDEX IF NOT EXISTS idx_query_tables_name ON query_tables(table_name);
CREATE INDEX IF NOT EXISTS idx_sql_queries_file ON sql_queries(file_id);
`;

// Phase 5: Git-History Knowledge Graph (schema v5). Temporal KG tables —
// commits, commit_files (link to existing files), entities, entity_symbols
// (link to existing symbols), backlinks, metadata, entities_fts + triggers.
const SCHEMA_V5 = `
CREATE TABLE IF NOT EXISTS commits (
  sha TEXT PRIMARY KEY,
  message TEXT NOT NULL,
  author TEXT NOT NULL,
  author_date TEXT NOT NULL,
  committer_date TEXT NOT NULL,
  insertions INTEGER NOT NULL DEFAULT 0,
  deletions INTEGER NOT NULL DEFAULT 0,
  parent_sha TEXT,
  commit_type TEXT NOT NULL DEFAULT 'other'
);
CREATE TABLE IF NOT EXISTS commit_files (
  commit_sha TEXT NOT NULL REFERENCES commits(sha) ON DELETE CASCADE,
  file_id INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
  PRIMARY KEY (commit_sha, file_id)
);
CREATE INDEX IF NOT EXISTS idx_commit_files_file ON commit_files(file_id);
CREATE TABLE IF NOT EXISTS entities (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL CHECK(type IN ('decision','bug_fix','pattern','tech_debt','concept','breaking_change','security_fix','workflow')),
  name TEXT NOT NULL,
  content TEXT NOT NULL DEFAULT '',
  commit_sha TEXT REFERENCES commits(sha),
  tags TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  last_seen TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_entities_type ON entities(type);
CREATE INDEX IF NOT EXISTS idx_entities_name ON entities(name);
CREATE TABLE IF NOT EXISTS entity_symbols (
  entity_id TEXT NOT NULL REFERENCES entities(id) ON DELETE CASCADE,
  symbol_id INTEGER NOT NULL REFERENCES symbols(id) ON DELETE CASCADE,
  PRIMARY KEY (entity_id, symbol_id)
);
CREATE INDEX IF NOT EXISTS idx_entity_symbols_symbol ON entity_symbols(symbol_id);
CREATE TABLE IF NOT EXISTS backlinks (
  from_id TEXT NOT NULL REFERENCES entities(id) ON DELETE CASCADE,
  to_id TEXT NOT NULL REFERENCES entities(id) ON DELETE CASCADE,
  relationship TEXT NOT NULL,
  context TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (from_id, to_id, relationship)
);
CREATE INDEX IF NOT EXISTS idx_backlinks_to ON backlinks(to_id);
CREATE TABLE IF NOT EXISTS metadata (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE VIRTUAL TABLE IF NOT EXISTS entities_fts USING fts5(
  name,
  content,
  content=entities,
  content_rowid=rowid,
  tokenize='porter unicode61'
);
CREATE TRIGGER IF NOT EXISTS entities_fts_ai AFTER INSERT ON entities BEGIN
  INSERT INTO entities_fts(rowid, name, content) VALUES (new.rowid, new.name, new.content);
END;
CREATE TRIGGER IF NOT EXISTS entities_fts_ad AFTER DELETE ON entities BEGIN
  INSERT INTO entities_fts(entities_fts, rowid, name, content) VALUES('delete', old.rowid, old.name, old.content);
END;
CREATE TRIGGER IF NOT EXISTS entities_fts_au AFTER UPDATE ON entities BEGIN
  INSERT INTO entities_fts(entities_fts, rowid, name, content) VALUES('delete', old.rowid, old.name, old.content);
  INSERT INTO entities_fts(rowid, name, content) VALUES (new.rowid, new.name, new.content);
END;
`;

// Phase 8: Semantic Retrieval & Embeddings (schema v6). PLAIN SQL ONLY — the
// vec0 virtual tables (entity_vecs/symbol_vecs/doc_vecs) are created lazily by
// src/semantic/vec.ts#ensureVecTables, which loads the sqlite-vec extension per
// connection. initDb must NEVER require the extension: readonly cache readers
// (src/cache.ts#cacheStats) and serve db copies (src/serve.ts) open connections
// that must keep working without it. embeddings_meta maps each embedded doc to its
// vec0 rowid (auto-rowid inserts only — declared-PK inserts are broken in
// sqlite-vec 0.1.9) and records the model/dim per row.
/**
 * V7: the requirements tables move into the shared schema (issue #7/#15). They used to be
 * created only by initRequirementsDb, which the two requirements verbs call — so a database
 * that never ran one had no such table, and any other surface touching requirements (the MCP
 * get_entity fallback, for instance) would fail with "no such table". Exported so
 * requirements/setup.ts execs the same DDL instead of keeping a second copy.
 */
export const REQUIREMENTS_DDL = `
CREATE TABLE IF NOT EXISTS requirements (
  id TEXT PRIMARY KEY,
  title TEXT,
  description TEXT,
  source TEXT,
  status TEXT
);
CREATE TABLE IF NOT EXISTS atomic_requirements (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  req_id TEXT,
  statement TEXT,
  type TEXT,
  "order" INTEGER,
  FOREIGN KEY(req_id) REFERENCES requirements(id)
);
`;

const SCHEMA_V7 = REQUIREMENTS_DDL;

/**
 * V8: the reference graph. `symbol_refs` stores one row per identifier occurrence of an indexed
 * name (calls, constructions, inheritance clauses, type references and plain usages), with the
 * enclosing declaration, an optional receiver/receiver_type and the resolution outcome.
 * `symbol_fingerprints` stores only a SimHash and token count — never source bodies. Both cascade
 * on file/symbol deletion. Plain SQL only: initDb must never need the sqlite-vec extension.
 */
const SCHEMA_V8 = `
CREATE TABLE IF NOT EXISTS symbol_refs (
  id               INTEGER PRIMARY KEY,
  file_id          INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
  from_symbol_id   INTEGER REFERENCES symbols(id) ON DELETE CASCADE,
  name             TEXT NOT NULL,
  kind             TEXT NOT NULL,
  start_line       INTEGER NOT NULL,
  start_col        INTEGER NOT NULL,
  end_line         INTEGER NOT NULL,
  end_col          INTEGER NOT NULL,
  receiver         TEXT,
  receiver_type    TEXT,
  target_symbol_id INTEGER REFERENCES symbols(id) ON DELETE SET NULL,
  confidence       TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_refs_file   ON symbol_refs(file_id);
CREATE INDEX IF NOT EXISTS idx_refs_target ON symbol_refs(target_symbol_id);
CREATE INDEX IF NOT EXISTS idx_refs_from   ON symbol_refs(from_symbol_id);
CREATE INDEX IF NOT EXISTS idx_refs_name   ON symbol_refs(name);
CREATE TABLE IF NOT EXISTS symbol_fingerprints (
  symbol_id   INTEGER PRIMARY KEY REFERENCES symbols(id) ON DELETE CASCADE,
  hash        TEXT NOT NULL,
  token_count INTEGER NOT NULL
);
-- Pre-v8 writers did not enforce edge uniqueness, so an existing store may hold duplicate rows.
-- Collapse them before the unique index is created; otherwise the migration would fail and the
-- database could not be opened at all. Idempotent.
DELETE FROM edges
 WHERE id NOT IN (SELECT MIN(id) FROM edges GROUP BY from_symbol_id, to_symbol_id, kind);
CREATE UNIQUE INDEX IF NOT EXISTS idx_edges_unique
  ON edges(from_symbol_id, to_symbol_id, kind);
`;

/**
 * V9: scope-aware resolution. `local_bindings` records every parameter and local
 * declaration name with the symbol whose body owns it, so the resolver can leave a
 * bare call unresolved when the name is shadowed by a parameter/local instead of
 * binding it to a same-named function. `import_bindings` records the local name an
 * import binds to a module (`import * as ns`, a default import, Python `import mod`,
 * Rust `use ... as ns` / `mod x`); the resolver uses the namespace forms (schema v9
 * is created here, populated by the build, and needs no further version bump). Both
 * cascade with the rows they describe. Plain SQL
 * only: initDb must never need the sqlite-vec extension.
 */
const SCHEMA_V9 = `
CREATE TABLE IF NOT EXISTS local_bindings (
  id         INTEGER PRIMARY KEY,
  symbol_id  INTEGER NOT NULL REFERENCES symbols(id) ON DELETE CASCADE,
  name       TEXT NOT NULL,
  start_line INTEGER NOT NULL,
  end_line   INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_local_bindings_symbol_name ON local_bindings(symbol_id, name);
CREATE TABLE IF NOT EXISTS import_bindings (
  id             INTEGER PRIMARY KEY,
  file_id        INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
  local_name     TEXT NOT NULL,
  target_file_id INTEGER REFERENCES files(id) ON DELETE CASCADE,
  imported_name  TEXT
);
CREATE INDEX IF NOT EXISTS idx_import_bindings_file ON import_bindings(file_id);
CREATE INDEX IF NOT EXISTS idx_import_bindings_target ON import_bindings(target_file_id);
`;

const SCHEMA_V6 = `
CREATE TABLE IF NOT EXISTS embeddings_meta (
  kind TEXT NOT NULL CHECK(kind IN ('entity','symbol','module','doc')),
  doc_id TEXT NOT NULL,
  vec_rowid INTEGER NOT NULL,
  hash TEXT NOT NULL,
  model TEXT NOT NULL,
  dim INTEGER NOT NULL,
  source_path TEXT,
  embedded_at INTEGER NOT NULL,
  label TEXT NOT NULL DEFAULT '',
  snippet TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (kind, doc_id)
);
CREATE INDEX IF NOT EXISTS idx_embeddings_meta_source
  ON embeddings_meta(source_path) WHERE source_path IS NOT NULL;
`;

/**
 * V12: lexical-scope bindings. The table is DISPOSABLE — the forced re-parse that follows a
 * schema bump rebuilds it from source, so there is nothing to preserve. `symbol_id` is nullable
 * so a binding declared outside every symbol (a top-level callback parameter) is still recorded;
 * `file_id` is the authoritative owner and what re-parsing deletes by.
 *
 * Scope rows/columns are 0-based tree-sitter positions, end-exclusive. `symbol_refs.start_line`
 * is 1-based, so the resolver compares `ref.startLine - 1`.
 */
const SCHEMA_V12 = `
DROP TABLE IF EXISTS local_bindings;
CREATE TABLE local_bindings (
  id               INTEGER PRIMARY KEY,
  file_id          INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
  symbol_id        INTEGER REFERENCES symbols(id) ON DELETE CASCADE,
  name             TEXT NOT NULL,
  start_line       INTEGER NOT NULL,
  start_col        INTEGER NOT NULL,
  end_line         INTEGER NOT NULL,
  end_col          INTEGER NOT NULL,
  scope_start_line INTEGER NOT NULL,
  scope_start_col  INTEGER NOT NULL,
  scope_end_line   INTEGER NOT NULL,
  scope_end_col    INTEGER NOT NULL
);
CREATE INDEX idx_local_bindings_file_name ON local_bindings(file_id, name);
CREATE INDEX idx_local_bindings_symbol ON local_bindings(symbol_id);
`;

/** A store was written by a newer deepindex than this binary understands. The caller must not
 *  run migrations against it: the version block below would otherwise claim an unknown shape. */
export class StoreVersionError extends Error {
  constructor(readonly version: number) {
    super(
      `store schema v${version} is newer than this deepindex (supports v${SCHEMA_VERSION}); ` +
        `use a newer deepindex or a separate --db`
    );
    this.name = 'StoreVersionError';
  }
}

// Phase 8 REVIEW-FIX (finding 3): label + snippet are persisted AT EMBED TIME
// so the search request path resolves hits from embeddings_meta alone — no
// corpus rebuild per query. Same lifecycle as the vector: refreshed on every
// re-embed, so snippet staleness == vector staleness. Fresh v6 DBs get them
// from the CREATE TABLE above; pre-existing v6 DBs via the idempotent ladder.
/** Consumed by buildGraph: the store's stored classifications predate the current code. */
export const REPARSE_REQUIRED_KEY = 'schema_reparse_required';

/** Metadata key: `${schemaVersion}@${setAtMs}` for the build that wrote the parsed rows. An old
 *  binary that parses a file updates `files.parsed_at` but cannot update this marker, so a build
 *  sees `parsed_at > setAt` and re-parses once. */
export const GRAPH_FORMAT_KEY = 'graph_format';

export interface GraphFormat {
  version: number;
  setAt: number;
}

/** The marker the last populated build wrote, or null for a store without one. */
export function getGraphFormat(db: Database.Database): GraphFormat | null {
  try {
    const row = db
      .prepare('SELECT value FROM metadata WHERE key = ?')
      .get(GRAPH_FORMAT_KEY) as { value: string } | undefined;
    if (!row) return null;
    const [version, setAt] = row.value.split('@');
    const parsedVersion = Number(version);
    const parsedSetAt = Number(setAt);
    if (!Number.isFinite(parsedVersion) || !Number.isFinite(parsedSetAt)) return null;
    return { version: parsedVersion, setAt: parsedSetAt };
  } catch {
    // no metadata table: pre-metadata store
    return null;
  }
}

/** Record the build that wrote the parsed rows. `setAt` must be at least every stored
 *  `parsed_at`, or the next build would see its own older marker and re-parse forever. */
export function setGraphFormat(db: Database.Database, setAt: number): void {
  try {
    db.prepare('INSERT OR REPLACE INTO metadata (key, value) VALUES (?, ?)').run(
      GRAPH_FORMAT_KEY,
      `${SCHEMA_VERSION}@${setAt}`
    );
  } catch {
    // no metadata table: nothing to record
  }
}

/** Absolute repository root recorded by the last build. */
export const REPO_ROOT_KEY = 'repo_root';

/** The repository root this store was built from, or null for older stores. */
export function getRepoRoot(db: Database.Database): string | null {
  try {
    const row = db
      .prepare('SELECT value FROM metadata WHERE key = ?')
      .get(REPO_ROOT_KEY) as { value: string } | undefined;
    return row?.value ?? null;
  } catch {
    // no metadata table: pre-metadata store
    return null;
  }
}

/** The indexed repository root, honoring a caller override and falling back to cwd for
 *  stores that predate the metadata root. */
export function repoRootFor(db: Database.Database, override?: string): string {
  return override ?? getRepoRoot(db) ?? process.cwd();
}

/** Record the indexed repository root. Never fatal for pre-metadata stores. */
export function setRepoRoot(db: Database.Database, repoRoot: string): void {
  try {
    db.prepare('INSERT OR REPLACE INTO metadata (key, value) VALUES (?, ?)').run(
      REPO_ROOT_KEY,
      repoRoot
    );
  } catch {
    // no metadata table: nothing to record
  }
}

/** Reset a store that `--rebuild` is about to point at a different root. `files` cascades to the
 *  graph tables; the vec0 tables are deliberately left alone because the extension is not loaded
 *  here and orphan rows are ignored (reads map through `embeddings_meta`). */
export function resetStore(db: Database.Database): void {
  const tables = [
    'backlinks',
    'entity_symbols',
    'entities',
    'commits',
    'files',
    'atomic_requirements',
    'requirements',
    'health_signals',
    'cache',
    'metadata',
    'embeddings_meta',
  ];
  db.transaction(() => {
    for (const table of tables) db.prepare(`DELETE FROM ${table}`).run();
  })();
}

/** Marks the store for one forced re-parse. Never fatal: a database without the metadata table
 *  predates it, and the caller's build simply stays incremental. */
function markStoreStale(db: Database.Database): void {
  try {
    db.prepare('INSERT OR REPLACE INTO metadata (key, value) VALUES (?, ?)').run(
      REPARSE_REQUIRED_KEY,
      String(Date.now())
    );
  } catch {
    // no metadata table: nothing to mark
  }
}

function addColumnIfMissing(db: Database.Database, table: string, column: string, ddl: string): void {
  const cols = db.pragma(`table_info(${table})`) as { name: string }[];
  if (!cols.some((c) => c.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
  }
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS files (
  id INTEGER PRIMARY KEY,
  path TEXT UNIQUE NOT NULL,
  hash TEXT NOT NULL,
  mtime INTEGER NOT NULL,
  size INTEGER NOT NULL,
  language TEXT,
  parsed_at INTEGER
);
CREATE TABLE IF NOT EXISTS symbols (
  id INTEGER PRIMARY KEY,
  file_id INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  kind TEXT NOT NULL,
  start_line INTEGER NOT NULL,
  end_line INTEGER NOT NULL,
  -- V10: 0-based tree-sitter columns. Needed to tell same-line declarations
  -- apart (a one-line class and its method/local share a row span).
  start_col INTEGER NOT NULL DEFAULT 0,
  end_col INTEGER NOT NULL DEFAULT 0,
  exported INTEGER NOT NULL,
  complexity INTEGER DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_symbols_name ON symbols(name);
CREATE INDEX IF NOT EXISTS idx_symbols_file ON symbols(file_id);
CREATE TABLE IF NOT EXISTS imports (
  id INTEGER PRIMARY KEY,
  file_id INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
  source TEXT NOT NULL,
  resolved_file_id INTEGER REFERENCES files(id),
  resolved INTEGER NOT NULL,
  -- 1 = a specifier that cannot have an in-repo target (node builtin,
  -- package id, workspace alias). Explicit so no consumer has to infer it
  -- from a NULL resolved_file_id (issue #8).
  external INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_imports_file ON imports(file_id);
CREATE INDEX IF NOT EXISTS idx_imports_resolved ON imports(resolved_file_id);
CREATE TABLE IF NOT EXISTS edges (
  id INTEGER PRIMARY KEY,
  from_symbol_id INTEGER NOT NULL REFERENCES symbols(id) ON DELETE CASCADE,
  to_symbol_id INTEGER NOT NULL REFERENCES symbols(id) ON DELETE CASCADE,
  kind TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_edges_from ON edges(from_symbol_id);
CREATE INDEX IF NOT EXISTS idx_edges_to ON edges(to_symbol_id);
CREATE TABLE IF NOT EXISTS requirement_code_links (
  symbol_id INTEGER NOT NULL REFERENCES symbols(id) ON DELETE CASCADE,
  req_id TEXT NOT NULL,
  PRIMARY KEY (symbol_id, req_id)
);
CREATE INDEX IF NOT EXISTS idx_req_links_req ON requirement_code_links(req_id);
CREATE TABLE IF NOT EXISTS cache (
  key TEXT PRIMARY KEY,
  content TEXT NOT NULL,
  hash TEXT NOT NULL,
  version INTEGER NOT NULL,
  confidence REAL NOT NULL,
  size INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  last_access INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_cache_last_access ON cache(last_access);
`;

let _db: Database.Database | null = null;

export function initDb(dbPath: string): Database.Database {
  mkdirSync(dirname(dbPath), { recursive: true });
  const db = new Database(dbPath);
  // Read the version BEFORE any pragma or DDL. A store written by a newer deepindex must be
  // refused untouched: switching the journal mode is already a write, and running this
  // package's DDL against an unknown shape could only mis-migrate it.
  const initialVersion = db.pragma('user_version', { simple: true }) as number;
  if (initialVersion > SCHEMA_VERSION) {
    db.close();
    throw new StoreVersionError(initialVersion);
  }
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  // One immediate transaction around the version read, every migration DDL and the version
  // bump. Two processes opening an old store serialize here; the second re-reads user_version
  // after the first commits, sees the new version and skips the DDL (notably the v12 DROP,
  // which would otherwise wipe the first process's freshly rebuilt local_bindings).
  try {
    db.transaction(() => {
      const v = db.pragma('user_version', { simple: true }) as number;
      if (v > SCHEMA_VERSION) throw new StoreVersionError(v);
      db.exec(SCHEMA);
      db.exec(SCHEMA_V2);
      db.exec(SCHEMA_V3);
      db.exec(SCHEMA_V5);
      db.exec(SCHEMA_V6);
      db.exec(SCHEMA_V7);
      // The v8 DDL includes a full-table dedupe DELETE on `edges` and a unique-index build. Running it
      // on every open would take a write lock and scan the edge table on each CLI verb, hook, watcher
      // and dashboard request — and could race concurrent readers with SQLITE_BUSY, since no
      // busy_timeout is configured. Only migrate when the store is older than the version that
      // introduced the DDL; a steady-state store performs no v8/v9 DDL/DML here. `checked_at` stays
      // outside this gate: its table_info guard is a cheap no-op on a migrated store and picks the
      // column up after an interrupted open.
      if (v < 8) db.exec(SCHEMA_V8);
      if (v < 9) db.exec(SCHEMA_V9);
      // V10: source columns for true span containment. Fresh databases get them from the
      // base CREATE TABLE above; this idempotent ALTER ladder upgrades existing stores (and
      // repairs an interrupted open, where user_version is still below 10).
      // Lazy-migration window: until the forced re-parse below actually rebuilds a row, an
      // upgraded store's old symbols carry 0/0 here, so containment falls back to the old
      // line-only rule. The stale marker is what closes that window on the next build.
      if (v < 10) {
        addColumnIfMissing(db, 'symbols', 'start_col', 'start_col INTEGER NOT NULL DEFAULT 0');
        addColumnIfMissing(db, 'symbols', 'end_col', 'end_col INTEGER NOT NULL DEFAULT 0');
      }
      // V12: rebuild `local_bindings` with file ownership and scope spans. Idempotent
      // (DROP IF EXISTS + CREATE), so a crash between the DDL and the version bump simply repeats.
      if (v < 12) db.exec(SCHEMA_V12);
      // Idempotent column migration: `complexity` was added to the base CREATE
      // TABLE, but CREATE TABLE IF NOT EXISTS is a no-op on existing DBs, so a
      // pre-existing .deepindex.db lacks the column. Add it if missing. This is the
      // seed of a versioned migration ladder — extend per-version below as the
      // schema grows.
      const cols = db.pragma('table_info(symbols)') as { name: string }[];
      if (!cols.some((c) => c.name === 'complexity')) {
        db.exec('ALTER TABLE symbols ADD COLUMN complexity INTEGER DEFAULT 0');
      }
      // Phase 8 (D-27c): docstring captured by the parser, persisted per symbol.
      // Same idempotent column-add pattern as `complexity` above.
      if (!cols.some((c) => c.name === 'docstring')) {
        db.exec("ALTER TABLE symbols ADD COLUMN docstring TEXT NOT NULL DEFAULT ''");
      }
      // REVIEW-FIX W3: label/snippet stored at embed time (see SCHEMA_V6 note).
      addColumnIfMissing(db, 'embeddings_meta', 'label', "label TEXT NOT NULL DEFAULT ''");
      addColumnIfMissing(db, 'embeddings_meta', 'snippet', "snippet TEXT NOT NULL DEFAULT ''");
      // Issue #8: import classification. Same idempotent column-add pattern as
      // above, so an existing database picks the column up on open.
      addColumnIfMissing(db, 'imports', 'external', 'external INTEGER NOT NULL DEFAULT 0');
      // Issue #23.2: monotonic freshness. Written for every walked file on every build (changed or
      // not), so health no longer has to fall back to a neutral freshness value when a build is busy.
      // Idempotent column-add: existing DBs pick it up on open.
      addColumnIfMissing(db, 'files', 'checked_at', 'checked_at INTEGER NOT NULL DEFAULT 0');
      if (v < SCHEMA_VERSION) {
        // Order matters: the marker goes first. Bumping `user_version` and only then writing it meant
        // an interruption — or the swallowed failure inside markStoreStale — left a store that claims
        // to be current and is never re-parsed, so the upgrade path silently did nothing. Written this
        // way, a failure leaves the version untouched and the migration simply runs again.
        if (v > 0) markStoreStale(db);
        db.pragma(`user_version = ${SCHEMA_VERSION}`);
        // Issues #8/#16, and the upgrade path both release reviews flagged: a schema bump can change
        // what a STORED value means (imports.external, the resolved flags, a symbol's kind). The hash
        // cache would otherwise keep the old rows forever — an incremental run re-classifies nothing
        // and the score stays wrong, while user_version says the store is current. Marking it stale
        // here lets the next build re-parse once, whichever entry point runs it (the CLI, install, a
        // hook, the watcher, repair), instead of only when someone remembers `--rebuild`.
        // RULE: bump SCHEMA_VERSION whenever a stored classification changes meaning.
      }
    }).immediate();
  } catch (err) {
    db.close();
    throw err;
  }
  _db = db;
  return db;
}

export function getDb(): Database.Database {
  if (!_db) throw new Error('Database not initialized — call initDb() first');
  return _db;
}

export function closeDb(): void {
  if (_db) {
    _db.close();
    _db = null;
  }
}
