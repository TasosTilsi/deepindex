# DeepIndex

**Self-healing, token-efficient context engineering framework for AI coding harnesses.**

DeepIndex turns a repository into a queryable, self-repairing knowledge store. It indexes code into a SQLite-backed symbol/import/reference graph, scores index health, retrieves relevant context for a task, answers where a symbol is used or called and what an edit would break, and repairs degradation through a deterministic-then-LLM pipeline. It ships a `deepindex` CLI, a task-scoped MCP surface (`deepindex_recall`), a POST `/context` HTTP server, a chokidar-based cache-invalidation watcher, a pure-function adapter for Claude Code, Claude Code / Codex / OpenCode / DeepSeek Harness hooks, a Claude Code plugin, and a loopback-only read-only web dashboard.

**Local-first. No SaaS. No API key required.** All indexing and retrieval is deterministic and LLM-free by default; LLM summarization/extraction is optional enrichment.

---

## Why DeepIndex?

AI coding agents are productive — but they work with a shallow understanding of the codebase. Every session re-derives what the code is, why it exists, and what changed. DeepIndex makes that knowledge **persistent, structured, and queryable**:

- **What the code is** — symbols, imports, data-flow, multi-language structure.
- **Where it is used** — resolved usages and a call graph with explicit `exact` / `heuristic` / `unresolved` confidence.
- **What an edit breaks** — impact/blast radius, affected tests, breaking-change signal, dead exports, cycles, hotspots.
- **Why it exists** — git history distilled into typed entities (decisions, bug fixes, patterns, tech debt), joined to symbols and files.
- **How healthy it is** — a health score that gates LLM calls and drives self-repair.

It is not a vector database or a RAG framework. It is the deterministic, local-first layer that gives an agent structured context about a codebase — without burning tokens re-discovering it.

---

## Capabilities

| Capability | Description |
|------------|-------------|
| **Symbol/import graph** | Tree-sitter parsing (32 languages: TS/JS/Python/Java/C/C++/Go/Rust/PHP/Ruby/C#/Swift/Kotlin/Scala/Bash/Dart/Lua/Elixir/ObjC/HTML/CSS/JSON/YAML/Markdown/Vue/Svelte/Perl/R/Haskell/Clojure/Erlang/Zig) into a SQLite graph of files, symbols, imports, edges. |
| **Code intelligence** | Reference/call graph from AST occurrences: usages, callers/callees, call paths, impact/blast radius, affected tests, dead exports, cycles, hotspots, architecture, co-change, similar symbols, per-symbol history, and a budgeted `explain` answer. Every inferred link is labelled `exact`, `heuristic`, or `unresolved`. |
| **Data-flow analysis** | SQL/data-flow extraction (CREATE TABLE, queries, ORM, config mappings), Table↔Query↔Service projection, impact analysis, parallel-storage detection. |
| **Git-history knowledge graph** | Walk git history, extract typed entities (decision, bug_fix, pattern, tech_debt, concept, breaking_change, security_fix, workflow) with bidirectional backlinks + FTS5 search. |
| **Health scoring** | Deterministic health score (freshness/consistency/coverage/confidence) that gates LLM calls. |
| **Retrieval** | Hybrid semantic ranking (vector KNN + FTS5 + graph proximity) with lexical fallback, on by default after `deepindex install`; TF-IDF + graph proximity for `retrieve`. |
| **Repair** | 4-stage pipeline: rebuild → cache invalidate → git-history probe → optional LLM. |
| **Requirements traceability** | `@req` code annotations linked to requirements; coverage reports. |
| **MCP server** | `deepindex_recall` listed by default (13 more with `DEEPINDEX_MCP_TOOLS`), over the merged store; stdio, stderr-only logging. |
| **Hooks** | Claude Code, Codex, OpenCode, DeepSeek Harness — session start sync, one-line prompt health, advisory pre-search nudge (Claude Code), session summary. The nudge never blocks a tool. |
| **Claude Code plugin** | `claude plugin marketplace add TasosTilsi/deepindex` installs the pinned MCP server, the hooks and a skill that points the agent at `deepindex_recall` before its first search. Codex/OpenCode/DSH keep `deepindex install`. |
| **Web dashboard** | Read-only React dashboard: overview, entities, data flow, symbol search/detail, architecture. Opening a symbol, relation or commit draws its 1-hop neighborhood as static SVG in the panel; the old whole-graph tab (1.27 MB, 9,476 edges) is gone. Serves loopback only and has no authentication. |
| **Docker (optional)** | One image + `compose.yaml` for the dashboard/HTTP API and per-session stdio MCP; the native CLI stays the default. See `docs/USAGE.md`. |

---

## Features

- **Deterministic-first, LLM-optional** — all indexing/retrieval works with zero LLM calls; LLM is configurable enrichment only.
- **One database** — a single SQLite store (schema v12) holds the symbol/import/reference graph, data-flow graph, and temporal knowledge graph.
- **Deterministic code intelligence** — reference extraction and resolution run at index time. `explain <symbol>` returns definitions, usages, callers, callees, impact, risk, and history in one budgeted call; nothing is silently claimed as exact.
- **Local-first** — no SaaS, no API key, no cloud. Runs entirely on your machine.
- **Semantic by default, no silent network** — install enables the vector layer and fetches the pinned model once on a terminal; a pipe fetches nothing. Only install (TTY) and `deepindex semantic setup` touch the network; every other command degrades to lexical.
- **Multi-harness** — MCP + hooks for Claude Code, Codex, OpenCode, and DeepSeek Harness.
- **Self-healing** — health scoring + a repair pipeline that re-resolves imports, invalidates cache, probes git history, and (optionally) consults an LLM. Sessions auto-repair deterministically (repair stages 1-3) whenever the health score drops below the configured threshold; the stage-4 LLM consultation stays manual/optional.
- **Token-efficient** — one `deepindex_recall` call returns symbols, line-numbered source, call paths, blast radius and the knowledge tied to them, instead of a search-then-explain round trip; the default MCP surface lists one tool, so the per-turn tool schema drops from ~2,163 tokens to ~259. `explain` and `budget` accounting report `usedTokens`/`dropped` truthfully. Measured ~85% fewer context tokens per task than grep-fallback on this repo (method + caveats: [USAGE → Measured token savings](docs/USAGE.md#measured-token-savings)).

---

## Quick Start

```bash
# Run it without installing anything (pinned: the MCP wiring and the scripts below use
# this same `npx -y deepindex@<version>` form)
npx -y deepindex@0.4.0 index .

# Or install it globally
npm install -g deepindex   # or: pnpm add -g deepindex

# Index a repository
deepindex index <repo>

# Retrieve context for a task (matches file paths + symbol names —
# include a likely identifier or path term alongside the concept)
deepindex retrieve "how does auth work"

# Check index health
deepindex health <repo>

# Serve the dashboard + API (loopback only, no authentication)
deepindex serve

# Full git-history re-index (plain `index` already indexes history incrementally)
deepindex git-index <repo>

# Search the knowledge graph — hybrid when vectors are ready, lexical fallback
deepindex search "auth"
deepindex search "auth" --lexical

# Semantic layer: on by default after install; bootstrap it manually here
deepindex semantic setup
deepindex semantic status

# Code intelligence: find, usages, callers, impact, explain, history, analyze
deepindex find "parseConfig"
deepindex usages parseConfig --json
deepindex impact parseConfig
deepindex explain parseConfig --budget 4000
deepindex history parseConfig
deepindex analyze hotspots

# Install into an AI harness (Claude Code, Codex, OpenCode, DeepSeek Harness)
deepindex install

# Or install the Claude Code plugin instead of `deepindex install`
claude plugin marketplace add TasosTilsi/deepindex
claude plugin install deepindex@deepindex
```

---

## Documentation

- **[Documentation index](docs/README.md)** — start here: what each document answers and the rules that keep them current.
- **[Usage](docs/USAGE.md)** — full CLI reference, harness integration, dashboard, exit codes & preconditions.
- **[Design](docs/DESIGN.md)** — architecture, data model, retrieval, repair.
- **[Known issues](docs/ISSUES.md)** — accepted limitations today, and where to report new ones.
- **[ADRs](docs/adr/)** — architecture decision records, with superseded decisions marked.
- **[Release notes](CHANGELOG.md)** — the one place for user-visible changes per version.
- **[Release records](docs/release/)** — gate results, measurements and the review closure behind a release.
- **[Archive](docs/archive/)** — historical plans, specs and issue ledgers; not current documentation.

---

## Development

Requires **Node 20+** (better-sqlite3 12.x). pnpm is the package manager.

```bash
pnpm install
pnpm test          # vitest suite
pnpm build         # tsc typecheck + emit
pnpm smoke         # end-to-end self-check on the fixture repo
pnpm --dir dashboard build   # build the web dashboard
```

Verify gate: `pnpm exec tsc --noEmit && pnpm test && CI=1 pnpm test` (CI enables the ≥70% coverage gate).

---

## License

[MIT](LICENSE)
