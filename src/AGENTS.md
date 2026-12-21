<!-- Parent: ../AGENTS.md -->
<!-- Generated: 2026-08-09 | Updated: 2026-12-12 -->

# src

## Purpose
Framework source. Turns a repository into an indexed, queryable, self-repairing context store: a tree-sitter symbol/import/reference graph persisted to SQLite (schema v10), cached content with fingerprints, a health scorer, TF-IDF retrieval, a code-intelligence layer (usages, callers, impact, history, explain, analysis), a 4-stage repair pipeline, plus the watcher, HTTP server, CLI, MCP server, dashboard API, and Claude Code adapter.

## Key Files
| File | Description |
|------|-------------|
| `index.ts` | Public API barrel — re-exports every module's surface |
| `cli.ts` | `deepindex` commander CLI wiring (verbs delegate to `commands/*`) |
| `commands/` | Pure `runX(db, opts)` command modules for retrieve/search and the 0.4.0 verbs (find, usages, callers/callees, impact, explain, history, analyze) |
| `types.ts` | Shared interfaces: File, Symbol, Import, Edge, Fingerprint, Health*, Retrieve*, Repair*, SymbolDef, Page, UsageHit, ImpactReport, ExplainResult, SymbolHistory, … |
| `graph/query.ts` | Read-only symbol lookup, target resolution, context, callers/callees, call paths |
| `graph/analysis.ts` | Impact, tests-for, dead code, cycles, hotspots, architecture, co-change, similar symbols |
| `git/history.ts` | Symbol/file history with exact-vs-file-level confidence and entity/requirement links |
| `explain.ts` | Composite budgeted answer built on query + analysis + history |
| `recall.ts` | Task-scoped composite: symbols, line-numbered source, call paths, blast radius, knowledge fusion, same token accounting as `explain` |
| `graph/` | SQLite schema + parse/build/query/resolve (see `graph/AGENTS.md`) |
| `cache.ts` | Fingerprinted content cache with LRU-by-last-access eviction |
| `fingerprint.ts` | Content hashing (sha256) + confidence-weighted fingerprint |
| `health.ts` | Health scoring (freshness/consistency/coverage/confidence), signal store, `.deepindex.toml` loader |
| `retrieve.ts` | Tokenize, TF-IDF, hybrid rank (0.6 tfidf + 0.4 graph proximity) |
| `repair.ts` | 4-stage pipeline: rebuild → cache invalidate → git-history probe → optional LLM |
| `reflect.ts` | Pure JSON parsers for vitest/eslint/istanbul-coverage output |
| `watcher.ts` | chokidar watcher; debounced `summary:` cache invalidation (no auto-repair) |
| `serve.ts` | Node-stdlib HTTP server, single POST /context route |
| `adapter-claude-code.ts` | Pure-function adapter returning the same JSON shape as the server |

## Subdirectories
| Directory | Purpose |
|-----------|---------|
| `graph/` | Graph subsystem — DB schema, tree-sitter parsing, graph build, reference extraction/resolution, BFS query, import resolution (see `graph/AGENTS.md`) |
| `git/` | Git-history knowledge graph — walker, extract, indexer, search, sanitize, symbol/file history |
| `mcp/` | MCP stdio server (`deepindex_recall` default; 13 more with `DEEPINDEX_MCP_TOOLS`, sync-on-read) + install |
| `dashboard/` | Read-only dashboard API endpoints (`/api/symbols/search`, `/api/symbol`, `/api/impact`, `/api/history`, `/api/architecture`, `/api/hotspots`, …) |
| `semantic/` | Optional local embeddings + hybrid search (degrades to lexical) |

## For AI Agents

### Working In This Directory
- Imports must use `.js` extension under NodeNext (even for `.ts` files).
- Health/retrieve/repair/reflect are phase-2 "pure functions of db" — no env reads, no I/O beyond what the signature takes, no module-level singletons.
- `repair.ts` stage 3 invokes `git log` via `execFileSync`; keep that contained.
- Keep `index.ts` in sync when adding a public module. The code-intelligence query/analysis/history/explain surface is part of the public API.
- Query paths are read-only and deterministic: stable ordering, paged results, no per-row file reads. MCP handlers may call `syncSafe` (git metadata only).
- Reference resolution never guesses: unresolved is a stored outcome, not an error. Preserve the `exact`/`heuristic`/`unresolved` labels through every surface.

### Testing Requirements
- Each module has a mirror test in `tests/<module>.test.ts` — add/update it with new behavior.
- Run `pnpm test`; watch for the phase-2 self-check `pnpm smoke` when touching health/retrieve/repair.
- `tests/cross-surface.test.ts` is the release-level agreement check across CLI, MCP, dashboard, and library exports; update it when a surface's shape changes.

### Common Patterns
- Prepared statements compiled once at module scope, reused per call.
- `opts` objects with defaults (`?? DEFAULT_X`) rather than many positional params.
- Return-value types declared in `types.ts`; module-local helpers kept private.

## Dependencies

### Internal
- `graph/` — db, parse, build, query, resolve
- `cache.ts` ← used by watcher/repair; `fingerprint.ts` ← used by cache/repair

### External
- better-sqlite3, web-tree-sitter, chokidar, commander, node:http/crypto/fs/path/child_process

<!-- MANUAL: -->
