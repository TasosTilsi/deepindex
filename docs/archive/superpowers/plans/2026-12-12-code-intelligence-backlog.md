# Code Intelligence Backlog Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax.

**Goal:** Close every remaining finding from the whole-codebase review on the open `feat/v0.4.0-code-intelligence` branch: parser coverage (Go/Elixir/Rust), scope-aware resolution (shadowing, destructuring, receiver locals, namespace aliases), history/callee/watcher correctness, dashboard races, and the remaining low-risk cleanup.

**Architecture:** Extend the parser's symbol/reference extraction first (Go/Elixir types, destructuring, binding positions, Rust impl containers), then add schema-v9 scope/alias tables consumed by the resolver, then fix the consumers (history, callee API, watcher, retrieve, cycles, dashboard) and finish with a full gate. Every change is additive and covered by a synthetic-repo test.

**Tech Stack:** TypeScript (NodeNext ESM), better-sqlite3, tree-sitter, vitest, React/Vite dashboard, MCP SDK.

**Spec:** `docs/superpowers/plans/2026-12-12-verify-fixes.md` → “Follow-up backlog from whole-codebase review”, plus the `/verify` findings in that plan’s Context.

## Global Constraints

- ESM/NodeNext: every relative import carries `.js`.
- Deterministic output; unresolved evidence stays `unresolved`, never guessed.
- Existing public shapes stay compatible; new fields are additive.
- Schema changes are v9 migrations: idempotent, gated on `user_version < 9`, and must force one re-parse exactly like the v8 path. Older stores self-heal; no manual rebuild.
- Node 22 for native `better-sqlite3`.
- Do not modify `.claude/`, `.omitting`, `.scratch/`, or other tooling state.
- Every behavior change has a test; no test may be vacuous.
- Preserve the current resolver guarantees: compound receivers unresolved, `this`/`self`/implicit-`this` resolve, module-level filtering, namespace forms currently documented as unresolved until Task 4.

## Review Focus

- Go/Elixir/Rust declarations are symbols; Rust `impl` does not create a duplicate user-facing definition.
- A shadowed parameter/local never produces a call edge to a same-named function.
- Destructuring defaults/computed keys emit refs; binding positions do not.
- A receiver call never binds to a local inside another method.
- Namespace/package-qualified calls resolve to the imported file's unique exported member.
- Subdirectory indexes get exact history; CRLF does not defeat the cleanliness gate.
- Callee rows report the call-site path and line together (or the definition location consistently).
- Watcher cache invalidation actually deletes; retrieve summaries use 0-based rows; `analyze cycles` pages by offset.
- Dashboard project/mode changes cannot leave another project's or mode's data on screen.

---

### Task 1: Go and Elixir type symbols; Rust impl container

**Files:**
- Modify: `src/parser/languages.ts`, `src/graph/parse.ts`, `src/graph/query.ts` (hide internal `impl` symbols)
- Test: `tests/reference-parse.test.ts`, `tests/reference-resolution.test.ts`, `tests/grammars.test.ts`

**Interfaces:**
- Go `type_spec`/`type_alias` produce a type-kind symbol named by the spec; `type_declaration` no longer maps to a null-yielding kind.
- Elixir `call` nodes targeting `defmodule`/`def`/`defp`/`defmacro` produce symbols; those call nodes are not emitted as references.
- Rust `impl_item` produces an internal `impl` container symbol (span = impl block, name carries the implemented type) and does not collide with the struct in user-facing queries; `findSymbols`/`resolveBareName` ignore `kind = 'impl'`.

- [ ] **Step 1: Write failing tests** — index a Go file (`type Service struct{}` + `func (s *Service) Run()`), an Elixir `.ex` (`defmodule Demo do def run, do: 1 end`), and a Rust file (`struct Service; impl Service { fn run(&self){} }`). Assert `find Service` returns one user-facing class (not a phantom), `s.Run()` resolves, and the Elixir module/function are findable.
- [ ] **Step 2: Run them** — expect missing Service/Elixir symbols and the Rust duplicate.
- [ ] **Step 3: Implement** the language mappings and internal `impl` filtering.
- [ ] **Step 4: Run focused + full suite.**
- [ ] **Step 5: Commit.**

---

### Task 2: Destructuring defaults/computed keys; binding positions

**Files:**
- Modify: `src/graph/parse.ts`
- Test: `tests/reference-parse.test.ts`, `tests/reference-resolution.test.ts`

**Interfaces:**
- `collectReferences` descends into destructuring default values and computed keys; it skips only binding identifiers and non-computed keys.
- `isBindingName` covers `for…of`/`for…in` declarations, `catch` parameters, Python `for`/`with…as`/comprehensions/lambda targets, and Go/Rust field/variant names.

- [ ] **Step 1: Write failing tests** — `{ x = helper() }` and `const { [key]: v } = obj` emit refs for `helper`/`key`; `for (const x of items)`, `catch (e)`, Python `for x in`, Go struct field, Rust field emit no refs for the binding.
- [ ] **Step 2: Run them** — expect missing defaults/keys and false refs.
- [ ] **Step 3: Implement** the pattern traversal/binding rules.
- [ ] **Step 4: Run focused + full suite.**
- [ ] **Step 5: Commit.**

---

### Task 3: Schema v9 local bindings; shadowing

**Files:**
- Modify: `src/graph/db.ts`, `src/graph/build.ts`, `src/graph/parse.ts`, `src/graph/reference-graph.ts`
- Test: `tests/schema-upgrade.test.ts`, `tests/reference-resolution.test.ts`

**Interfaces:**
- Schema v9 adds **both** `local_bindings(id, symbol_id, name, start_line, end_line)` (FK to symbols, cascade) and `import_bindings(id, file_id, local_name, target_file_id, imported_name)`. Task 5 uses the latter; do not bump the schema version again there.
- `ParsedFile`/`parse.ts` collects parameter/local binding names with the enclosing symbol id; `build.ts` inserts them per file and prunes on reparse.
- `resolveReferences`: a ref whose name matches a `local_bindings` row for its `from_symbol_id` is `unresolved` and emits no edge, before same-file/imported/global matching.

- [ ] **Step 1: Write failing tests** — `function shadowFn(){} function caller(shadowFn){ return shadowFn(); }` → caller has no edge to `shadowFn`; a local `const helper` shadowing a function behaves the same; non-shadowed calls still resolve.
- [ ] **Step 2: Run them** — expect the wrong `exact` edge.
- [ ] **Step 3: Implement** the v9 migration, binding collection/insertion, and resolver check. Update `tests/schema-upgrade.test.ts` for v9.
- [ ] **Step 4: Run focused + full suite.**
- [ ] **Step 5: Commit.**

---

### Task 4: Receiver locals and self-references

**Files:**
- Modify: `src/graph/reference-graph.ts`, `src/graph/analysis.ts`
- Test: `tests/reference-resolution.test.ts`, `tests/graph-analysis.test.ts`

**Interfaces:**
- `findReceiverMethod` considers only direct members (reuse `isDirectMember`), not symbols nested inside method bodies.
- `deadCode`'s referenced set and `queryCallers`/`directCallers` exclude `target_symbol_id = from_symbol_id`.

- [ ] **Step 1: Write failing tests** — `a.localRun()` where `localRun` is a `const` inside another method → `unresolved`; a recursive exported function is dead when nothing else calls it; `callers recur` excludes `recur`.
- [ ] **Step 2: Run them** — expect the false heuristic callee and self-reference suppression.
- [ ] **Step 3: Implement** the member/self filters.
- [ ] **Step 4: Run focused + full suite.**
- [ ] **Step 5: Commit.**

---

### Task 5: Schema v9 import bindings; namespace/package calls

**Files:**
- Modify: `src/graph/db.ts`, `src/graph/build.ts`, `src/graph/parse.ts`, `src/graph/reference-graph.ts`
- Test: `tests/schema-upgrade.test.ts`, `tests/reference-resolution.test.ts`

**Interfaces:**
- Uses the `import_bindings(id, file_id, local_name, target_file_id, imported_name)` table created in Task 3; do not bump the schema version again.
- Parser extracts `import * as ns`, default imports, Python `import mod`, and Rust `use ... as ns`; build inserts bindings.
- `resolveReferences`: for a ref with `ref.receiver` and no derivable type, look up `import_bindings(file_id, local_name=receiver)`, then resolve the unique exported member `ref.name` in `target_file_id` as `exact`; otherwise unresolved.

- [x] **Step 1: Write failing tests** — TS `import * as lib; lib.helper()`, Python `import lib; lib.helper()`, Rust `use lib; lib::helper()` resolve `exact`; an ambiguous/missing member stays unresolved.
- [x] **Step 2: Run them** — expected current unresolved, confirmed RED.
- [x] **Step 3: Implement** the v9 table, binding extraction, and resolver branch. Removed the “known limitation” wording. A store already at `user_version = 9` with an empty `import_bindings` table is forced through one re-parse (metadata marker `import_bindings_extracted_at`), so the backfill happens without a second schema bump.
- [x] **Step 4: Run focused + full suite.**
- [x] **Step 5: Commit.**

---

### Task 6: Rust impl receiver resolution

**Files:**
- Modify: `src/graph/reference-graph.ts`
- Test: `tests/reference-resolution.test.ts`

**Interfaces:**
- `findReceiverMethod` searches the type's own span **and** its internal `impl` container span(s), returning a unique nested method.
- Rust `self.render()` in a separate `impl Service` resolves heuristic; free calls still do not bind to impl methods.

- [ ] **Step 1: Write the failing test** — `struct Service; impl Service { fn render(&self){} fn caller(&self){ self.render(); } }` → `render` ref targets the method.
- [ ] **Step 2: Run it** — expect unresolved.
- [ ] **Step 3: Implement** the impl-span lookup.
- [ ] **Step 4: Run focused + full suite.**
- [ ] **Step 5: Commit.**

---

### Task 7: Subdirectory history and CRLF

**Files:**
- Modify: `src/git/history.ts`, `src/git/walker.ts`, `tests/git-history.test.ts`
- Test: `tests/git-history.test.ts`

**Interfaces:**
- Resolve `git rev-parse --show-toplevel`, compute the prefix from top-level to `repoRoot`, and use `HEAD:<prefix><path>` / `-L …:<prefix><path>` for both calls.
- Prefer a `git diff --quiet HEAD -- <prefix><path>` cleanliness check (or normalize CRLF) so autocrlf checkouts do not defeat exact history.

- [ ] **Step 1: Write failing tests** — index `packages/foo` in a monorepo; `history src/foo.ts:compute` returns `exact` commits; a CRLF checkout still matches.
- [ ] **Step 2: Run them** — expect zero/file-level.
- [ ] **Step 3: Implement** the top-level/prefix logic.
- [ ] **Step 4: Run focused + full suite.**
- [ ] **Step 5: Commit.**

---

### Task 8: Callee call-site path and line

**Files:**
- Modify: `src/types.ts`, `src/graph/query.ts`, `src/commands/callgraph.ts`, `src/mcp/tools.ts`, `dashboard/src/DetailPanel.tsx`
- Test: `tests/commands.test.ts`, `tests/graph-query.test.ts`, `tests/mcp.test.ts`

**Interfaces:**
- `CallHit` adds `callSitePath: string` (the file containing the occurrence); `line` remains the 1-based call-site line.
- `queryCallees` selects the occurrence file (`JOIN files rf ON rf.id = r.file_id`); `queryCallers` sets `callSitePath = symbol.path` (same file).
- CLI renders `${callSitePath}:${line} -> ${symbol.path}:${symbol.name}` for callees; dashboard shows the call-site path and the callee definition.

- [ ] **Step 1: Write failing tests** — a call in `b.ts:12` to `foo` in `a.ts` → callee `callSitePath` is `b.ts`, `line` 12, `symbol.path` `a.ts`.
- [ ] **Step 2: Run them** — expect the callee path to be `a.ts`.
- [ ] **Step 3: Implement** the shape and renderers.
- [ ] **Step 4: Run focused + full suite + dashboard build.**
- [ ] **Step 5: Commit.**

---

### Task 9: Watcher writable cache invalidation

**Files:**
- Modify: `src/watcher.ts`
- Test: `tests/watcher.test.ts` (or add one)

**Interfaces:**
- Keep the read-only handle for reads; open a second writable handle (or open the existing one writable) for `cacheDelete`, closed in `close()`.

- [ ] **Step 1: Write a failing test** — create a DB with the `cache` table, watch, touch a file, assert the row is deleted (no readonly error).
- [ ] **Step 2: Run it** — expect the readonly error/no delete.
- [ ] **Step 3: Implement** the writable handle.
- [ ] **Step 4: Run focused + full suite.**
- [ ] **Step 5: Commit.**

---

### Task 10: Retrieve summary line bases

**Files:**
- Modify: `src/retrieve.ts`, `tests/retrieve.test.ts`
- Test: `tests/retrieve.test.ts`

**Interfaces:**
- `buildSummary` uses `start = symbol.startLine` (0-based) and `end = Math.min(symbol.endLine + 1, lines.length)`; guard `startLine < 0`; the test fixture inserts 0-based rows.

- [ ] **Step 1: Write failing test** — the `auth` function starting at row 1 summarizes `auth`, not the preceding `UNRELATED` line, and includes its last line.
- [ ] **Step 2: Run it** — expect the shifted excerpt.
- [ ] **Step 3: Implement** the line math and fixture update.
- [ ] **Step 4: Run focused + full suite.**
- [ ] **Step 5: Commit.**

---

### Task 11: `analyze cycles --offset`

**Files:**
- Modify: `src/graph/analysis.ts`, `src/commands/analyze.ts`
- Test: `tests/graph-analysis.test.ts`, `tests/commands.test.ts`

**Interfaces:**
- `FindCyclesOptions` adds `offset`; `findCycles` sorts/canonicalizes, then slices `[offset, offset + limit]` after the limit cap; `runAnalyze` passes `{limit, offset}` directly.

- [ ] **Step 1: Write failing test** — 250 cycles, `--limit 20 --offset 200` returns 20; offset 190 returns 10.
- [ ] **Step 2: Run it** — expect an empty/short page.
- [ ] **Step 3: Implement** the offset.
- [ ] **Step 4: Run focused + full suite.**
- [ ] **Step 5: Commit.**

---

### Task 12: Dashboard project/mode races

**Files:**
- Modify: `dashboard/src/views/Search.tsx`, `dashboard/src/App.tsx`, `dashboard/src/views/Entities.tsx`, `dashboard/src/views/KnowledgeGraph.tsx`
- Test: browser smoke (no React unit stack); assert via the existing Playwright smoke flow.

**Interfaces:**
- Search tracks the latest submitted/pending query and re-runs it on mode change; stale results are cleared on a new query or error; the results label always matches the mode that produced them.
- App’s `/api/overview` effect cancels/ignores stale responses and clears on `qs` change/failure.
- Entity/KnowledgeGraph type filters reset on `qs` change; filtered-empty states use the filtered count.

- [ ] **Step 1: Reproduce in the browser** — switch mode mid-search and switch projects with a filter; capture the stale state.
- [ ] **Step 2: Implement** the guards.
- [ ] **Step 3: Re-run the browser flow**; dashboard build.
- [ ] **Step 4: Commit.**

---

### Task 13: Stale messages and remaining cheap nits

**Files:**
- Modify: `src/cli.ts`, `src/hooks/payload.ts`, `src/mcp/server.ts`, `tests/reference-resolution.test.ts`
- Test: `tests/cli.test.ts`, existing focused suites

**Interfaces:**
- `repair`/`retrieve` no-index messages say `deepindex index <repo>`.
- `HookPayload` header comment covers prompt/tool, not only SessionEnd.
- `ToolResult.isError?: true`.
- The broad `toHaveLength(4)` ref assertion filters `kind = 'call'`.

- [ ] **Step 1: Update the messages/comments/types/tests.**
- [ ] **Step 2: Run focused + full suite.**
- [ ] **Step 3: Commit.**

---

### Task 14: Final gate

**Files:** none.

- [ ] **Step 1:** `pnpm exec tsc --noEmit && pnpm --dir dashboard exec tsc --noEmit && pnpm exec tsc -p tsconfig.test.json --noEmit`.
- [ ] **Step 2:** `pnpm test`.
- [ ] **Step 3:** `CI=1 pnpm exec vitest run` (coverage ≥70%).
- [ ] **Step 4:** `pnpm --dir dashboard build`; `pnpm smoke`.
- [ ] **Step 5:** Surface re-check the Go/Elixir/Rust, shadowing, destructuring, namespace, subdir-history, callee, watcher, retrieve, cycles, and dashboard flows.
- [ ] **Step 6:** No commit unless a fix is needed.

## Self-Review

- **Spec coverage:** Go/Elixir/Rust (Task 1); destructuring/binding positions (Task 2); shadowing (Task 3); receiver locals/self-refs (Task 4); namespace aliases (Task 5); Rust impl receivers (Task 6); subdir history (Task 7); callee locations (Task 8); watcher (Task 9); retrieve (Task 10); cycles offset (Task 11); dashboard races (Task 12); stale message/nits (Task 13); gate (Task 14).
- **Deliberately not included:** the install/hook security work is already fixed on the branch; the v0.4.0 release packaging/tag/publish remains a separate release step.
- **Schema:** one v9 migration (owned by Task 3) creates `local_bindings` and `import_bindings`, is gated on `user_version < 9`, and forces one re-parse, mirroring v8. Task 5 populates the import table without a second version bump.
