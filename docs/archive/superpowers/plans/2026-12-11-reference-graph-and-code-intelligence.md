# DeepIndex v0.4.0 — Reference Graph & Code Intelligence Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a deterministic reference/call graph, composite `explain`, refactor-safety analysis, architecture/reverse-engineering views, and precise-enough history to DeepIndex, exposed through CLI, MCP, and dashboard, shipping as v0.4.0 with the applicable open backlog items.

**Architecture:** Parse already visits every changed file with tree-sitter. Extend that pass to emit identifier occurrences, resolve them against the existing symbol/import graph with explicit confidence, and persist the resolved graph in SQLite schema v8. Read-only query, analysis, history, and explain modules sit on top and are exposed through thin CLI/MCP/dashboard adapters.

**Tech Stack:** TypeScript (NodeNext ESM), better-sqlite3, web-tree-sitter, Commander, zod, React/Vite dashboard, vitest.

**Spec:** `docs/superpowers/specs/2026-12-11-reference-graph-and-code-intelligence-design.md`

## Global Constraints

- Node ≥ 20; ESM only; every relative import carries `.js`.
- SQLite schema version `8`; migrations idempotent; existing stores get one forced re-parse via `markStoreStale`.
- Deterministic ordering everywhere; tie-break by stable ids/paths.
- No required LLM, network, API key, or new runtime dependency.
- `unresolved` references are never counted as callers by default; `heuristic` is always labeled.
- Default result limit 20; per-file reference cap 20,000; explain budget default 4,000 tokens, hard cap 20,000 (tokens ≈ chars / 4).
- Existing `retrieve`, `search`, `semantic_search`, CLI, MCP, and dashboard outputs stay backward compatible; additions are additive fields/new verbs/tools/endpoints.
- Verify gate before any merge: `pnpm exec tsc --noEmit && pnpm test && CI=1 pnpm test`; release also runs `pnpm smoke` and `pnpm --dir dashboard build`.
- Do not edit `.omc/`, `.planning/`, `.serena/`, `.claude/`, `.opencode/`, `.windsurf/`, `.scratch/`.
- Each task commits its own test + implementation.

## Review Focus

These are the five failure modes most likely to bite a user; each is pinned by a test in the owning task.

1. **Ambiguous symbol names** — a query for `save` must not silently attribute a caller of `save` in another module to the wrong definition. Test: Task 1.4 (import-disambiguated exact vs multi-candidate unresolved) and Task 2.2 (default excludes unresolved).
2. **Dynamic or string-based usage** — reflection, `obj[method]`, DI containers, and config-driven handlers are invisible; dead-code must not claim certainty. Test: Task 3.2 (dead-code excludes entry points and reports `reason`).
3. **Generated/minified files** — millions of identifiers must not explode index time or storage. Test: Task 1.2 (per-file cap truncates and flags).
4. **Git history edge cases** — rename, initial commit, shallow clone, non-git directory. Test: Task 4.2 (exact span history, file-level fallback, non-git fallback).
5. **Budget and pagination** — large fan-in/fan-out must not dump unbounded output or run unbounded BFS. Test: Task 2.2 (paging/totals), Task 2.3 (depth/path caps), Task 5.1 (token budget truncation).

---

## Parallel Execution & Merge Order

- **Wave 0** merges to `main` first; it defines every shared type and the schema. Nothing else merges before it.
- Then run **Wave 1** streams concurrently in separate git worktrees (`superpowers:using-git-worktrees`): WS-1, WS-4, WS-9, WS-10.
- **Wave 2** starts when WS-1 merges: WS-2 (and WS-4 if still running).
- **Wave 3** starts against frozen contracts: WS-3, WS-5, WS-6, WS-7, WS-8. WS-5 waits for WS-2/3/4 functions; WS-6/7/8 consume WS-5.
- **Wave 4** is a single integration stream.
- File ownership: `src/types.ts` and `src/graph/db.ts` are Wave 0 only. `src/graph/build.ts` is WS-1. `src/cli.ts` is WS-9 (hook block) in Wave 1, then WS-7 in Wave 3. `src/git/indexer.ts` and `src/git/extract.ts` are WS-10. No stream edits another's files.

---

## Wave 0 — Foundation

### Task 0.1: Schema v8, shared types, synthetic DB helper

**Files:**
- Modify: `src/graph/db.ts`
- Modify: `src/types.ts`
- Create: `tests/helpers/ref-db.ts`
- Test: `tests/ref-schema.test.ts`

**Interfaces:**
- Consumes: existing `initDb`.
- Produces: schema v8; `ReferenceKind`, `ResolutionConfidence`, `Page<T>`, `SymbolDef`, `UsageHit`, `CallHit`, `SymbolContext`, `ImpactReport`, `TestHit`, `DeadSymbol`, `CycleReport`, `Hotspot`, `ArchitectureReport`, `CoChangeHit`, `SimilarSymbol`, `SymbolCommit`, `SymbolHistory`, `EntitySummary`, `ExplainResult`; helper `makeRefDb`, `addFile`, `addSymbol`, `addImport`, `addRef`, `addEdge`, `addCommitFile`.

- [ ] **Step 1: Write the failing schema test**

```ts
// tests/ref-schema.test.ts
import { describe, it, expect, afterEach } from 'vitest';
import { initDb, closeDb } from '../src/graph/db.js';

describe('schema v8', () => {
  afterEach(() => closeDb());
  it('creates reference tables, checked_at, and the unique edge index', () => {
    const db = initDb(':memory:');
    expect((db.pragma('user_version', { simple: true }))).toBe(8);
    const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[])
      .map((r) => r.name);
    expect(tables).toContain('symbol_refs');
    expect(tables).toContain('symbol_fingerprints');
    const fileCols = db.pragma('table_info(files)') as { name: string }[];
    expect(fileCols.some((c) => c.name === 'checked_at')).toBe(true);
    const indexes = db.prepare("SELECT name FROM sqlite_master WHERE type='index'").all() as { name: string }[];
    expect(indexes.some((i) => i.name === 'idx_edges_unique')).toBe(true);
  });
  it('cascades refs when a file is deleted', () => {
    const db = initDb(':memory:');
    db.prepare("INSERT INTO files (path, hash, mtime, size) VALUES ('a.ts','h',1,1)").run();
    const fileId = (db.prepare('SELECT id FROM files').get() as { id: number }).id;
    db.prepare("INSERT INTO symbol_refs (file_id,name,kind,start_line,start_col,end_line,end_col,confidence) VALUES (?,?,?,?,?,?,?,?)")
      .run(fileId, 'x', 'call', 1, 0, 1, 1, 'unresolved');
    db.prepare('DELETE FROM files WHERE id = ?').run(fileId);
    expect((db.prepare('SELECT COUNT(*) c FROM symbol_refs').get() as { c: number }).c).toBe(0);
  });
});
```

- [ ] **Step 2: Run the test and confirm it fails**

Run: `pnpm exec vitest run tests/ref-schema.test.ts`
Expected: FAIL — `user_version` is 7 and `symbol_refs` does not exist.

- [ ] **Step 3: Implement schema v8 in `src/graph/db.ts`**

Set `SCHEMA_VERSION = 8`. Add `SCHEMA_V8` with the `symbol_refs` and `symbol_fingerprints` DDL and indexes from the spec (including `receiver_type TEXT`). Add `CREATE UNIQUE INDEX IF NOT EXISTS idx_edges_unique ON edges(from_symbol_id, to_symbol_id, kind);`. In `initDb`, exec `SCHEMA_V8` and add `checked_at INTEGER NOT NULL DEFAULT 0` to `files` via a `table_info` guard. Keep the existing `user_version`/`markStoreStale` ladder; the version bump re-parses existing stores.

- [ ] **Step 4: Add shared types to `src/types.ts`**

Add exactly the interfaces listed in the spec's Query APIs / analysis / history / explain sections, with `Page<T> = { total: number; items: T[]; omitted: number }`. Export `ReferenceKind` and `ResolutionConfidence` unions. Do not remove or change existing types.

- [ ] **Step 5: Create `tests/helpers/ref-db.ts`**

```ts
import type Database from 'better-sqlite3';
import { initDb } from '../../src/graph/db.js';

export function makeRefDb(): Database.Database { return initDb(':memory:'); }
export function addFile(db, path: string): number { /* INSERT file; return lastInsertRowid */ }
export function addSymbol(db, fileId: number, name: string, opts?: { kind?: string; startLine?: number; endLine?: number; exported?: boolean }): number { /* ... */ }
export function addImport(db, fileId: number, targetFileId: number | null, opts?: { resolved?: boolean; external?: boolean }): void { /* ... */ }
export function addRef(db, fileId: number, targetSymbolId: number | null, opts: { name: string; kind?: string; fromSymbolId?: number | null; confidence?: string; line?: number; receiver?: string | null }): void { /* ... */ }
export function addEdge(db, fromSymbolId: number, toSymbolId: number, kind: 'imports' | 'calls' | 'extends' | 'implements'): void { /* INSERT OR IGNORE */ }
export function addCommitFile(db, sha: string, fileId: number, date: string): void { /* INSERT commit + commit_files */ }
```

- [ ] **Step 6: Run the schema test and the full suite**

Run: `pnpm exec vitest run tests/ref-schema.test.ts && pnpm exec tsc --noEmit`
Expected: PASS and clean typecheck.

- [ ] **Step 7: Commit**

```bash
git add src/graph/db.ts src/types.ts tests/helpers/ref-db.ts tests/ref-schema.test.ts
git commit -m "feat(db): schema v8 for symbol references and fingerprints"
```

---

## Wave 1 — Reference Graph (WS-1)

### Task 1.1: Symbol name spans and language reference config

**Files:**
- Modify: `src/parser/languages.ts`
- Modify: `src/graph/parse.ts`
- Test: `tests/reference-parse.test.ts`

**Interfaces:**
- Consumes: `LANGUAGE_CONFIGS`, `ParsedSymbol`.
- Produces: `LanguageConfig.callNodes?`, `referenceNodes?`, `importNodes?`; `ParsedSymbol.nameLine`, `nameStartCol`, `nameEndCol`.

- [ ] **Step 1: Write the failing test**

```ts
import { parseFile } from '../src/graph/parse.js';

it('records the declaration-name span', async () => {
  const { symbols } = await parseFile('a.ts', 'export function helper(a: number) { return a; }', '.ts');
  const s = symbols.find((x) => x.name === 'helper')!;
  expect(s.nameLine).toBe(1);
  expect(s.nameStartCol).toBe(16);
  expect(s.nameEndCol).toBe(22);
});
```

- [ ] **Step 2: Run it; confirm failure**

Run: `pnpm exec vitest run tests/reference-parse.test.ts -t "declaration-name span"`
Expected: FAIL — `nameLine` is `undefined`.

- [ ] **Step 3: Implement**

Add the three fields to `ParsedSymbol`. In `nodeToSymbol`, keep the `SyntaxNode` that supplied the name and set positions from `startPosition.row/column` and `endPosition.column`. Do the same in both inline `out.push` sites in `collectSymbols` (exported lexical declarations and plain lexical declarations) using the `nameNode`. Add `method_definition` to the TypeScript and JavaScript `nodeMap` (it covers constructors) and `method_declaration` to Go's `nodeMap`. Add optional `callNodes`, `referenceNodes`, `importNodes` to `LanguageConfig`; seed `referenceNodes` for the major grammars (`identifier`, plus `type_identifier`/`field_identifier`/`property_identifier`/`simple_identifier` where the grammar uses them). Extend the symbol test to assert a TS class method and a Go method are captured; update any pinned symbol-count tests in the same commit.

- [ ] **Step 4: Pass and commit**

Run: `pnpm exec vitest run tests/reference-parse.test.ts tests/multi-lang-parse.test.ts`
Commit: `feat(parse): record declaration-name spans and reference node config`

---

### Task 1.2: Reference occurrence extraction

**Files:**
- Modify: `src/graph/parse.ts`
- Modify: `src/parser/languages.ts`
- Test: `tests/reference-parse.test.ts`

**Interfaces:**
- Produces: `ParsedReference { name; kind: ReferenceKind; startLine; startCol; endLine; endCol; receiver?: string; receiverType?: string }`; `ParseResult.references`; `parseFile(filePath, content, extHint?, opts?: { maxReferences?: number; nameFilter?: ReadonlySet<string>; strict?: boolean })`.

- [ ] **Step 1: Write failing tests**

```ts
const src = `export function helper() {}\nexport function caller() { helper(); }\nconst x = helper;\n`;
const { references } = await parseFile('a.ts', src, '.ts');
expect(references).toContainEqual(expect.objectContaining({ name: 'helper', kind: 'call', startLine: 2 }));
expect(references).toContainEqual(expect.objectContaining({ name: 'helper', kind: 'reference', startLine: 3 }));
expect(references.filter((r) => r.name === 'helper' && r.startLine === 1)).toHaveLength(0); // declaration
```

Also test:
- `obj.helper()` yields `receiver: 'obj'`.
- `import { helper } from './x.js';` yields no reference for `helper`.
- `function f(s: Service) { s.run(); }` gives the `run` reference `receiver: 's'`, `receiverType: 'Service'`.
- Python `helper()` and Java `new Service()` (`kind: 'new'` or `'call'`).
- `parseFile(..., { maxReferences: 2 })` returns exactly 2 and sets `referencesTruncated: true`.
- `parseFile(..., { strict: true })` throws for a missing grammar.

- [ ] **Step 2: Run and confirm failure**

Run: `pnpm exec vitest run tests/reference-parse.test.ts`
Expected: FAIL — `references` is `undefined`.

- [ ] **Step 3: Implement extraction**

Add `references` (and `referencesTruncated`) to `ParseResult`. After `collectImports`, call `collectReferences(root, references, langKey, symbols, opts)`:

- Walk the tree once, visiting nodes whose type is in `config.referenceNodes ?? ['identifier']`.
- Skip a node when it is inside an import/re-export subtree (`config.importNodes` + the existing import node types) or inside a declaration-name span.
- Name filtering: **always keep** occurrences classified `call`/`new`/`jsx`/`extends`/`implements`; apply `nameFilter` only to other `reference`/`type` occurrences. This is what keeps unchanged callers correct after an incremental build.
- Classify: climb ancestors; if within the callee subtree of a node type in `config.callNodes ?? COMMON_CALL_NODES`, kind is `call` (or `new` for construction nodes, `jsx` for JSX element names); if within an inheritance/type clause, `type`/`extends`/`implements`; else `reference`.
- Extract `receiver` as the text before the final `.`/`?.` when the callee is a member/field expression; extract `receiverType` by looking up the receiver name in the enclosing declaration's parameter/local type annotations (normalize to the type's last identifier). Both persist to `symbol_refs.receiver`/`receiver_type`.
- Also add a test that a call to a TS class method and a Go method resolve after Task 1.4.
- Deduplicate by `(line, col, name)`. Stop at `maxReferences` (default 20,000) and set `referencesTruncated`.

- [ ] **Step 4: Pass and commit**

Run: `pnpm exec vitest run tests/reference-parse.test.ts tests/multi-lang-parse.test.ts`
Commit: `feat(parse): extract symbol references and call sites`

---

### Task 1.3: Persist references and fingerprints

**Files:**
- Create: `src/graph/reference-graph.ts`
- Modify: `src/graph/build.ts`
- Test: `tests/graph-refs.test.ts`

**Interfaces:**
- Produces: `deleteRefsForFile(db, fileId)`, `insertReferences(db, fileId, fromSymbolId, refs)`, `writeFingerprints(db, fileId, content, symbols)`, `simhash(tokens: string[]): string`.

- [ ] **Step 1: Write failing test**

Build a temp repo with `a.ts` (`helper` + `caller` calling `helper`), then assert:
- `symbol_refs` has a row named `helper`, kind `call`, `from_symbol_id` = `caller.id`.
- `symbol_refs` has no row for the declaration name.
- `symbol_fingerprints` has one row per parsed symbol with a non-empty body.
- `simhash` of `['a','+','b']` is stable across calls, and two functions differing only in identifier names have the same or near-same hash.

- [ ] **Step 2: Run and confirm failure**

Run: `pnpm exec vitest run tests/graph-refs.test.ts`
Expected: FAIL — tables are empty.

- [ ] **Step 3: Implement persistence**

In `reference-graph.ts`, write prepared statements: `DELETE FROM symbol_refs WHERE file_id = ?`, `INSERT INTO symbol_refs (... receiver, receiver_type ...)`, `DELETE/INSERT symbol_fingerprints`. `simhash` tokenizes a body with `/[A-Za-z_][A-Za-z0-9_]*|\d+|[^\sA-Za-z0-9_]+/g`, maps identifiers to `I`, literals to `L`, keeps punctuation, and returns a 16-hex-char hash. In `buildGraph`, before re-parsing a file call `deleteRefsForFile`; after inserting symbols call `insertReferences` for each ref with the enclosing symbol's id (resolve the enclosing symbol by the ref's line range) and `writeFingerprints` with the symbol's source slice. Pass `nameFilter` = the global set of symbol names loaded with one `SELECT name FROM symbols` before the parse loop, unioned with names in the current batch; `collectReferences` ignores that filter for call/inheritance kinds.

- [ ] **Step 4: Pass, typecheck, commit**

Run: `pnpm exec vitest run tests/graph-refs.test.ts && pnpm exec tsc --noEmit`
Commit: `feat(graph): persist symbol occurrences and fingerprints`

---

### Task 1.4: Deterministic reference resolution and call edges

**Files:**
- Modify: `src/graph/reference-graph.ts`
- Modify: `src/graph/build.ts`
- Test: `tests/reference-resolution.test.ts`

**Interfaces:**
- Produces: `resolveReferences(db): { exact: number; heuristic: number; unresolved: number }`, `buildReferenceEdges(db): number`.

- [ ] **Step 1: Write failing tests**

Using a temp repo:
- `a.ts` exports `helper`; `b.ts` imports and calls it → ref target = `a.helper`, confidence `exact`, and an `edges` row `b.caller -> a.helper` kind `calls`.
- Same-file call → `exact`.
- Two files export `helper`; `b.ts` imports one → target is the imported one, `exact`.
- Two files export `helper`; `b.ts` imports neither → `unresolved`, and no call edge.
- Unique global name, no import → `heuristic`.
- `function f(s: Service) { s.run(); }` with `Service.run` imported → target `Service.run`, `heuristic`.
- Re-running `resolveReferences` is idempotent; `edges` count does not grow.
- Adding a new definition then re-resolving flips a previously `unresolved` ref to `heuristic`/`exact`.

- [ ] **Step 2: Run and confirm failure**

Run: `pnpm exec vitest run tests/reference-resolution.test.ts`
Expected: FAIL — no targets or edges.

- [ ] **Step 3: Implement resolution**

Build maps in one pass: `name -> SymbolRow[]`, `fileId -> SymbolRow[]`, `fileId -> Set<targetFileId>` from `imports WHERE resolved=1 AND resolved_file_id IS NOT NULL`. For each ref (ordered by id):
1. Same-file candidate → `exact`.
2. Imported-file candidate(s): one → `exact`; several → choose the exported/kind-matching candidate, `heuristic`.
3. `receiverType` present and exactly one matching method in the imported/same-file scope → `heuristic`.
4. Exactly one symbol repo-wide with the name and it is exported (or same language) → `heuristic`.
5. Otherwise `NULL` + `unresolved`.

Update rows with `UPDATE symbol_refs SET target_symbol_id=?, confidence=? WHERE id=?`. Then `INSERT OR IGNORE INTO edges (from_symbol_id,to_symbol_id,kind)` for refs with a `from_symbol_id` and a target, mapping `call` → `calls`, `extends`/`implements` → same kind; skip `reference`/`type` usages (they are not call edges). Call `resolveReferences` and `buildReferenceEdges` from `buildGraph` after parsing, replacing the body of `buildFileLevelEdges` with a version that also preserves the import-edge pass.

- [ ] **Step 4: Pass and commit**

Run: `pnpm exec vitest run tests/reference-resolution.test.ts tests/graph.test.ts`
Commit: `feat(graph): resolve references and build call edges`

---

### Task 1.5: Re-resolution, incremental integrity, and deleted-file pruning

**Files:**
- Modify: `src/graph/build.ts`
- Test: `tests/graph-prune.test.ts`

**Interfaces:**
- Consumes: Tasks 1.3–1.4.
- Produces: build-time prune of missing files; `files.checked_at` updated for every walked file.

- [ ] **Step 1: Write failing tests**

- Build a repo with `a.ts` and `b.ts`; delete `b.ts`; rebuild → no `files`, `symbols`, `imports`, `symbol_refs`, or `symbol_fingerprints` rows for `b.ts`.
- An unchanged file's `checked_at` advances after a build, while `parsed_at` does not.
- A reference in an unchanged file resolves to a symbol added by a changed file on the same build.

- [ ] **Step 2: Run and confirm failure**

Run: `pnpm exec vitest run tests/graph-prune.test.ts`
Expected: FAIL — deleted rows remain; `checked_at` is 0.

- [ ] **Step 3: Implement**

Collect every walked `relPath` into a `Set`. Before/after parsing, run `DELETE FROM files WHERE path NOT IN (...)` (chunk the IN list if needed) — CASCADE removes dependents. For every walked file, update `checked_at = Date.now()` even when the hash cache skips parsing.

Implement the incremental-reference contract: when the set of symbol names before the parse differs from after it (added, removed, or renamed), write `references_reparse_required` to `metadata` and run a reference-only sweep over every walked file (read + `parseFile` + `deleteRefsForFile` + `insertReferences`, no symbol/import writes), then clear the flag in the same build. Call-occurrence rows are already name-independent, so this sweep fills non-call usage gaps only. Keep the existing re-resolution pass so unchanged refs pick up new symbols.

- [ ] **Step 4: Pass, full suite, commit**

Run: `pnpm exec vitest run tests/graph-prune.test.ts tests/graph.test.ts tests/reference-resolution.test.ts`
Commit: `fix(graph): prune deleted files and refresh checked_at`

---

## Wave 1 — Git History (WS-4)

### Task 4.1: Git history primitives

**Files:**
- Modify: `src/git/walker.ts`
- Create: `src/git/history.ts`
- Test: `tests/git-history.test.ts`

**Interfaces:**
- Produces: `fetchSymbolLog(repoRoot, path, startLine, endLine, limit): RawSymbolCommit[]` in `walker.ts`; `RawSymbolCommit { sha; message; author; date; change }`.

- [ ] **Step 1: Write failing test**

Using `tests/helpers/git-fixture.ts`, add a function in the first commit and modify it in a later commit. Assert `fetchSymbolLog` returns both commits, newest first, with the later one labeled `modified` and the oldest `introduced`.

- [ ] **Step 2: Run and confirm failure**

Run: `pnpm exec vitest run tests/git-history.test.ts -t "fetchSymbolLog"`
Expected: FAIL — function not exported.

- [ ] **Step 3: Implement**

Use `execFileSync('git', ['-c','core.quotePath=false','log','--format=%H%x1f%an%x1f%aI%x1f%s%x1e','-L',`${startLine + 1},${endLine + 1}:${path}`], { cwd, encoding:'utf8', maxBuffer: 64*1024*1024 })` against `HEAD` — **no `--follow`** (`git log --follow` rejects `-L`; `-L` already follows content across renames). Parse records with the existing separators. Label `revert` subjects `reverted`, the last record `introduced`, others `modified`; renames surface as `modified`. On any git error return `[]` (non-git/shallow edge). Cap at `limit` (default 50).

- [ ] **Step 4: Pass and commit**

Run: `pnpm exec vitest run tests/git-history.test.ts`
Commit: `feat(git): read per-symbol git history`

---

### Task 4.2: `symbolHistory` and `fileHistory` with entity/requirement links

**Files:**
- Modify: `src/git/history.ts`
- Test: `tests/git-history.test.ts`

**Interfaces:**
- Produces: `symbolHistory(db, repoRoot, target, opts?: { limit?: number }): SymbolHistory | null`; `fileHistory(db, repoRoot, path, opts?): Page<SymbolCommit>`.

- [ ] **Step 1: Write failing tests**

- Build and git-index the fixture, then `symbolHistory(db, root, 'add')` returns ≥ 2 commits, `confidence: 'exact'`, and `firstSeen`/`lastChanged` set.
- A commit with subject `fix: ...` touching the symbol contributes a `bug_fix` entity to `related.bugs`.
- A `@req REQ-1` annotation on the symbol yields `related.requirements: ['REQ-1']`.
- In a non-git directory with a built DB, `symbolHistory` returns file-level commits with `confidence: 'file-level'` (or an empty list), never throws.
- `limit` caps the commits page.

- [ ] **Step 2: Run and confirm failure**

Run: `pnpm exec vitest run tests/git-history.test.ts`
Expected: FAIL — `symbolHistory` missing.

- [ ] **Step 3: Implement**

Resolve `target` via `resolveSymbolTarget` (Task 2.2 contract; import it rather than duplicating the grammar). Before exact history, compare the stored file hash with `git show HEAD:<path>`; if they differ (dirty tree, index behind HEAD, moved symbol), use file-level history and label `confidence: 'file-level'`. Otherwise call `fetchSymbolLog` with the current `startLine`/`endLine`; if it returns `[]`, fall back to `commits`/`commit_files` for the file (`confidence: 'file-level'`). Join `entities` on `commit_sha`, classify by `entities.type`, and join `requirement_code_links` for requirements. Sort commits newest first; compute authors and first/last dates. Read-only; no writes. Never claim `exact` when the span and HEAD disagree.

- [ ] **Step 4: Pass and commit**

Run: `pnpm exec vitest run tests/git-history.test.ts tests/git-indexer.test.ts`
Commit: `feat(history): symbol and file history with entity links`

---

## Wave 1 — Installer/Hooks, GitHub #25 (WS-9)

### Task 9.1: Valid Claude Code hook shape and additive merge

**Files:**
- Modify: `src/mcp/install.ts`
- Test: `tests/install-security.test.ts` or new `tests/hook-install.test.ts`

**Interfaces:**
- Produces: `installClaudeSettings` returning `restartRequired: boolean` in addition to existing fields.

- [ ] **Step 1: Write failing tests**

- Fresh temp dir: `settings.hooks.SessionStart` is an array whose `[0].hooks[0]` is `{ type: 'command', command: /^npx -y deepindex@/ }`.
- A pre-existing `SessionStart` handler is preserved and the deepindex handler is appended, not replacing it.
- Running install twice does not duplicate the deepindex handler.
- `restartRequired` is true when a hook was added/changed.

- [ ] **Step 2: Run and confirm failure**

Run: `pnpm exec vitest run tests/hook-install.test.ts`
Expected: FAIL — the current value is a string.

- [ ] **Step 3: Implement**

Replace the four string assignments with a `hookGroup(command)` helper returning `[{ hooks: [{ type: 'command', command }] }]`. For each event, append the group only if an identical `command` is not already present. Preserve all other events and handlers. Set `SessionEnd`'s group entry `{ type: 'command', command, async: true }`. Return `restartRequired`.

- [ ] **Step 4: Pass and commit**

Run: `pnpm exec vitest run tests/hook-install.test.ts tests/install.test.ts`
Commit: `fix(install): emit valid Claude Code hook groups and merge additively`

---

### Task 9.2: Hook stdin payload and SessionEnd behavior

**Files:**
- Create: `src/hooks/payload.ts`
- Modify: `src/hooks/session-end.ts`
- Modify: `src/cli.ts` (hook command block only)
- Test: `tests/hooks.test.ts`

**Interfaces:**
- Produces: `parseHookPayload(raw: string): { sessionId?: string; event?: string; summary?: string }`.

- [ ] **Step 1: Write failing tests**

- `parseHookPayload('{"session_id":"abc","hook_event_name":"SessionEnd"}')` → `{ sessionId: 'abc', event: 'SessionEnd' }`.
- Running the hook command with that stdin writes `.deepindex/session-abc.md` and never `session-unknown.md`.
- Invalid/empty stdin is a no-op (exit 0, no file).

- [ ] **Step 2: Run and confirm failure**

Run: `pnpm exec vitest run tests/hooks.test.ts`
Expected: FAIL — no such parser; unknown session file still written.

- [ ] **Step 3: Implement**

Read stdin in the CLI hook path (only when the event is `session-end`), parse JSON defensively, and pass `sessionId`/`summary` into `sessionEnd`. When no session id is present, exit 0 without writing.

- [ ] **Step 4: Pass and commit**

Run: `pnpm exec vitest run tests/hooks.test.ts tests/cli.test.ts`
Commit: `fix(hooks): read hook stdin so SessionEnd records the real session`

---

### Task 9.3: Installer restart message and command fallback

**Files:**
- Modify: `src/install.ts` or `src/cli.ts` (install verb output)
- Test: `tests/install-onboarding.test.ts`

**Interfaces:**
- Consumes: `restartRequired` from Task 9.1.
- Produces: user-visible line `Restart Claude Code for hooks to take effect.`

- [ ] **Step 1: Write failing test** asserting the install result/report includes `restartRequired: true` and the CLI output contains the restart sentence when hooks changed.
- [ ] **Step 2: Run and confirm failure** (`pnpm exec vitest run tests/install-onboarding.test.ts`).
- [ ] **Step 3: Implement** the message on the install path; keep `npx -y deepindex@<version>` as the portable hook command.
- [ ] **Step 4: Pass and commit** (`fix(install): tell users to restart Claude Code after hook changes`).

---

## Wave 1 — Backlog, GitHub #23 applicable items (WS-10)

### Task 10.1: Monotonic freshness via `checked_at`

**Files:**
- Modify: `src/health.ts`
- Test: `tests/health-report.test.ts`

**Interfaces:**
- Consumes: `files.checked_at` (Task 0.1; written by Task 1.5).
- Produces: freshness = share of files with `checked_at > now - 24h`; empty store = `1.0`.

- [ ] **Step 1: Write failing tests**

Insert 10 files with `checked_at = now` → `freshness === 1`. Set one file's `checked_at` old → `freshness === 0.9`. Empty store → `freshness === 1`. A run that checks nothing no longer yields the `0.5` neutral fallback.

- [ ] **Step 2: Run and confirm failure**

Run: `pnpm exec vitest run tests/health-report.test.ts -t freshness`
Expected: FAIL — current code uses `parsed_at` and returns `0.5`.

- [ ] **Step 3: Implement** the query and remove the `parsedRecently === 0 ? 0.5` branch; keep `totalFiles === 0 → 1.0`.
- [ ] **Step 4: Pass and commit** (`fix(health): make freshness monotonic with checked_at`).

### Task 10.2: Bound the derived relationship set

**Files:**
- Modify: `src/git/extract.ts`
- Modify: `src/git/indexer.ts`
- Test: `tests/git-extract.test.ts` / `tests/git-indexer.test.ts`

**Interfaces:**
- Produces: `deriveRelationships(entities, commitFilesByEntity, opts?: { maxPerFile?: number })`; default `200`, applied to the most recent entities per file.

- [ ] **Step 1: Write failing test** — 3 entities share one file, `maxPerFile: 2` → relationships are only among the last 2 (2 ordered rows, `from`/`to`), not all 6. Existing no-option behavior stays unchanged for small inputs.
- [ ] **Step 2: Run and confirm failure** (`pnpm exec vitest run tests/git-extract.test.ts`).
- [ ] **Step 3: Implement** by slicing each file bucket to its last `maxPerFile` ids (entities arrive oldest-first) before pair generation; thread an option from the indexer with the default.
- [ ] **Step 4: Pass and commit** (`fix(git): cap derived relationships per file`).

### Task 10.3: Pin workflow actions to commit SHAs

**Files:**
- Modify: `.github/workflows/ci.yml`
- Modify: `.github/workflows/release.yml`
- Test: `tests/release-workflow.test.ts`

- [ ] **Step 1: Write failing test** scanning both YAML files: every `uses: <owner>/<repo>@...` value matches `@[0-9a-f]{40}` (no `@vN`).
- [ ] **Step 2: Run and confirm failure** (`pnpm exec vitest run tests/release-workflow.test.ts`).
- [ ] **Step 3: Resolve and replace** using `git ls-remote https://github.com/actions/checkout refs/tags/v4` (and the same for `pnpm/action-setup`, `actions/setup-node`), dereferencing annotated tags to the commit SHA; keep a trailing comment with the human version.
- [ ] **Step 4: Pass and commit** (`chore(ci): pin workflow actions to commit SHAs`).

### Task 10.4: Grammar parse fixtures for the eight untested grammars

**Files:**
- Create: `fixtures/grammar-samples/{sample.html,sample.css,sample.vue,sample.svelte,sample.hs,sample.clj,sample.erl,sample.zig}`
- Modify: `tests/grammars.test.ts`

- [ ] **Step 1: Write failing test** iterating the eight extensions, calling `parseFile(path, content, ext, { strict: true })`, expecting no throw.
- [ ] **Step 2: Run and confirm failure** (`pnpm exec vitest run tests/grammars.test.ts`).
- [ ] **Step 3: Implement** `strict` in `parseFile`: rethrow `GrammarUnavailableError` and parse errors when set. Add minimal valid samples.
- [ ] **Step 4: Pass and commit** (`test(grammars): parse fixtures for every declared grammar`).

### Task 10.5: Remove timing sleeps from tests

**Files:**
- Create: `tests/helpers/wait.ts`
- Modify: `tests/cache.test.ts`
- Modify: `tests/cli.test.ts`

- [ ] **Step 1: Write failing test/helper** — `waitFor(() => predicate, { timeoutMs: 5000, intervalMs: 25 })` rejects with a clear message on timeout.
- [ ] **Step 2: Replace `setTimeout(2)` in cache tests** with an injectable clock (`cacheSet` accepts an optional `now` parameter or tests use `vi.setSystemTime`), and replace the fixed 1500 ms waits in CLI tests with `waitFor` on the actual readiness condition (health endpoint responds / watcher emits ready).
- [ ] **Step 3: Run repeatedly** `pnpm exec vitest run tests/cache.test.ts tests/cli.test.ts` (3×) and confirm stable.
- [ ] **Step 4: Commit** (`test: replace timing sleeps with deterministic waits`).

### Task 10.6: Documentation corrections for #23.10/#23.11

**Files:**
- Modify: `docs/USAGE.md`
- Modify: `src/mcp/server.ts` instructions and tool descriptions
- Test: `tests/mcp.test.ts` (description assertion) or docs-only with no test

- [ ] **Step 1: Update wording** — MCP tools are read-only but may run a git sync first (index metadata only); document the optional-dependency audit advisories and the `--omit=optional` escape hatch. Keep behavior unchanged.
- [ ] **Step 2: Assert** the MCP server instructions mention the sync-on-read behavior.
- [ ] **Step 3: Commit** (`docs: correct MCP read-only and npm audit guidance`).

---

## Wave 2 — Query Core (WS-2)

### Task 2.1: `findSymbols`

**Files:**
- Create: `src/graph/query.ts`
- Test: `tests/graph-query.test.ts`

**Interfaces:**
- Produces: `findSymbols(db, query, opts?: { limit?: number; offset?: number; kind?: string; exportedOnly?: boolean; pathPrefix?: string }): SymbolDef[]`.

- [ ] **Step 1: Write failing tests** using `makeRefDb`: exact name ranks before substring; exported ranks before non-exported on ties; limit/offset apply; `%`/`_` in the query are escaped; results ordered by `(exact desc, exported desc, length(name), path, id)`.
- [ ] **Step 2: Run and confirm failure** (`pnpm exec vitest run tests/graph-query.test.ts`).
- [ ] **Step 3: Implement** with one SQL query (`LOWER(name) = ?` union `LOWER(name) LIKE ? ESCAPE '\'`), join `files`, and sort in SQL; default limit 20.
- [ ] **Step 4: Pass and commit** (`feat(query): ranked symbol lookup`).

### Task 2.2: `symbolContext`, callers, callees

**Files:**
- Modify: `src/graph/query.ts`
- Test: `tests/graph-query.test.ts`

**Interfaces:**
- Produces: `resolveSymbolTarget(db, input): TargetResolution`; `symbolContext(db, target, opts?): SymbolContext | { error: 'ambiguous'; candidates: SymbolDef[] } | null`; `callers(db, target, opts?): Page<CallHit>`; `callees(db, target, opts?): Page<CallHit>`.

- [ ] **Step 1: Write failing tests**
  - `resolveSymbolTarget` accepts `123`, `#123`, `path/to/a.ts:helper`, `path/to/a.ts#helper`, bare `helper`, and `Class.method`; a bare name with two definitions returns `{ kind: 'ambiguous', candidates }`; unknown returns `{ kind: 'not-found' }`.
  - Synthetic DB: `a.caller -> b.helper` call, `a.caller -> b.helper` reference read, `b.helper -> c.util` call. For `helper`: callers total 1, usages total 2, callees total 1.
  - Default excludes `unresolved`; `includeUnresolved: true` includes them.
  - Paging: `limit: 1, offset: 1` returns the second item with the full `total` and correct `omitted`.
  - Ordering: path, line, id.
  - Unknown target → `null`.
- [ ] **Step 2: Run and confirm failure** (`pnpm exec vitest run tests/graph-query.test.ts`).
- [ ] **Step 3: Implement** `resolveSymbolTarget` with the grammar in the spec (id, path-qualified, exact name, `Class.method`; ambiguity returns candidates, never a silent pick), a shared page query for refs joined to `files` and enclosing `symbols`, and caller/callee wrappers over `edges`/`symbol_refs`.
- [ ] **Step 4: Pass and commit** (`feat(query): symbol context with usages, callers, callees`).

### Task 2.3: `callPath`

**Files:**
- Modify: `src/graph/query.ts`
- Test: `tests/graph-query.test.ts`

**Interfaces:**
- Produces: `callPath(db, from, to, opts?: { maxDepth?: number; maxPaths?: number }): { nodes: SymbolDef[] }[]`.

- [ ] **Step 1: Write failing tests** — direct edge returns one path of 2 nodes; a 3-hop path is found; no path returns `[]`; a cycle does not loop; `maxDepth: 2` excludes the 3-hop path; `maxPaths: 1` returns one.
- [ ] **Step 2: Run and confirm failure.**
- [ ] **Step 3: Implement** BFS/DFS over `edges` where `kind IN ('calls','extends','implements')`, tracking visited-per-path; deterministic neighbor order by symbol id.
- [ ] **Step 4: Pass and commit** (`feat(query): call-path tracing`).

### Task 2.4: Additive retrieval counts

**Files:**
- Modify: `src/retrieve.ts`
- Modify: `src/types.ts`
- Test: `tests/retrieve.test.ts`

**Interfaces:**
- Produces: optional `RetrieveHit.usageCount`, `RetrieveHit.callerCount`, and `RetrieveSymbol.id`.

- [ ] **Step 1: Write failing test** — `getDependents` with no options still returns import-only dependents after call edges exist (add a `kinds?: EdgeKind[]` option defaulting to `['imports']`); with `kinds: ['calls']` it returns callers. `retrieve` output is unchanged except for the new additive counts; existing assertions on path/score/summary still pass.
- [ ] **Step 2: Run and confirm failure.**
- [ ] **Step 3: Implement** `kinds` in `getDependencies`/`getDependents` (default import-only), and the two counts per hit from `symbol_refs`/`edges`; keep JSON backward compatible (fields additive).
- [ ] **Step 4: Pass and commit** (`feat(retrieve): expose usage and caller counts`).

---

## Wave 3 — Analysis (WS-3)

### Task 3.1: `impact` and `testsFor`

**Files:**
- Create: `src/graph/analysis.ts`
- Test: `tests/graph-analysis.test.ts`

**Interfaces:**
- Produces: `impact(db, target, opts?: { depth?: number; includeTests?: boolean }): ImpactReport | null`; `testsFor(db, target, opts?): Page<TestHit>`.

- [ ] **Step 1: Write failing tests**
  - Exported `src/lib/helper` called from `src/app/use.ts` → `crossModule: true`, `breakingChange: 'likely'`, `affectedFiles` contains both, `confidence` reflects the weakest link.
  - Unexported same-file caller → `breakingChange: 'unlikely'`.
  - A test file (`tests/app.test.ts` or `*.spec.ts`) that calls the symbol is listed in `affectedTests` with reason `reachable`; a test path without reachability is listed with reason `convention` only when it imports the file.
  - Import reachability is read from `imports.resolved_file_id`, so a test file with no exported symbol still contributes an `importer` affected file.
  - Classification follows the spec: cross-top-level-module exported caller → `likely`; same-module exported → `possible`; unexported same-file → `unlikely`; risk level uses fan-in thresholds 20/5.
  - Depth cap applies and `byDepth` is ordered.
- [ ] **Step 2: Run and confirm failure** (`pnpm exec vitest run tests/graph-analysis.test.ts`).
- [ ] **Step 3: Implement** transitive BFS over call/extends/implements edges; affected files from callers and importers; test detection by conventions plus reachability from test paths.
- [ ] **Step 4: Pass and commit** (`feat(analysis): impact and affected tests`).

### Task 3.2: `deadCode` and `findCycles`

**Files:**
- Modify: `src/graph/analysis.ts`
- Test: `tests/graph-analysis.test.ts`

**Interfaces:**
- Produces: `deadCode(db, opts?): Page<DeadSymbol>`; `findCycles(db, opts?): CycleReport[]`.

- [ ] **Step 1: Write failing tests**
  - An exported symbol with no incoming resolved refs/imports is dead; a used one is not.
  - Entry-point files (`main.*`, `index.*`, `cli.*`, `app.*`, `server.*`, route/handler names) are excluded.
  - A two-file import cycle is reported once, canonicalized by sorted path; a DAG reports none.
- [ ] **Step 2: Run and confirm failure.**
- [ ] **Step 3: Implement** dead-code with the documented exclusions (`reason` explains each); cycles with Tarjan SCC over file-level resolved imports.
- [ ] **Step 4: Pass and commit** (`feat(analysis): dead exports and import cycles`).

### Task 3.3: `hotspots`, `architecture`, `coChange`

**Files:**
- Modify: `src/graph/analysis.ts`
- Test: `tests/graph-analysis.test.ts`

**Interfaces:**
- Produces: `hotspots(db, opts?): Page<Hotspot>`; `architecture(db, opts?): ArchitectureReport`; `coChange(db, path, opts?): Page<CoChangeHit>`.

- [ ] **Step 1: Write failing tests**
  - Hotspot score = `fanIn * complexity * (1 + churn)`, ordered desc then path/id; churn from `commit_files`.
  - Architecture includes file import edges, module rollups (first two path segments), and entry points.
  - Co-change returns files that co-occur in commits, sorted by count desc then path; threshold default 3; `support` = count / commits touching the input file.
- [ ] **Step 2: Run and confirm failure.**
- [ ] **Step 3: Implement** the three SQL-based reports with deterministic ordering and limits.
- [ ] **Step 4: Pass and commit** (`feat(analysis): hotspots, architecture, co-change`).

### Task 3.4: `similarSymbols`

**Files:**
- Modify: `src/graph/analysis.ts`
- Test: `tests/graph-analysis.test.ts`

**Interfaces:**
- Produces: `similarSymbols(db, target, opts?: { threshold?: number; limit?: number }): Page<SimilarSymbol>`.

- [ ] **Step 1: Write failing tests** with synthetic `symbol_fingerprints` hashes: identical → 1.0; one-bit different → 63/64; below threshold excluded; deterministic order.
- [ ] **Step 2: Run and confirm failure.**
- [ ] **Step 3: Implement** Hamming distance over the 64-bit hex hash, similarity = `1 - distance/64`, default threshold `0.7`, exclude the target.
- [ ] **Step 4: Pass and commit** (`feat(analysis): similar-symbol detection`).

---

## Wave 3 — Composite Explain (WS-5)

### Task 5.1: `explain`

**Files:**
- Create: `src/explain.ts`
- Test: `tests/explain.test.ts`

**Interfaces:**
- Produces: `explain(db, repoRoot, target, opts?: { budgetTokens?: number; history?: boolean; depth?: number; includeSnippets?: boolean }): ExplainResult | null`.

- [ ] **Step 1: Write failing tests**
  - Synthetic DB + git fixture: sections contain `definitions`, `usages`, `callers`, `callees`, `impact`, `history`, `dataflow`, `requirements`, `risk`, `confidence`.
  - `budgetTokens: 80` sets `truncated: true` and keeps the response under the approximate budget; section totals remain truthful.
  - History is included by default (10 commits) and `history: false` omits it without touching git.
  - Deterministic: two calls return identical JSON.
  - Unknown target → `null`; ambiguous target returns `{ error: 'ambiguous', candidates }` rather than guessing.
- [ ] **Step 2: Run and confirm failure** (`pnpm exec vitest run tests/explain.test.ts`).
- [ ] **Step 3: Implement** composition in fixed section order; default `history: true` with `limit: 10`; allocate the budget proportionally across sections (definitions, callers/usages, impact, history, dataflow) and truncate at item boundaries; approximate tokens as `Math.ceil(chars / 4)`; include snippets only when requested, capped to 3 lines per hit.
- [ ] **Step 4: Pass and commit** (`feat(explain): composite symbol explanation`).

---

## Wave 3 — CLI (WS-7)

### Task 7.1: Extract command logic into testable modules

**Files:**
- Create: `src/commands/result.ts`
- Create: `src/commands/retrieve.ts`
- Create: `src/commands/search.ts`
- Modify: `src/cli.ts`
- Test: `tests/commands.test.ts`

**Interfaces:**
- Produces: `CommandResult { output: string; exitCode: number }`; `runRetrieve(db, opts): CommandResult`; `runSearch(db, opts): Promise<CommandResult>`.

- [ ] **Step 1: Write failing tests** calling `runRetrieve`/`runSearch` in process, asserting JSON output shape and exit codes for missing index/invalid args.
- [ ] **Step 2: Run and confirm failure.**
- [ ] **Step 3: Move** the bodies of the `retrieve` and `search` actions into these modules; CLI actions call them, print `output`, and exit with `exitCode`. Keep behavior identical (including `syncBeforeQuery`).
- [ ] **Step 4: Pass and commit** (`refactor(cli): extract retrieve and search commands`).

### Task 7.2: New query verbs

**Files:**
- Create: `src/commands/find.ts`, `usages.ts`, `callgraph.ts`, `impact.ts`
- Modify: `src/cli.ts`
- Test: `tests/commands.test.ts`

**Interfaces:**
- Produces: `runFind`, `runUsages`, `runCallers`, `runCallees`, `runImpact` with `CommandResult`.

- [ ] **Step 1: Write failing tests** for each verb (JSON + text), paging, and unknown symbol exit code `2`.
- [ ] **Step 2: Run and confirm failure.**
- [ ] **Step 3: Implement** the verbs over WS-2/WS-3; add Commander wiring with `--json`, `--limit`, `--offset`, `--calls-only`, `--depth`.
- [ ] **Step 4: Pass and commit** (`feat(cli): symbol query and impact verbs`).

### Task 7.3: `explain`, `history`, and `analyze` verbs

**Files:**
- Create: `src/commands/explain.ts`, `history.ts`, `analyze.ts`
- Modify: `src/cli.ts`
- Test: `tests/commands.test.ts`

- [ ] **Step 1: Write failing tests** for `runExplain` (budget/history flags), `runHistory` (symbol and `--path`), and `runAnalyze` (each subcommand).
- [ ] **Step 2: Run and confirm failure.**
- [ ] **Step 3: Implement** the verbs and Commander wiring.
- [ ] **Step 4: Pass and commit** (`feat(cli): explain, history, and analysis verbs`).

### Task 7.4: Exit-code assertions for legacy verbs

**Files:**
- Test: `tests/cli.test.ts`

- [ ] **Step 1: Add tests** for `index` (repo not found → 2), `retrieve` (bad `--top-k` → 2), `search` (bad `--limit` → 2; the removed `--mode` → 2 with a migration hint), `install` (unknown harness → 2), `mcp serve` (no index → 2).
- [ ] **Step 2: Run and fix** any mismatches.
- [ ] **Step 3: Commit** (`test(cli): assert documented exit codes`).

---

## Wave 3 — MCP (WS-6)

### Task 6.1: New MCP tools

**Files:**
- Modify: `src/mcp/tools.ts`
- Test: `tests/mcp.test.ts`

**Interfaces:**
- Produces: `findSymbol`, `findUsages`, `callGraph`, `impact`, `explainSymbol`, `symbolHistory` handlers plus zod schemas.

- [ ] **Step 1: Write failing tests** calling each handler directly against a built synthetic DB: bounded defaults, `total`/`omitted`, unknown-symbol error object, and `explain_symbol` budget behavior.
- [ ] **Step 2: Run and confirm failure.**
- [ ] **Step 3: Implement** handlers with `syncSafe(db, process.cwd())` first, JSON-serializable results, and defaults (`limit: 20`, `budget: 4000`).
- [ ] **Step 4: Pass and commit** (`feat(mcp): symbol intelligence tools`).

### Task 6.2: Register tools and update instructions

**Files:**
- Modify: `src/mcp/server.ts`
- Test: `tests/mcp.test.ts`

- [ ] **Step 1: Write failing test** asserting the server instructions mention `find_symbol`/`explain_symbol` and the sync-on-read behavior.
- [ ] **Step 2: Implement** registration after the existing seven tools, with titles/descriptions that state read-only + git-sync-first.
- [ ] **Step 3: Pass and commit** (`feat(mcp): register symbol intelligence tools`).

---

## Wave 3 — Dashboard (WS-8)

### Task 8.1: Dashboard API endpoints

**Files:**
- Modify: `src/dashboard/api.ts`
- Test: `tests/dashboard-api.test.ts`

**Interfaces:**
- Produces: `apiSymbolSearch`, `apiSymbol`, `apiImpact`, `apiArchitecture`, `apiHotspots`; routes `/api/symbols/search`, `/api/symbol`, `/api/impact`, `/api/architecture`, `/api/hotspots`.

- [ ] **Step 1: Write failing tests** for status/body of each endpoint, missing/invalid ids (400/404), and limit clamping.
- [ ] **Step 2: Run and confirm failure.**
- [ ] **Step 3: Implement** read-only handlers and route wiring; keep existing routes untouched.
- [ ] **Step 4: Pass and commit** (`feat(dashboard): symbol and architecture API`).

### Task 8.2: Symbol detail and search UI

**Files:**
- Modify: `dashboard/src/views/Search.tsx`, `dashboard/src/DetailPanel.tsx`, `dashboard/src/useApi.tsx`
- Test: `pnpm --dir dashboard build` (no UI test stack; deferred per #23.6)

- [ ] **Step 1: Add** symbol results to Search and a detail panel showing definitions, usages, callers/callees, impact, and history.
- [ ] **Step 2: Build** and fix type errors.
- [ ] **Step 3: Commit** (`feat(dashboard): symbol detail and usage views`).

### Task 8.3: Architecture view

**Files:**
- Create: `dashboard/src/views/Architecture.tsx`
- Modify: `dashboard/src/App.tsx`, `dashboard/src/styles.css`
- Test: `pnpm --dir dashboard build`

- [ ] **Step 1: Add** the view (entry points, module rollups, cycles, hotspots) using the existing visual system.
- [ ] **Step 2: Build** and fix.
- [ ] **Step 3: Commit** (`feat(dashboard): architecture view`).

---

## Wave 4 — Integration & Release (WS-11)

### Task 11.1: Public exports and cross-surface consistency

**Files:**
- Modify: `src/index.ts`
- Test: `tests/cross-surface.test.ts`

- [ ] **Step 1: Write failing test** — for one fixture symbol, CLI `runFind`/`runExplain`, MCP `findSymbol`/`explainSymbol`, and dashboard `apiSymbolSearch`/`apiSymbol` return the same symbol ids and core counts (budget differences documented).
- [ ] **Step 2: Update pinned baselines** for the three sanctioned behavior changes: freshness (`checked_at`, empty = 1.0), relationship cap, and method symbols. Update the affected golden/health/retrieve/dashboard count tests and note the meaning changes in the release notes.
- [ ] **Step 3: Export** the new modules from `src/index.ts`.
- [ ] **Step 4: Pass and commit** (`feat(api): export code-intelligence surface`).

### Task 11.2: Docs, ADR, version

**Files:**
- Modify: `package.json` (version `0.4.0`)
- Modify: `README.md`, `docs/USAGE.md`, `docs/DESIGN.md`, `AGENTS.md`, `src/AGENTS.md`, `tests/AGENTS.md`
- Create: `docs/adr/0011-reference-and-call-graph.md`
- Test: `tests/release-workflow.test.ts` / docs grep assertions

- [ ] **Step 1: Write the ADR** recording the config-driven extraction + confidence-labeled resolution decision and its limits.
- [ ] **Step 2: Update docs** for schema v8, new verbs/tools/endpoints, budgets, confidence semantics, and the #23 decisions.
- [ ] **Step 3: Bump the version** and ensure release tests pass.
- [ ] **Step 4: Commit** (`docs: v0.4.0 code intelligence release notes`).

### Task 11.3: Final verification and pre-publish testing matrix

Nothing is published to npm until every step below passes. Record commands and exact output in the release report.

- [ ] **Step 1: Static + unit gates.** `pnpm exec tsc --noEmit`; `pnpm exec tsc -p tsconfig.test.json --noEmit`; `pnpm test`; `CI=1 pnpm test` (coverage ≥ 70% lines on `src/`).
- [ ] **Step 2: Flake check.** Run the full suite twice more back-to-back (`pnpm test` ×2). Any intermittent failure blocks the release; fix the test or the code, do not rerun-until-green.
- [ ] **Step 3: Smoke + dashboard.** `pnpm smoke` and `pnpm --dir dashboard build`.
- [ ] **Step 4: Real end-to-end on the fixture repo.** Build a fresh DB, then exercise every new surface against `fixtures/sample-repo` and this repository:
  - `deepindex index <repo>`, `find`, `usages`, `callers`, `callees`, `impact`, `explain`, `history`, `analyze dead-code|cycles|hotspots|architecture|similar`;
  - MCP: start the server over stdio and call `find_symbol`, `find_usages`, `call_graph`, `impact`, `explain_symbol`, `symbol_history`, plus one existing tool;
  - serve: `POST /context` and the new `/api/symbols/search`, `/api/symbol`, `/api/impact`, `/api/architecture`, `/api/hotspots` endpoints;
  - dashboard: load the built assets and confirm the new views render without console errors.
- [ ] **Step 5: Tarball install test.** `npm pack`, install the tarball into a fresh temp project with `npm install <tarball>` (and once with `--omit=optional`), then run `deepindex --version`, `index`, `find`, `explain`, and `mcp serve` from the installed binary. Verify `.tree-sitter/*.wasm`, docs, and fixtures needed at runtime are present and no `.db`/`.superpowers` artifacts are shipped.
- [ ] **Step 6: Upgrade path.** Create a v7-schema store (or use the upgrade test helper), open it with the new build, run `index`, and verify the forced re-parse, refs, edges, health, and all new queries work.
- [ ] **Step 7: Determinism + performance.** Run the same index twice on identical input and compare ref/edge/fingerprint counts and query results byte-for-byte. Measure cold build time on `fixtures/sample-repo` and this repository; confirm ≤ 2× the 0.3.5 baseline and record the numbers.
- [ ] **Step 8: Release sanity.** `npm publish --dry-run` lists the intended files; `package.json` version is `0.4.0`; ADR/docs updated; no secrets or local paths in the tarball.
- [ ] **Step 9: Commit** (`chore(release): verify v0.4.0 pre-publish`).

---

## Self-Review Notes

- **Spec coverage:** schema v8 (0.1), extraction (1.1–1.2), persistence (1.3), resolution/edges (1.4), pruning (1.5), queries (2.1–2.4), analysis (3.1–3.4), history (4.1–4.2), explain (5.1), MCP (6.1–6.2), CLI (7.1–7.4), dashboard (8.1–8.3), #25 (9.1–9.3), #23 (1.5, 10.1–10.6), release (11.1–11.3).
- **Deferred with reason:** dashboard UI tests (#23.6) and upstream npm advisories (#23.10) — documented, not silently dropped.
- **Ordering:** every task has an independent test cycle; parallel waves never share files without an explicit owner.
