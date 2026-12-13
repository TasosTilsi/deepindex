# Deferred Minors Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans. Steps use checkbox (`- [ ]`) syntax.

**Goal:** Close the code/test-addressable deferred minors from the two v0.4.0 plans: one-line span ambiguity, remaining parser binding gaps, resolver/doc leftovers, subdirectory file-level history, watcher/test hardening, dashboard race coverage, and stale comments.

**Architecture:** Add source columns to symbols (schema v10) for true span containment, widen the binding collector for the remaining pattern forms, fix the resolver/documentation leftovers, rebase git-index file paths for subdir stores, harden the watcher/tests, and extract the dashboard search race into a pure testable helper. Genuinely pre-existing language gaps (PHP/Dart params, Elixir shadowing, compound receivers, default-import members) stay documented rather than expanded.

**Tech Stack:** TypeScript NodeNext ESM, better-sqlite3, tree-sitter, vitest, React/Vite dashboard, MCP SDK.

**Spec:** The deferred-minor lines in the two ledgers/plans: `docs/superpowers/plans/2026-12-12-verify-fixes.md` and `docs/superpowers/plans/2026-12-12-code-intelligence-backlog.md`, plus the final review’s accepted-limitations list.

## Global Constraints

- ESM/NodeNext `.js` imports; deterministic output; additive public shapes; Node 22 for native deps; no tooling-dir edits; every behavior change tested.
- Schema v10: one idempotent migration gated on `user_version < 10`; adds `symbols.start_col`/`end_col`; forces one re-parse like v8/v9.
- Do not regress v9 local/import bindings, shadowing, receiver direct-member rules, namespace aliases, Rust impl resolution, history prefixing, or the dashboard guards.
- Genuinely pre-existing language gaps stay documented; do not attempt a general parser taxonomy rewrite.

## Review Focus

- One-line class/method/local and same-line sibling spans resolve/exclude correctly with columns.
- Rust nested-fn/shorthand/Scala-for bindings; Rust closures; no false refs.
- Impl-header type refs, Elixir dotted module targets, scoped impl naming, path-qualified impl.
- Subdir file-level history matches the indexed paths.
- Watcher test uses the real schema; dashboard race logic has in-tree tests.
- Docs no longer say schema v8/build verb where they should not.

---

### Task 1: Schema v10 symbol columns and true span containment

**Files:**
- Modify: `src/graph/db.ts`, `src/graph/parse.ts`, `src/graph/build.ts`, `src/graph/symbol-rows.ts`, `src/graph/query.ts`, `src/graph/reference-graph.ts`, `src/types.ts`
- Test: `tests/schema-upgrade.test.ts`, `tests/reference-resolution.test.ts`, `tests/ref-schema.test.ts`

**Interfaces:**
- `symbols` adds `start_col INTEGER NOT NULL DEFAULT 0`, `end_col INTEGER NOT NULL DEFAULT 0`; `SymbolDef` adds `startCol`/`endCol` (additive).
- Parser records tree-sitter `startPosition.column`/`endPosition.column`.
- `isWithinSpan`/`strictlyWithinSpan`/`isDirectMember`/`nestedSymbolIds`/`findReceiverMethod` compare `(line, col)` when lines overlap.
- v10 migration gated, idempotent, forces one re-parse; version pins updated.

- [ ] Step 1: failing tests — one-line class/method/local: `class A { m(){ const run=()=>1; return run; } test(a:A){ return a.run(); } }` → `a.run()` unresolved; same-line sibling classes both remain findable; a real direct method still resolves.
- [ ] Step 2: implement the migration, parser columns, mapper/query/containment logic; update schema-upgrade pins.
- [ ] Step 3: focused + full suite.
- [ ] Step 4: commit.

---

### Task 2: Remaining parser binding gaps (Rust/Scala)

**Files:**
- Modify: `src/graph/parse.ts`
- Test: `tests/reference-parse.test.ts`, `tests/reference-resolution.test.ts`

**Interfaces:**
- `rustPatternBinding` returns a decision only when the node is inside the pattern subtree; otherwise fall through to the general parameter/declaration rules (nested `fn` params inside `for`/`match`/`let` bodies bind again).
- Rust shorthand struct-pattern bindings (`Point { x }`) bind `x`; Rust closures bind their parameters.
- Scala `val`/`var` inside `for` bodies is no longer suppressed by the Rust-only `for_expression` gate.

- [ ] Step 1: failing tests for each form; confirm RED.
- [ ] Step 2: implement; keep existing Rust/Scala binding tests green.
- [ ] Step 3: focused + full suite.
- [ ] Step 4: commit.

---

### Task 3: Resolver/documentation leftovers

**Files:**
- Modify: `src/graph/reference-graph.ts`, `src/graph/parse.ts`, `src/graph/query.ts`, `src/graph/taxonomy.ts`
- Test: `tests/reference-resolution.test.ts`, `tests/reference-parse.test.ts`, `tests/graph-query.test.ts`

**Interfaces:**
- Impl-header implemented-type occurrence remains a reference (filter internal `impl` symbols from `declarationNames`).
- Single-dot Elixir module names (`App.Web`) are targetable: `resolveSymbolTarget` falls back to bare-name when path/class resolution is not-found.
- Scoped Rust impl paths (`impl crate::Service`) name the container `Service`; path-qualified impl targets match.
- Duplicate-impl and cross-impl negative tests; path-qualified impl test.

- [ ] Step 1: failing tests; confirm RED.
- [ ] Step 2: implement; preserve the hidden impl container.
- [ ] Step 3: focused + full suite.
- [ ] Step 4: commit.

---

### Task 4: Subdirectory file-level history and duplicate rev-parse

**Files:**
- Modify: `src/git/indexer.ts`, `src/git/walker.ts`, `src/git/history.ts`, `src/graph/build.ts`
- Test: `tests/git-history.test.ts`

**Interfaces:**
- `gitIndex` rebases commit-file paths from the git top level to the indexed `repoRoot` (or stores both), so a subdir store’s file-level fallback can match `files.path`.
- `symbolHistory` resolves the top level once and threads it into `matchesHead`/`fetchSymbolLog` instead of two `rev-parse` calls.

- [ ] Step 1: failing test — index `packages/foo`, force a dirty/unmatched span, assert the file-level fallback returns the subdir file’s commits.
- [ ] Step 2: implement rebasing and the single top-level lookup.
- [ ] Step 3: focused + full suite.
- [ ] Step 4: commit.

---

### Task 5: Watcher/retrieve/cycles test hardening

**Files:**
- Modify: `src/watcher.ts`, `tests/watcher.test.ts`, `tests/retrieve.test.ts`, `tests/graph-analysis.test.ts`
- Test: the same files

**Interfaces:**
- Watcher test seeds via `initDb` (or a shared schema helper) instead of duplicate DDL; the read-only handle is either used or removed with the interface updated; comment fixed.
- Retrieve adds a parser-realistic start-at-declaration case.
- Cycles offset test asserts the last element and contiguity; keep the fixture ordering deterministic.

- [ ] Step 1: implement tests/cleanup; confirm RED where behavior changes.
- [ ] Step 2: focused + full suite.
- [ ] Step 3: commit.

---

### Task 6: Dashboard race coverage and consistency

**Files:**
- Modify: `dashboard/src/views/Search.tsx`, `dashboard/src/App.tsx`, `dashboard/src/useApi.tsx`, `dashboard/src/DetailPanel.tsx`, `dashboard/src/views/Entities.tsx`, `dashboard/src/views/KnowledgeGraph.tsx`
- Test: new `dashboard` pure helper test under `tests/` (no React test stack) and existing dashboard build

**Interfaces:**
- Extract the search request state (latest pending query, result mode, stale-response rejection, mode re-run) into a pure helper in `dashboard/src/` and add a vitest suite for the race transitions.
- Use `callSitePath` for dashboard caller rows.
- Replace the StrictMode-unsafe first-run booleans with previous-value comparisons; remove the redundant qs invalidation.
- Keep the overview cancellation and filter-reset behavior.

- [ ] Step 1: failing pure-helper tests for the race transitions; confirm RED.
- [ ] Step 2: implement the helper/component changes.
- [ ] Step 3: helper tests + dashboard build + full suite.
- [ ] Step 4: commit.

---

### Task 7: Stale comments and known-limitations docs

**Files:**
- Modify: `src/watcher.ts`, `src/graph/reference-graph.ts`, `docs/DESIGN.md`, `docs/USAGE.md`, `docs/release/v0.4.0-verification.md`
- Test: grep/doc checks

**Interfaces:**
- `deepindex build` comment → `deepindex index`.
- Any remaining schema-v8 references in current docs → v10-aware wording; the release doc’s upgrade section covers v8/v9/v10 gating.
- Add the accepted known limitations (PHP/Dart params, Elixir shadowing, compound receivers, default-import members) to the release doc’s Known limitations list.

- [ ] Step 1: apply; grep for stale claims.
- [ ] Step 2: commit.

---

### Task 8: Final gate

- [ ] Step 1: `pnpm exec tsc --noEmit && pnpm --dir dashboard exec tsc --noEmit && pnpm exec tsc -p tsconfig.test.json --noEmit`.
- [ ] Step 2: `pnpm test`.
- [ ] Step 3: `CI=1 pnpm exec vitest run`.
- [ ] Step 4: `pnpm --dir dashboard build`; `pnpm smoke`.
- [ ] Step 5: surface re-check one-line spans, Rust/Scala bindings, subdir history, dashboard helper tests.
- [ ] Step 6: no commit unless a fix is needed.

## Self-Review

- **Spec coverage:** one-line spans (Task 1); Rust/Scala bindings (Task 2); resolver/doc leftovers (Task 3); subdir history/rev-parse (Task 4); watcher/retrieve/cycles tests (Task 5); dashboard race coverage (Task 6); stale docs/known limitations (Task 7); gate (Task 8).
- **Not included:** general parser taxonomy rewrite, PHP/Dart/Elixir expansion, compound receivers, default-import member resolution, release packaging/tag/publish. These remain documented limitations.
- **Schema:** one v10 migration for symbol columns; v9 tables unchanged.
