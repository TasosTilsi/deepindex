# DeepIndex v0.4.0 — Reference Graph & Code Intelligence

**Date:** 2026-12-11
**Status:** Implemented — pending 0.4.0 publish
**Release:** `0.4.0`

## Intent

DeepIndex today answers *what exists* — declarations, imports, SQL/data-flow, git-derived
entities — and ranks files. It does not answer, from the index itself, *where is this used*,
*where is this called*, *what breaks if I change it*, or *why is it like this*. Those questions
currently fall back to grep, LSP, or an LLM reading files, which is slower, less deterministic,
and expensive in tokens.

This release turns DeepIndex into a local, deterministic, token-budgeted **code-intelligence
workbench for reverse engineering, refactoring, and history/why questions**. One query should
return:

1. **Definition(s)** — where the symbol exists.
2. **Usages** — every indexed occurrence, with file, line, enclosing symbol, kind, and confidence.
3. **Callers / callees** — the resolved call graph around the symbol.
4. **Impact** — transitive callers, affected tests, module boundaries, breaking-change signal.
5. **History / why** — commits, authors, decisions, bugs, patterns, requirements tied to the symbol.
6. **Architecture context** — entry points, call paths, cycles, hotspots, co-change, similar code.

It must stay **deterministic-first, local-first, and LLM-optional**. Every inferred link carries a
confidence label; nothing is silently presented as fact.

## Goals

- Index raw symbol occurrences and resolved references/calls at build time (schema v8).
- Expose query, analysis, history, and composite `explain` APIs to CLI, MCP, and dashboard.
- Add refactor-safety analysis: impact/blast radius, affected tests, dead exports, cycles,
  hotspots, breaking-change flags.
- Add reverse-engineering analysis: entry points, call-path tracing, module/architecture map,
  co-change coupling, similar-symbol detection.
- Add precise-enough per-symbol history from git, with decisions/bugs/patterns linked.
- Keep index cost bounded: incremental re-resolution, capped reference volume, on-demand history.
- Keep outputs token-budgeted and paged so agents can ask often.
- Include applicable open backlog items (GitHub #25 and #23) in the same release.
- Preserve every existing public output shape; all additions are additive.

## Non-goals

- LSP/compiler-grade type inference or virtual dispatch resolution. Heuristics with confidence.
- Cross-repository linking, cloud indexing, required API keys, or required LLM calls.
- Security taint analysis, vulnerability detection, or runtime tracing.
- Full history re-indexing of every diff hunk. Precise history is on-demand and capped.
- Dashboard UI test infrastructure (deferred; see issue #23 mapping).
- Replacing existing lexical/semantic search; `find` and `explain` are additive surfaces.

## Anti-goals

- **False certainty.** Unresolved or ambiguous references must be labeled `unresolved`/`heuristic`,
  never returned as exact callers.
- **Token blowups.** No unbounded usage/caller lists; defaults, offsets, and a token budget.
- **Index-time blowups.** Reference extraction is linear in parsed files; resolution is linear in
  stored references; no per-reference file reads.
- **Breaking consumers.** Existing `retrieve`, `search`, `semantic_search`, CLI, MCP, and dashboard
  shapes stay backward compatible.
- **Silent data loss.** Schema and meaning changes bump the version and mark the store for one
  forced re-parse, following the existing migration discipline.

## Constraints

- ESM-only, NodeNext (`import './x.js'`); Node ≥ 20; better-sqlite3; web-tree-sitter; 32 grammars.
- SQLite schema migrations are idempotent and must keep read-only watcher/serve connections working
  without optional extensions.
- Query paths are read-only; the existing `syncSafe` git-sync-before-query remains and is documented.
- Deterministic ordering for every list, tie-broken by stable ids/paths.
- Coverage gate: ≥ 70% lines on `src/`; new modules must be tested in-process.
- Verify gate: `pnpm exec tsc --noEmit && pnpm test && CI=1 pnpm test`, plus `pnpm smoke` and
  `pnpm --dir dashboard build`.

## Approaches considered

Three ways to obtain reference/call data:

1. **On-demand textual search at query time** (grep/LIKE over files, filtered by the symbol name).
   Cheap to build, no schema change, but repeats work on every query, pollutes results with
   comments/strings, has no enclosing-symbol or call kind, and cannot support impact or history
   reliably. Rejected: contradicts token-efficient, deterministic posture.
2. **Per-language tree-sitter query files for every grammar** (32 hand-written `.scm` queries).
   Most precise AST extraction, but a large per-language maintenance surface and a long tail of
   grammar-version drift. Rejected as the single mechanism for this release.
3. **AST occurrence extraction with per-language node-type config + deterministic resolution
   (chosen).** Reuse the existing `LANGUAGE_CONFIGS`; add call/reference node-type sets per
   language with a generic identifier default. Extract occurrences once at index time, resolve
   against the already-indexed symbol/import graph, label confidence. Languages with no specific
   config degrade to `identifier` occurrences or no references — never wrong data. This is the
   smallest change that unlocks usages, calls, impact, and history, and it fits the existing
   incremental parse pass.

Resolution itself: same-file and uniquely-imported definitions are `exact`; unique global names
and receiver-based method matches are `heuristic`; everything else is left `unresolved` rather than
guessed.

## Data model (schema v8)

### `symbol_refs` — raw occurrences (one row per identifier occurrence of an indexed name)

```sql
CREATE TABLE symbol_refs (
  id              INTEGER PRIMARY KEY,
  file_id         INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
  from_symbol_id  INTEGER REFERENCES symbols(id) ON DELETE CASCADE, -- enclosing declaration
  name            TEXT NOT NULL,
  kind            TEXT NOT NULL,        -- call | reference | type | extends | implements | new | jsx | decorator
  start_line      INTEGER NOT NULL,
  start_col       INTEGER NOT NULL,
  end_line        INTEGER NOT NULL,
  end_col         INTEGER NOT NULL,
  receiver        TEXT,                 -- e.g. `foo` in `foo.bar()`, when extractable
  receiver_type   TEXT,                 -- declared/annotated type of `receiver`, when known
  target_symbol_id INTEGER REFERENCES symbols(id) ON DELETE SET NULL,
  confidence      TEXT NOT NULL          -- exact | heuristic | unresolved
);
CREATE INDEX idx_refs_file   ON symbol_refs(file_id);
CREATE INDEX idx_refs_target ON symbol_refs(target_symbol_id);
CREATE INDEX idx_refs_from   ON symbol_refs(from_symbol_id);
CREATE INDEX idx_refs_name   ON symbol_refs(name);
```

### `symbol_fingerprints` — similar-code signal

```sql
CREATE TABLE symbol_fingerprints (
  symbol_id   INTEGER PRIMARY KEY REFERENCES symbols(id) ON DELETE CASCADE,
  hash        TEXT NOT NULL,   -- 64-bit SimHash, hex
  token_count INTEGER NOT NULL
);
```

No source bodies or token streams are persisted — only a hash and count.

### `files.checked_at` — monotonic freshness (issue #23.2)

```sql
ALTER TABLE files ADD COLUMN checked_at INTEGER NOT NULL DEFAULT 0;
```

Updated for **every walked file** on every build (changed or not). Freshness becomes the share of
indexed files checked within the TTL — no neutral fallback, no “busier repo scores worse”.

### `edges`

- Add unique index `(from_symbol_id, to_symbol_id, kind)` for idempotent writes.
- Populate `calls`, `extends`, `implements` in addition to existing `imports`.
- **Existing consumers stay import-only.** `getDependents`/`getDependencies` and therefore
  `retrieve` and the adapter keep their current ranking unless a caller asks for other kinds. The
  functions gain an optional `kinds` argument defaulting to `['imports']`; call-graph analysis uses
  `kinds: ['calls','extends','implements']` directly. This preserves existing output and tests.
- Import reachability for `testsFor`/`affectedFiles` comes from the `imports` table, not `edges`:
  the existing import-edge builder only emits an edge when the importing file has an exported
  symbol, so test files and entry files have no outgoing import edges. Reading `imports.resolved_file_id`
  fixes that without changing edge semantics.

### Migration

- `SCHEMA_VERSION = 8`; DDL via `initDb`, idempotent `addColumnIfMissing` for `checked_at`.
- Existing DBs: `markStoreStale` + `user_version = 8`, so the next build re-parses once (reference
  extraction needs a full pass; unchanged files have no refs yet).
- Delete refs/fingerprints per file on re-parse; CASCADE on file deletion.
- Prune files missing from the walk (issue #23.1), cascading symbols/imports/refs/fingerprints.

## Extraction

Extend `LanguageConfig` with optional reference metadata:

```ts
interface LanguageConfig {
  // existing fields...
  /** Node types that denote a call/invocation/construction. */
  callNodes?: string[];
  /** Identifier-ish node types that can name a symbol. Default ['identifier']. */
  referenceNodes?: string[];
  /** Node types whose subtree is a module-level import/re-export (not a usage). */
  importNodes?: string[];
}
```

Extraction rules:

- Parse already produces a syntax tree; walk it once per file.
- **Symbol kinds expand first.** Add `method_definition` for TypeScript/JavaScript (covers
  constructors) and `method_declaration` for Go to `nodeMap`; other languages already capture
  methods where the grammar exposes them. Without method symbols, member calls — the majority of
  calls in object-oriented code — could never resolve, and `explain <method>` would not work on
  this repository. This changes symbol counts; pinned health/retrieve/dashboard baselines are
  updated and the meaning change is documented.
- Collect **all call/construction/inheritance occurrences** regardless of the current name set,
  plus `reference`/`type` occurrences whose name matches an indexed symbol name (global set loaded
  before the parse pass). Call occurrences are what make incremental builds correct: an unchanged
  caller of a symbol added later still has its call row.
- Skip nodes inside import/re-export subtrees, comment/string subtrees (identifier nodes cannot
  occur inside strings), and declaration name spans (symbol name start/end positions).
- Classify by nearest enclosing construct:
  - callee subtree of a call/construction node → `call` (or `new`/`jsx` where applicable);
  - inheritance clause → `extends`/`implements`;
  - type annotation/type node → `type`;
  - otherwise → `reference`.
- Extract `receiver` when the callee is a member/field expression (`foo.bar()` → `foo`).
- Extend `ParsedSymbol` with name start/end offsets so declaration names are excluded and history
  can locate the name line precisely.
- Cap references per file (default 20,000) and log a truncated flag; generated files cannot
  explode the store.
- Languages without config: `referenceNodes` defaults to `['identifier']`; no calls are inferred.

**Incremental reference correctness.** `buildGraph` re-parses only hash-changed files, so extracting
only from those files would miss unchanged callers of a newly added symbol. The contract is:

1. Call/construction/inheritance occurrences are stored for every parsed file regardless of name,
   so a new symbol is matched by existing call rows on the next resolution pass.
2. When the global symbol-name set changes (a symbol is added, removed, or renamed), set a
   `references_reparse_required` metadata flag. The same build then runs a **reference-only sweep**
   over all files: read + parse + insert refs (no symbol/import rows change), then clear the flag.
   This keeps non-call *usage* completeness correct on incremental builds.
3. A fresh database parses every file, so no sweep is needed. `--rebuild` remains a manual escape.
4. Cap the sweep with the same per-file limit; log one summary line. The sweep is linear in repo
   size and runs only on symbol-set changes.


## Resolution

Deterministic, run after all files are parsed:

1. Build maps: `name → symbols[]`, `fileId → symbols[]`, `fileId → resolved import target fileIds`.
2. For each ref:
   - Same-file definition with matching name → `exact`.
   - If the file imports a target that defines the name (exported when cross-file) and exactly one
     candidate matches → `exact`; multiple → `heuristic` (prefer matching kind).
   - If exactly one symbol in the repo has the name and it is exported (or same language) →
     `heuristic`.
   - Otherwise `target = NULL`, `confidence = 'unresolved'`.
3. Receiver rule: extraction stores `receiver` and `receiver_type` (the declared/annotated type of
   a parameter or local). If the receiver type resolves to a symbol that defines the method name,
   target that method (`heuristic`). If not resolvable, leave unresolved — never guess.
4. Re-resolve **all** refs on every build (SQL update pass), because unchanged files may now point
   at newly added or renamed symbols. Extraction correctness for those unchanged files is covered
   by the reference-only sweep above.
5. Rebuild `edges` for `imports` (existing) + resolved `calls`/`extends`/`implements` in one
   transaction, deduped by the new unique index.

## Query APIs (new modules)

### `src/graph/query.ts`

```ts
export interface Page<T> { total: number; items: T[]; omitted: number; }
export interface SymbolDef { id: number; name: string; kind: string; path: string;
  startLine: number;   // 0-based tree-sitter start row
  endLine: number;     // 0-based tree-sitter end row (inclusive)
  exported: boolean; docstring?: string; }
export interface UsageHit { path: string; line: number; col: number; kind: ReferenceKind;
  enclosing?: SymbolDef; receiver?: string; confidence: ResolutionConfidence; } // line: 1-based
export interface CallHit { symbol: SymbolDef; line: number; confidence: ResolutionConfidence;
  via: 'call' | 'extends' | 'implements'; } // line: 1-based
export interface SymbolContext {
  symbol: SymbolDef;
  definitions: SymbolDef[];                    // ≤200 same-name definitions (path, id order)
  definitionsTotal?: number;                   // true count before the 200 cap
  usages:    Page<UsageHit>;
  callers:   Page<CallHit>;
  callees:   Page<CallHit>;
}

export type TargetResolution =
  | { kind: 'symbol'; symbol: SymbolDef }
  | { kind: 'ambiguous'; candidates: SymbolDef[] }
  | { kind: 'not-found' };

/** Shared target grammar for every surface:
 *   123 or #123      → symbol id
 *   path/to/file.ts:name or path/to/file.ts#name → path-qualified
 *   name             → exact name (case-sensitive first, then case-insensitive)
 *   Class.method     → prefer a method named `method` in a class/type named `Class`
 *  A bare name with more than one definition returns `ambiguous` with candidates; no surface
 *  silently picks one. */
export function resolveSymbolTarget(db, input: string | number): TargetResolution;

export function findSymbols(db, query, opts?: { limit?; offset?; kind?; exportedOnly?;
  pathPrefix? }): SymbolDef[];
export function symbolContext(db, target: string | number, opts?: { usageLimit?;
  callerLimit?; calleeLimit?; offset?; kinds?: ReferenceKind[]; includeUnresolved?: boolean }):
  SymbolContext | { error: 'ambiguous'; candidates: SymbolDef[] } | null;
export function callers(db, target, opts?): Page<CallHit>;
export function callees(db, target, opts?): Page<CallHit>;
export function callPath(db, from, to, opts?: { maxDepth?; maxPaths? }): { nodes: SymbolDef[] }[];
```

### `src/graph/analysis.ts`

```ts
export interface ImpactReport {
  symbol: SymbolDef;
  directCallers: CallHit[];                    // ≤200, one per caller symbol
  directCallersTotal?: number;                 // true count before the 200 cap
  transitiveCallers: {
    total: number;                             // true distinct callers within depth
    byDepth: { depth: number; symbols: SymbolDef[] }[]; // ≤200 flattened
    omitted?: number;                         // symbols dropped from byDepth by the cap
  };
  affectedFiles: { path: string; reason: 'caller' | 'importer' }[]; // ≤200
  affectedFilesTotal?: number;
  affectedTests: { path: string; reason: string }[];               // ≤200
  affectedTestsTotal?: number;
  exportedSurface: boolean;          // exported/public
  crossModule: boolean;              // callers in a different two-segment module
  breakingChange: 'likely' | 'possible' | 'unlikely';
  confidence: ResolutionConfidence;  // weakest link in the chain
}
export function impact(db, symbol, opts?): ImpactReport;
export function testsFor(db, symbol, opts?): { tests: { path: string; reason: string }[] };
export function deadCode(db, opts?): Page<DeadSymbol>; // one symbol per entry; limit/offset page, total counts symbols
export function findCycles(db, opts?): { files: string[]; kind: 'import' | 'call' }[];
export function hotspots(db, opts?): { symbol: SymbolDef; score: number; fanIn: number;
  complexity: number; churn: number }[];
export function architecture(db, opts?): {
  files: { path: string; imports: string[] }[];
  entryPoints: SymbolDef[];
  modules: { name: string; files: number; outgoing: number; incoming: number }[];
};
export function coChange(db, path, opts?): { path: string; count: number; support: number }[];
export function similarSymbols(db, symbol, opts?): { symbol: SymbolDef; similarity: number }[];
```

**Classification semantics** (fixed, documented, deterministic):

- `breakingChange: 'likely'` — exported/public symbol with any transitive caller in a different
  module (first two path segments; `.` for root files).
- `breakingChange: 'possible'` — exported/public with only same-module callers, or with no
  callers at all.
- `breakingChange: 'unlikely'` — unexported.
- Confidence does not affect this label; `impact.confidence` reports the weakest link
  separately.
- `risk.level: 'high'` — `breakingChange: 'likely'`, or fan-in ≥ 20, or the symbol is in the top
  10% of hotspot scores. `'medium'` — `'possible'`, or fan-in ≥ 5. `'low'` otherwise. Each level
  carries human-readable `reasons`.
- `hotspots.score = fanIn * complexity * (1 + churn)`, where `churn` is the number of commits
  touching the symbol's file; ordered by score desc, then path/id.
- `similarSymbols.similarity = 1 - hamming64(hashA, hashB) / 64`; default threshold `0.7`.
- `architecture.modules` groups by the first two path segments; entry points are exported symbols
  in conventional entry files (`main`, `index`, `cli`, `app`, `server`, route/handler) or in files
  with zero incoming resolved imports (capped and ordered).

Test detection: path conventions (`*.test.*`, `*.spec.*`, `test_*`, `*_test.*`, `__tests__/`,
`tests/`) plus reachability from test files over the `imports` table and resolved call edges; both
reasons reported.

Dead exports: exported symbols with zero resolved incoming references, excluding entry points
(`main`, `index`, CLI files, route/handler conventions, files with no importers) and with the
caveat that dynamic/reflective usage is invisible.

### `src/git/history.ts`

```ts
export interface SymbolCommit { sha: string; message: string; author: string; date: string;
  change: 'introduced' | 'modified' | 'renamed' | 'reverted' | 'deleted';
  insertions?: number; deletions?: number; entities: { id: string; type: string; name: string }[];
  confidence: 'exact' | 'file-level'; }
export function symbolHistory(db, repoRoot, symbol, opts?: { limit? }): {
  symbol: SymbolDef;
  commits: SymbolCommit[];
  authors: { name: string; commits: number }[];
  firstSeen: string | null;
  lastChanged: string | null;
  related: { decisions: EntitySummary[]; bugs: EntitySummary[]; patterns: EntitySummary[];
    requirements: string[] };
};
export function fileHistory(db, repoRoot, path, opts?): SymbolHistory['commits'];
```

- **Exact history contract.** Run `git log -L <start>,<end>:<path>` against `HEAD`, with spans
  converted from the index's 0-based tree-sitter rows to git's 1-based lines. Do **not** pass
  `--follow` (git rejects `--follow` with `-L`). `-L` follows content across renames by itself;
  a rename is reported as `modified`, not claimed as `renamed`.
- Verify the indexed file still matches `HEAD` (compare the stored hash with `git show HEAD:<path>`).
  If it differs — a dirty edit to that file, index behind HEAD, symbol moved — degrade to file-level
  history and label every commit `confidence: 'file-level'`. Never claim `exact` for a span that
  no longer matches.
- Fall back to the indexed `commits`/`commit_files` tables when git is unavailable, the repo is
  shallow, or the file is generated. Non-git directories return file-level rows, never an error.
- Link entities by commit sha (`entities.commit_sha`) and by `entity_symbols`; also match
  `@req` requirement links. No full-history diff index is added; results are cached in `cache`
  keyed by `history:<file-hash>:<start>:<end>:<n>` when useful.
- Cap commits (default 50 in the API; `explain` asks for 10) and time.

### `src/explain.ts`

```ts
export interface ExplainOptions { budgetTokens?: number; history?: boolean; depth?: number;
  includeSnippets?: boolean; }
export interface ExplainResult {
  target: SymbolDef;
  definitions: SymbolDef[];
  definitionsTotal?: number;         // true count before the 200 cap
  usages: SymbolContext['usages'] & { omitted: number };
  callers: SymbolContext['callers'] & { omitted: number };
  callees: SymbolContext['callees'] & { omitted: number };
  impact: ImpactReport;
  history?: SymbolHistory;
  dataflow: { tables: string[]; queries: number };
  requirements: string[];
  risk: { level: 'low' | 'medium' | 'high'; reasons: string[] };
  confidence: ResolutionConfidence;
  budget: { usedTokens: number; truncated: boolean; dropped?: Record<string, number> };
}
export function explain(db, repoRoot, target, opts?): ExplainResult;
```

- Section order is fixed; each section reports `total` and `omitted`.
- **History is on by default** (10 commits), because the acceptance criterion is a single call that
  answers *why*; callers that need speed pass `history: false` / `--no-history`. The MCP tool and
  CLI flag expose the same default.
- Token budget approximated as `chars / 4`; default 4,000, hard cap 20,000. The mandatory skeleton
  is measured first and may exceed a tiny budget (then `truncated: true` with the truthful cost).
  `usedTokens` is the real serialized cost excluding the `budget` field; `dropped` records how many
  items each section lost. Snippets off by default; when on, line-anchored and capped to 3 lines
  per hit.
- `explain` is read-only and may call `syncSafe` in the MCP handler, as existing tools do.

## Surface changes

### CLI

New verbs (each with `--json`, paging, and stable ordering):

| Verb | Purpose |
|------|---------|
| `deepindex find <query>` | Ranked symbol definitions with usage/caller counts |
| `deepindex usages <symbol>` | All usages, `--calls-only`, paging |
| `deepindex callers <symbol>` / `callees <symbol>` | Resolved call graph direction |
| `deepindex impact <symbol>` | Blast radius, affected tests, breaking-change signal |
| `deepindex explain <symbol>` | Composite answer, `--budget`, `--history`, `--json` |
| `deepindex history <symbol\|path>` | Symbol/file timeline + linked decisions/bugs/requirements |
| `deepindex analyze <dead-code\|cycles\|hotspots\|architecture\|similar>` | Analysis reports |

- Refactor issue #23.4/23.5: move each verb's logic into `src/commands/<verb>.ts` with a pure
  `runX(db, options)`; `src/cli.ts` keeps only Commander wiring, so tests can import and assert in
  process. This also retires the 0%-coverage blind spot for new and migrated verbs.
- `retrieve` gains additive JSON fields only: per-hit `usageCount`, `callerCount`, and `symbols[].id`.
- Existing text output remains unchanged unless a new flag is used.

### MCP (new read-only tools)

| Tool | Input | Notes |
|------|-------|-------|
| `find_symbol` | `query`, `limit`, `kind?` | Definitions + counts |
| `find_usages` | `symbol`, `kind?`, `limit`, `offset` | Line-anchored, no snippets by default |
| `call_graph` | `symbol`, `direction`, `limit` | `callers`/`callees`/`both` (direct pages) |
| `impact` | `symbol`, `depth`, `include_tests` | Blast radius + breaking-change signal |
| `explain_symbol` | `symbol`, `budget`, `history`, `include_snippets` | Composite |
| `symbol_history` | `symbol` or `path`, `limit` | Timeline + linked entities |

- Every tool defaults to bounded results and reports `total`/`omitted`.
- Update server instructions and tool descriptions to state the read-only + git-sync-on-read
  behavior (issue #23.11).

### Dashboard

- Symbol detail panel: definitions, usages, callers/callees, impact summary, history timeline.
- Search view: symbol hits alongside existing entity/file hits (additive).
- New Architecture view: entry points, module dependency map, cycles, hotspots.
- New read-only endpoints: `/api/symbols/search`, `/api/symbol`, `/api/impact`, `/api/history`,
  `/api/architecture`, `/api/hotspots`. Existing endpoints unchanged.
- No write endpoints; no new runtime dependencies.

## Open issue inclusion

### GitHub #25 — Claude Code installer/hooks (in scope, correctness)

- Emit Claude Code's required array-of-groups hook shape.
- Append/dedupe per event; never replace pre-existing handlers.
- Read hook payload from stdin (`session_id`, `hook_event_name`) and pass it to `sessionEnd`;
  stop writing `session-unknown.md`.
- Mark `SessionEnd` `async: true` so shutdown does not cancel it; prefer a resolved local binary
  when available, keep `npx -y` as the portable fallback.
- Print an explicit “restart Claude Code for hooks to take effect” line.
- Tests for shape, merge, stdin, and idempotency.

### GitHub #23 — pre-release findings

| Item | Decision |
|------|----------|
| 1. Deleted files never pruned | **Include.** Walk-authoritative prune in `build.ts`, cascade; test. |
| 2. `freshness` non-monotonic | **Include.** `files.checked_at`; share checked within TTL; empty repo = 1.0. |
| 3. Relationship set quadratic | **Include.** Cap derived relationships to the most recent N commits per file (default 200), configurable; document meaning change. |
| 4. `cli.ts` 0% coverage | **Include.** Extract verb logic into `src/commands/*`; in-process tests. |
| 5. Five verbs' exit codes unasserted | **Include.** Add assertions for `index`, `retrieve`, `search`, `install`, `mcp serve`. |
| 6. Dashboard UI untested | **Defer.** Needs a React test stack; out of release scope; API layer stays tested. |
| 7. Eight grammars lack parse fixtures | **Include.** Minimal fixtures for html, css, vue, svelte, haskell, clojure, erlang, zig. |
| 8. Timing-dependent tests | **Include.** Replace sleeps with deterministic fakes/seams. |
| 9. Floating workflow action majors | **Include.** Pin actions to commit SHAs. |
| 10. npm audit upstream advisories | **Document only.** Upstream `sharp`/`onnxruntime`; `--omit=optional` escape hatch stays. |
| 11. MCP “read-only” claim vs sync writes | **Include.** Clarify docs and tool descriptions. |

**Sanctioned behavior changes.** Three existing behaviors change on purpose, and their pinned
tests/goldens are updated with the release documented as a meaning change:

1. `health.dimensions.freshness` switches from `parsed_at` plus a `0.5` fallback to `checked_at`
   (empty store = `1.0`).
2. Derived entity relationships are capped per file (default 200), so very large histories produce
   fewer `relates_to`/`fixes` rows.
3. Method symbols are now captured (TypeScript/JavaScript, Go), so symbol counts, retrieve seeds,
   and dashboard counts rise.

Everything else — `retrieve` ranking, search outputs, existing MCP tools, existing dashboard
endpoints — remains unchanged; call edges are opt-in via `kinds` for existing BFS consumers.

## Parallel execution model

The work is split into **file-owned workstreams** so agents can run concurrently in git worktrees
with a deterministic merge order. Wave 0 lands the shared contract first; later waves never edit
another stream's files.

### Wave 0 — foundation (single stream, merge first)

| Files | Work |
|-------|------|
| `src/types.ts` | New shared types/interfaces (`SymbolDef`, `UsageHit`, `CallHit`, `SymbolContext`, `ImpactReport`, `SymbolHistory`, `ExplainResult`, refs). |
| `src/graph/db.ts` | Schema v8 DDL, `checked_at`, unique edge index, version/migration. |
| `docs/adr/0011-...` | ADR skeleton for the reference/call graph approach. |
| `tests/helpers/ref-db.ts` | Synthetic DB helper shared by query/analysis tests. |

Exit: `tsc` clean, existing suite green, contract compiles.

### Wave 1 — parallel (after Wave 0 merges)

| Stream | Owns | Work | Depends |
|--------|------|------|---------|
| **WS-1 Reference graph** | `src/graph/parse.ts`, `src/parser/languages.ts`, `src/graph/reference-graph.ts` (new), `src/graph/build.ts` | Occurrence extraction, symbol name spans, resolution, persists refs/edges/fingerprints, prune deleted files (#23.1). | Wave 0 |
| **WS-4 History** | `src/git/history.ts` (new), `src/git/walker.ts` (hunk fetch only), `tests/helpers/git-fixture.ts` | Symbol/file history, exact-vs-file confidence, entity/requirement linking, co-change query. | Wave 0 |
| **WS-9 Installer/hooks #25** | `src/mcp/install.ts`, `src/install.ts`, `src/hooks/session-end.ts`, `src/cli.ts` (hook-stdin block only) | Hook shape, merge/dedupe, stdin payload, async SessionEnd, restart message, tests. | Wave 0 |
| **WS-10 Backlog #23** | `src/health.ts`, `src/git/indexer.ts` (relationship cap), `.github/workflows/*`, `tests/grammars.test.ts`, `tests/cache.test.ts` | Freshness monotonicity, relationship cap, SHA-pinned actions, grammar fixtures, timing hygiene, docs for #23.10/11. | Wave 0 |

### Wave 2 — parallel (after WS-1 schema/data lands; contracts already frozen)

| Stream | Owns | Work | Depends |
|--------|------|------|---------|
| **WS-2 Query core** | `src/graph/query.ts` (new), `src/graph/symbol-graph.ts` | `findSymbols`, `symbolContext`, callers/callees, `callPath`. | WS-1 data |
| *WS-4 continues* | — | Finish history + tests. | — |
| *WS-9 / WS-10 continue* | — | Finish. | — |

### Wave 3 — parallel (after WS-2 + WS-4 interfaces)

| Stream | Owns | Work | Depends |
|--------|------|------|---------|
| **WS-3 Analysis** | `src/graph/analysis.ts` (new) | Impact, tests-for, dead code, cycles, hotspots, architecture, co-change, similar symbols. | WS-1, WS-2 |
| **WS-5 Explain** | `src/explain.ts` (new) | Composite answer + token budget. | WS-2, WS-3, WS-4 |
| **WS-7 CLI** | `src/cli.ts`, `src/commands/*` (new), `tests/cli*.test.ts` | Verb extraction, new verbs, exit-code tests (#23.4/5). | WS-5 |
| **WS-6 MCP** | `src/mcp/tools.ts`, `src/mcp/server.ts`, `tests/mcp.test.ts` | Six new tools, schemas, bounded output, docs (#23.11). | WS-5 |
| **WS-8 Dashboard** | `dashboard/api.ts`, `dashboard/src/**`, `tests/dashboard-api.test.ts` | Symbol detail, architecture view, endpoints. | WS-3, WS-4 |

WS-6/7/8 can start against the Wave 0 contracts and real WS-2 functions as they land; integration
tests gate the merge.

### Wave 4 — integration & release (single stream)

- Cross-surface consistency tests: same symbol query through CLI, MCP, dashboard API returns the
  same ids/counts (within documented budget differences).
- Determinism and performance checks on `fixtures/sample-repo` and this repository.
- Docs: README, USAGE, DESIGN, AGENTS, ADRs, release notes.
- Version `0.4.0`; verify gate; `pnpm smoke`; dashboard build; tarball contents check.

### File ownership rules

- No stream edits another stream's files. Shared files are Wave 0 or explicitly assigned:
  `src/types.ts` (Wave 0), `src/graph/db.ts` (Wave 0), `src/graph/build.ts` (WS-1),
  `src/cli.ts` (WS-9 for hook stdin early, then WS-7), `src/git/indexer.ts` (WS-10).
- Integration edits to `src/index.ts` are Wave 4 only (or additive per-stream with explicit merge
  ordering) to avoid export conflicts.
- Each stream ships tests and keeps the verify gate green on its branch before merge.

## Testing strategy

- **Extraction:** representative fixtures per major language (TS/JS, Python, Java, Go, Rust, C/C++,
  Ruby, C#, Swift, Kotlin, PHP) asserting call/reference kinds, enclosing symbols, declaration
  exclusion, import exclusion, and caps.
- **Resolution:** same-file exact, imported exact, ambiguous heuristic, unresolved, receiver
  heuristic, re-resolution after adding a definition, idempotent edges.
- **Queries:** ordering, pagination, confidence filtering, empty results, deleted-file cascade.
- **Analysis:** impact depths, test detection, dead-export exclusions, cycle detection, hotspot
  ordering, architecture entry points, co-change thresholds, similarity determinism.
- **History:** git fixture with introduce/modify/rename/revert; exact span vs file-level fallback;
  entity/requirement links; no-git fallback.
- **Explain:** budget truncation, section totals/omitted, deterministic output, snippets off/on.
- **Surfaces:** CLI JSON golden shapes and exit codes; MCP schema + bounded results; dashboard API
  status/shape; backward-compatibility pins for existing endpoints.
- **Backlog:** #25 installer shapes/merge/idempotency; #23 pruning, freshness monotonicity,
  relationship cap, grammar fixtures, timing tests without sleeps.
- **Performance:** cold build on `fixtures/sample-repo` stays under the measured baseline × 2;
  resolution is a single SQL pass; no query does per-row file reads.
  Record measured numbers in the release notes.

## Risks and mitigations

| Risk | Mitigation |
|------|------------|
| False-positive callers mislead refactors | Confidence labels; unresolved excluded by default; docs state limits. |
| Dynamic dispatch / reflection invisible | `heuristic` receiver rule; dead-code and callers documented as best-effort. |
| Index-time regression | Name-filtered occurrences; per-file caps; one resolution pass; benchmark gate. |
| 32-language long tail | Config-driven node types; generic identifier default; unsupported → unresolved, never wrong. |
| Git history cost | On-demand, commit cap, `-L` only for the symbol span, cache entries. |
| Schema migration breaks read-only handles | Plain DDL only; idempotent columns; no extension dependency. |
| Token explosion | Budgets, offsets, totals/omitted, snippets off by default. |
| Parallel merge conflicts | Wave 0 contracts + file ownership matrix + merge order. |

## Success criteria

- On this repository, `explain <a real function>` returns definitions, usages, callers, impact,
  and history in one call with confidence labels.
- A refactor query (`impact <exported symbol>`) lists affected files/tests and a breaking-change
  signal.
- History queries return commits plus linked decisions/bugs/patterns/requirements for symbols the
  git KG already knows about.
- Existing `retrieve`/`search`/semantic outputs and tests are unchanged (additive fields only).
- All four surfaces (CLI, MCP, dashboard API, library exports) expose the same core results.
- Verify gate green; coverage ≥ 70%; `pnpm smoke` green; dashboard builds.
- GitHub #25 fixed; applicable #23 items fixed; deferred items documented.

## What is left to the builder

- Exact per-language `callNodes`/`referenceNodes` sets and the order of the fallback chain.
- Exact token-approximation and snippet caps within the stated bounds.
- UI composition of the new dashboard views within the existing design system.
- Test fixture content beyond the required cases.
- Release-note wording and the precise measured performance numbers.
