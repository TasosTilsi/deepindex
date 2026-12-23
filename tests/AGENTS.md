<!-- Parent: ../AGENTS.md -->
<!-- Generated: 2026-08-09 | Updated: 2026-12-12 -->

# tests

## Purpose
Vitest unit suites. One test file per src module, exercising parse/build/query, the reference/call graph (schema v10), code-intelligence query/analysis/history/explain, cache/fingerprint, health/retrieve/repair/reflect, and the watcher, adapter, MCP, dashboard API, and CLI against in-memory or temp-file SQLite databases and `fixtures/sample-repo`.

## Key Files
| File | Description |
|------|-------------|
| `graph.test.ts` | Graph subsystem: build stats, symbols/imports/edges, resolution, BFS |
| `ref-schema.test.ts` | Schema v8–v10 shape: `symbol_refs`, `symbol_fingerprints`, `checked_at`, symbol `start_col`/`end_col`, unique edge index, migration |
| `reference-parse.test.ts`, `reference-resolution.test.ts` | Occurrence extraction, confidence, receiver rule, re-resolution, call edges |
| `graph-query.test.ts`, `graph-queries.test.ts`, `graph-analysis.test.ts` | Target resolution, paging, usages/callers/callees, impact/tests/dead-code/cycles/hotspots/architecture |
| `git-history.test.ts` | Exact span vs file-level history, shallow/dirty degradation, linked entities |
| `explain.test.ts` | Section order, budget truncation, skeleton semantics, snippets |
| `recall.test.ts` | Task-scoped recall: golden output on `fixtures/sample-repo`, knowledge fusion, budget parity with `explain`, default MCP registration |
| `pre-tool-use.test.ts` | Advisory gate table: no store, healthy, below floor, repeat, malformed, disabled; exact `hookSpecificOutput` shape and no `permissionDecision` |
| `mcp-surface.test.ts` | Default one-tool surface, `DEEPINDEX_MCP_TOOLS` list/all, shrunken instructions |
| `plugin.test.ts` | Claude Code plugin: marketplace/manifest/MCP/hooks parse, hook commands match `install.ts`, version matches `package.json` |
| `cross-surface.test.ts` | CLI ↔ MCP ↔ dashboard ↔ library agreement and determinism on one temp-indexed repo |
| `cache.test.ts` | cacheSet/Get/Delete/Stats, version bumping, eviction |
| `fingerprint.test.ts` | sha256 + fingerprint confidence computation |
| `health.test.ts` | getHealth scoring, signals, `.deepindex.toml` config loader |
| `retrieve.test.ts` | tokenize/tfidf + full retrieve ranking against fixture |
| `repair.test.ts` | 4-stage pipeline, git-history contradiction detection, LLM stage caching |
| `reflect.test.ts` | vitest/eslint/istanbul JSON parsers incl. malformed input |
| `watcher.test.ts` | chokidar watcher: debounce, cache invalidation, close |
| `adapter.test.ts` | adaptClaudeCode JSON shape (topFiles/neighborhood/health) |
| `cli.test.ts` | CLI commands and exit codes on fixture repo |

## Subdirectories
None.

## For AI Agents

### Working In This Directory
- Tests import from `../src/...` with `.js` extension (NodeNext).
- Fixture repo lives at `fixtures/sample-repo` — keep it in sync if its files change (graph/retrieve/repair tests depend on its shape: `a.ts → b.ts → c.ts` import chain, broken import, `// CLAIM:` doc).
- Prefer temp dirs / in-memory SQLite over committing `.db` files; never write DBs into the repo tree.
- CLI tests run the built behavior through `tsx src/cli.ts` or spawn the CLI — assert on exit codes and stdout.

### Testing Requirements
- `pnpm test` — all suites green.
- Any src behavior change must carry a matching test update in this directory.
- Code-intelligence tests should use `helpers/ref-db.ts` for synthetic stores at the current schema; integration tests should use `buildGraph` on a temp repo. Keep results deterministic (stable ids/paths), and use a non-git cwd when calling MCP handlers so `syncSafe` cannot perturb a fixture.

### Common Patterns
- `beforeEach`/`afterEach` creating and closing a fresh `initDb` per test.
- Fixture path resolved via `resolve(process.cwd(), 'fixtures/sample-repo')`.

## Dependencies

### Internal
- `../src/**` — every module under test
- `../fixtures/sample-repo` — canonical test repo

### External
- vitest

<!-- MANUAL: -->
