# DeepIndex Design

Status: current for **0.4.0**. Where this document and the code disagree, the code wins and the
disagreement is a bug; the gate that verifies the current claims is
[release/v0.4.0-verification.md](release/v0.4.0-verification.md).

## Overview

DeepIndex is a **context engineering framework** for AI coding harnesses. It turns a repository into a persistent, queryable, self-repairing knowledge store. The core idea: **deterministic-first, LLM-optional** — all indexing and retrieval works without an LLM; LLM is configurable enrichment only.

The system is built around a **single SQLite database** (schema v12) that holds four interlinked knowledge layers:

1. **Symbol/import/reference graph** — what the code is, where it is used, and what calls what.
2. **Data-flow graph** — how data moves through the code.
3. **Temporal knowledge graph** — why the code is the way it is (from git history).
4. **Code-intelligence views** — impact, tests, dead exports, cycles, hotspots, architecture, similar symbols, and budgeted explanations computed from the layers above.

---

## Architecture

```
                    ┌─────────────────────────────────────────────┐
                    │              deepindex CLI                  │
                    │  index · retrieve · health · repair · serve  │
                    │  git-index · search · mcp · install · watch  │
                    └───────────────┬─────────────────────────────┘
                                    │
        ┌───────────────┬───────────┴───────────┬────────────────┐
        │               │                       │                │
   ┌────▼────┐    ┌─────▼─────┐          ┌──────▼─────┐    ┌─────▼─────┐
   │  Graph  │    │  Health   │          │  Retrieve  │    │  Repair   │
   │  build  │    │  scoring  │          │  (hybrid)  │    │  (4-stage)│
   └────┬────┘    └─────┬─────┘          └──────┬─────┘    └─────┬─────┘
        │               │                      │                │
        └───────────────┴──────────┬───────────┴────────────────┘
                                   │
                          ┌────────▼────────┐
                          │   SQLite (v12)  │
                          │  one .db store  │
                          └─────────────────┘
```

### Interfaces

| Interface | Description |
|-----------|-------------|
| **CLI** | `deepindex` — all verbs (index, retrieve, health, signal, repair, serve, watch, search, mcp, install; code-intelligence verbs `find`/`usages`/`callers`/`callees`/`impact`/`explain`/`history`/`analyze`; `git-index`/`git-sync`/`sync-requirements`/`check-req-coverage`/`build-graph` and the data-flow verbs are hidden helpers — see USAGE). |
| **HTTP server** | `deepindex serve` — POST `/context` (adapter), GET `/api/*` (dashboard), GET `/` (dashboard static). |
| **Adapter** | Pure-function `adaptClaudeCode` — returns merged context (symbols + data-flow + entities). |
| **MCP server** | MCP server over the merged store (stdio, stderr-only logging, sync-on-read): `deepindex_recall` is the one tool listed by default, the other 13 come back with `DEEPINDEX_MCP_TOOLS=all`. |
| **Hooks** | Claude Code, Codex, OpenCode, DeepSeek Harness — session lifecycle integration. |
| **Dashboard** | React + Vite read-only web dashboard (8 views, including an Architecture view, plus a symbol detail panel opened from Search). |

---

## Data Model (SQLite schema v12)

### Symbol/import/reference graph
- **`files`** — repo-relative path (unique), sha256 hash, mtime, size, language, `checked_at` (monotonic freshness).
- **`symbols`** — name, kind, start/end line and column (`start_col`/`end_col`), exported, complexity, docstring, `file_id` FK. The column span makes containment exact for one-line and same-line sibling declarations.
- **`imports`** — source, resolved flag, `resolved_file_id` FK, external classification.
- **`edges`** — `from_symbol_id` → `to_symbol_id`, kind (`imports`/`calls`/`extends`/`implements`), unique on the triple.
- **`local_bindings`** / **`import_bindings`** — parameter/local names and import aliases (v9), so a shadowing binding or a namespace alias is resolved from scope rather than guessed.
- **`symbol_refs`** — one row per identifier occurrence of an indexed name: kind, span, optional enclosing/from symbol, `receiver`, `receiver_type`, resolved `target_symbol_id`, `confidence` (`exact`/`heuristic`/`unresolved`).
- **`symbol_fingerprints`** — per-symbol 64-bit SimHash and token count; no source bodies.
- **`requirement_code_links`** — `symbol_id` ↔ `req_id` (from `@req` annotations).

### Data-flow
- **`sql_queries`** — query text, `file_id` FK.
- **`query_tables`** — `query_id` ↔ `table_name`.

### Temporal knowledge graph
- **`commits`** — sha, message, author, dates, insertions/deletions, parent, `commit_type`.
- **`commit_files`** — `commit_sha` ↔ `file_id` (links temporal KG to symbol graph).
- **`entities`** — id (UUID5), type (8 types), name, content, `commit_sha`, created/last_seen.
- **`entity_symbols`** — `entity_id` ↔ `symbol_id` (entity↔code linkage).
- **`backlinks`** — `from_id` → `to_id`, typed relationship, context.
- **`metadata`** — key/value (e.g. `last_indexed_sha` cursor).
- **`entities_fts`** — FTS5 external-content table over entity name+content.

### Other
- **`cache`** — hash-keyed context store with LRU eviction.
- **`health_signals`** — key/value signals feeding the health score.

---

## Retrieval

Retrieval is **hybrid**: `0.6 * TF-IDF + 0.4 * graph proximity`.

1. **Seed symbols** — exact match + `LIKE` substring on query tokens.
2. **Graph BFS** — depth-1 + depth-2 dependents, bucketed by depth.
3. **TF-IDF** — over file path tokens + exported symbol names (smoothed IDF).
4. **Rank** — combine TF-IDF with graph proximity (deeper = lower proximity).

Entity search uses **FTS5** (`searchEntities`) with query sanitization (`ftsQuery`) so user queries never break MATCH syntax.

---

## Code Intelligence

Built from `symbol_refs` + `edges`; every surface shares the same read-only query core.

- **Extraction** — tree-sitter walk per file using each language's `callNodes`/`referenceNodes`/`importNodes`. A language with no `callNodes` falls back to the shared `COMMON_CALL_NODES`. Call, construction, and inheritance occurrences are stored for every parsed file; other usages are name-filtered. Declaration names and import subtrees are excluded. Unsupported constructs stay identifier occurrences or `unresolved`, never guessed calls. Methods are captured where the grammar exposes them. Raw occurrences are capped at 20,000 per file.
- **Resolution** — deterministic: same-file or uniquely-imported = `exact`; unique exported global or receiver-typed method = `heuristic`; otherwise `unresolved` (never guessed). A receiver-typed access runs only the receiver rule: if the declared type or the member it names cannot be uniquely identified, the ref stays `unresolved` and is never bound to a same-named free function. A receiver with no derivable type is looked up in `import_bindings` (`import * as ns`, Python `import mod`, Rust `use ... as ns`) and resolves the imported file's unique exported member as `exact`; a missing or ambiguous member stays `unresolved`. Re-resolved on every build; a symbol-name-set change triggers one reference-only sweep over unchanged files.
- **Target grammar** — `123` / `#123`, `path/to/file.ts:name` / `path#name`, `name`, or `Class.method`. Ambiguous bare names return candidates; no surface picks one silently.
- **Query** — `findSymbols`, `symbolContext`, `callers`, `callees`, `callPath`.
- **Analysis** — `impact` (direct/transitive callers, affected files/tests, breaking-change signal), `testsFor`, `deadCode`, `findCycles` (Tarjan SCC over resolved imports), `hotspots`, `architecture`, `coChange`, `similarSymbols`. `breakingChange` is computed without consulting confidence: `likely` for an exported symbol with a caller in another module; `possible` for an exported symbol with only same-module callers or no callers at all; `unlikely` for an unexported symbol. Confidence is reported separately in `impact.confidence`. Modules use the **first two path segments** (`.` for root files). `hotspots.score = fanIn × complexity × (1 + churn)`. Dead-code findings exclude entry points and files nothing imports, and cannot see dynamic/reflective use; re-export barrels can produce false positives.
- **Paging** — `usages`, `callers`, `callees`, `testsFor`, `deadCode`, `hotspots`, `similarSymbols`, `coChange`, and `fileHistory` return `Page<T> = { total, items, omitted }`. `omitted` counts every matching row not on this page, including rows before `offset`; it is `total − items.length`. `findSymbols` returns `SymbolDef[]`, `findCycles` returns `CycleReport[]`, `impact`/`architecture`/`symbolHistory` return report objects, and `explain.definitions` is an array. Unpaged report arrays are capped at **200** entries: `impact.directCallers`, the flattened `impact.transitiveCallers.byDepth`, `impact.affectedFiles`, `impact.affectedTests`, and `symbolContext.definitions`. Truthful counts accompany them (`directCallersTotal`, `transitiveCallers.total` with `omitted`, `affectedFilesTotal`, `affectedTestsTotal`, `definitionsTotal`). MCP `find_symbol` and `impact` are not paged but keep these caps.
- **History** — `symbolHistory` uses `git log -L` over the indexed span only while that file's stored hash matches the blob at `HEAD:<path>` and the repo is not shallow. The indexed path is rebased from the repo root onto the git top level, so a checkout indexed from a subdirectory still matches; when the digest differs only because of a clean filter (e.g. `autocrlf` stores LF in the blob but the checkout is CRLF), the file counts as matching if `git diff --quiet HEAD -- <path>` reports it clean and the stored hash still matches the on-disk bytes. A genuine mismatch for the file (dirty edit, index behind HEAD, moved symbol) or a shallow/non-git repo degrades to indexed file-level history (`confidence: 'file-level'`). Unrelated dirty files do not affect it. `authors`/`firstSeen`/`lastChanged` describe the full known history, not the returned page. `explain` asks for 10 commits by default.
- **Explain** — fixed section order, history on by default, snippets off by default. Budget is approximated as `chars / 4`, default 4,000, hard cap 20,000. The mandatory skeleton is measured first and may exceed a tiny budget; `budget.usedTokens` is the real serialized cost excluding the `budget` field, and `budget.dropped` records per-section cuts. `truncated` is true when any section was cut or the skeleton alone is over budget.
- **Pruning** — the walk is authoritative. A zero-file walk is refused, and a walk that would remove more than 75% of a store of at least 20 files is refused with a warning (partial/transient walks must not wipe the index).

---

## Health & Repair

### Health score
Deterministic score (0–100) from four dimensions:
- **Freshness** — share of indexed files checked within the last 24h (`files.checked_at`); an empty store scores `1.0`.
- **Consistency** — import resolution, broken imports.
- **Coverage** — the test/lint signal product (`tests_rate x lint_factor`); a missing partner counts as 1.0, and no signals at all is the neutral 0.5.
- **Confidence** — test/lint/coverage signals.

The score gates LLM calls: below a threshold, repair runs.

### Repair pipeline (4 stages)
1. **Rebuild** — re-parse changed files.
2. **Cache invalidate** — wipe stale summary/repair cache.
3. **Git-history probe** — detect contradictions via git history.
4. **LLM** (optional) — OpenAI-compatible client, response-cached, token-logged.

---

## Git-History Knowledge Graph

- **Git walker** — `child_process` + `git log`/`git diff`, oldest-first, skips merges, diff cap 4000 chars.
- **Extraction** — deterministic heuristics by default (type by keyword, name from subject); LLM batch extraction optional (10 commits/call).
- **Entity types** — `decision`, `bug_fix`, `pattern`, `tech_debt`, `concept`, `breaking_change`, `security_fix`, `workflow`.
- **Dedup** — UUID5(`type:name`), accumulate (append content + update `last_seen`).
- **Backlinks** — typed relationships (`fixes`, `implements`, `depends_on`, `relates_to`, `breaks`), written bidirectionally.
- **Incremental sync** — `last_indexed_sha` cursor; auto-init; history-rewrite fallback.
- **Security** — diffs sanitized before any LLM call (`[REDACTED:type]`); raw diffs not persisted.

---

## Phases

The project was built in 9 GSD phases:

| Phase | Deliverable |
|-------|-------------|
| 1 | Foundation — graph, fingerprint, cache |
| 2 | Health + Retrieve + Repair + Reflect |
| 3 | Watcher + Adapter + CLI + Tests |
| 4 | Merge: Data-Flow & Multi-Language Indexing |
| 5 | Merge: Git-History Knowledge Graph |
| 6 | Merge: Unified Interfaces (MCP, hooks, CLI/HTTP) |
| 7 | UI Dashboard |
| 8 | Semantic retrieval & embeddings (hybrid search) |
| 9 | Reference graph & code intelligence (schema v8–v12, 0.4.0) |

---

## Design Principles

- **Deterministic-first, LLM-optional** — no LLM required for any core path.
- **One database** — single SQLite store for all knowledge layers.
- **Local-first** — no SaaS, no API key, no cloud.
- **Token-efficient** — minimal context, health-gated LLM, cached responses.
- **Reuse before rebuild** — reuse existing deps (better-sqlite3, web-tree-sitter, zod) before adding new ones.
