# Remaining v0.4.0 Verification Fixes Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Close the two High release-blocker findings from the whole-codebase review, then make the v0.4.0 reference resolver and its public surfaces honor the documented "no false certainty" contract, and align the documentation with shipped behavior.

**Architecture:** First harden install path containment (symlinked intermediate components) and make the installed prompt/tool hooks read stdin. Then fix resolution at the source: reject compound receiver types in the parser, and restrict name-based resolution to module-level symbols so a free call can never bind to a class/type member. Finally correct the presentation layers: ambiguous-candidate formatting, explain budget bookkeeping, MCP error flags, and the doc claims that disagree with the code. Everything is validated against fresh synthetic repositories plus the existing suite.

**Tech Stack:** TypeScript (NodeNext ESM), better-sqlite3, tree-sitter, vitest, `@modelcontextprotocol/sdk`.

**Spec:** `docs/release/v0.4.0-verification.md` (the claim document) plus the `/verify` findings recorded in "Context" below.

## Context

`/verify` ran the branch at `feat/v0.4.0-code-intelligence` and found two correctness defects that contradict the release's "never guessed" promise, plus four presentation/doc issues. Reproductions, on a clean synthetic TypeScript repo:

- **Union receiver:** `function useParam(x: A | B) { return x.render(); }` binds `render` to `B.render` (`receiver_type: "B"`, `confidence: "heuristic"`). `callers B.render` returns `useParam`.
- **Free call:** with `class A { render() }`, `class B { render() }`, and `function render()` in the imported file, `function useFree() { return render(); }` binds to `A.render` as `heuristic`; `callers A.render` lists `useFree`, while `callers #<free render id>` is empty.

Already completed outside this plan (do not redo):
- Repository root is recorded in `metadata.repo_root` at build time and used by CLI/MCP/dashboard, so history/explain work from any cwd.
- The cleanup pass (`withDb`, shared `paging.ts`/`symbol-rows.ts`/`taxonomy.ts`, command option parsing, dashboard type imports, resolver caches, reverse-import reuse).

## Global Constraints

- ESM/NodeNext: every relative import carries `.js`.
- Deterministic output; unresolved evidence stays `unresolved`, never a guessed `exact`/`heuristic` target.
- Existing public shapes stay compatible; new fields are additive.
- Use Node 22 for commands that load `better-sqlite3`.
- Do not modify `.claude/`, `.omitting`, `.scratch/`, or other tooling state.
- Every behavior change has a test; the final gate is `pnpm exec tsc --noEmit`, dashboard `tsc --noEmit`, `pnpm test`, and `CI=1 pnpm exec vitest run` (coverage ≥70% lines).

## Review Focus

- A symlinked intermediate directory (`.claude -> /outside`) is refused; nothing is written or backed up outside the repo.
- Installed `UserPromptSubmit`/`PostToolUse` hooks use the stdin `prompt`/`tool_name`; explicit flags still win.
- `x: A | B`, `x: A & B`, `x: Array<A>`, `x: A[]` receivers → `unresolved`, no caller edge.
- A free `render()` when a nested class/type member shares the name → the imported free function (`exact`) or `unresolved`, never the member.
- Receiver-typed `w.render()` still resolves to the method after module-level filtering.
- Go types are currently not indexed at all, so Go receiver resolution is a separate follow-up (see backlog).
- Two same-named methods in one file produce distinguishable ambiguity candidates.
- Explain budget cuts satisfy `omitted === total − returnedByDepth`.
- MCP error payloads (`{error: ...}`) report `isError: true`.

---

### Task 1: Harden install path containment against symlinked components

**Files:**
- Modify: `src/scaffold.ts`, `src/install.ts`, `src/mcp/install.ts`
- Test: `tests/install-security.test.ts`

**Interfaces:**
- Produces: `refuseSymlinkedTarget(target: string, stopAt?: string): string | null` — walks every component from `target` up to and including `stopAt` and returns a refusal when any existing component is a symlink.
- Consumes: `installHarness(projectRoot, harness)` and `installClaudeSettings(projectRoot)` pass `projectRoot` as `stopAt`; scaffold helpers pass `repoRoot`.

- [ ] **Step 1: Write the failing test**

In `tests/install-security.test.ts`, add:

```ts
it('refuses a symlinked intermediate directory instead of writing outside', () => {
  const repo = tempRepo();
  const outside = mkdtempSync(join(tmpdir(), 'deepindex-outside-'));
  try {
    symlinkSync(outside, join(repo, '.claude'));
    const result = installHarness(repo, 'claude-code');
    expect(result.ok).toBe(false);
    expect(result.message).toMatch(/symbolic link|refus/i);
    expect(existsSync(join(outside, 'settings.json'))).toBe(false);
    expect(existsSync(join(outside, '.mcp.json'))).toBe(false);
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `pnpm exec vitest run tests/install-security.test.ts -t "symlinked intermediate"`
Expected: FAIL — install succeeds and writes into `outside`.

- [ ] **Step 3: Implement the component walk**

In `src/scaffold.ts`, replace `refuseSymlinkedTarget` with:

```ts
export function refuseSymlinkedTarget(target: string, stopAt?: string): string | null {
  const absolute = resolve(target);
  const stop = stopAt === undefined ? undefined : resolve(stopAt);
  let current = absolute;
  while (true) {
    try {
      if (lstatSync(current).isSymbolicLink()) {
        return `${current} is a symbolic link — refusing to write through it. Remove it or point it at a real file inside the repository.`;
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        return `${current} could not be inspected — refusing to write through it.`;
      }
    }
    if (stop !== undefined && current === stop) break;
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return null;
}
```

Pass the trusted root at every call site: `ensureGitignore`, `ensureRepoConfig`, `ensurePackageScripts`, and the guidance writer pass `repoRoot`; `src/install.ts` passes `projectRoot`; `src/mcp/install.ts` passes `projectRoot` for both `.mcp.json` and `.claude/settings.json`. In `backupFiles`, skip a target when `refuseSymlinkedTarget(join(repoRoot, rel), repoRoot)` is non-null.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `pnpm exec vitest run tests/install-security.test.ts tests/scaffold.test.ts tests/install.test.ts tests/hook-install.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/scaffold.ts src/install.ts src/mcp/install.ts tests/install-security.test.ts
git commit -m "fix(install): reject symlinked path components"
```

---

### Task 2: Read prompt and tool name from hook stdin

**Files:**
- Modify: `src/hooks/payload.ts`, `src/cli.ts`
- Test: `tests/hooks.test.ts`

**Interfaces:**
- `HookPayload` adds `prompt?: string` and `toolName?: string`; `parseHookPayload` reads `prompt` and `tool_name`.
- The `hook` CLI action reads stdin for `user-prompt-submit` and `post-tool-use` when the matching flag is absent; explicit flags still win (the OpenCode/argv path).

- [ ] **Step 1: Write the failing tests**

In `tests/hooks.test.ts`, add a spawn helper and two tests:

```ts
function runCliHook(
  args: string[],
  stdin: string
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolveRun) => {
    const tsx = resolve(process.cwd(), 'node_modules/.bin/tsx');
    const cli = resolve(process.cwd(), 'src/cli.ts');
    const child = spawn(tsx, [cli, ...args], {
      cwd: tmpDir,
      env: { ...process.env, DEEPINDEX_MODEL_CACHE_DIR: join(tmpDir, '.empty-model-cache') },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d.toString()));
    child.stderr.on('data', (d) => (stderr += d.toString()));
    child.on('close', (code) => resolveRun({ code, stdout, stderr }));
    child.stdin.end(stdin);
  });
}

it('parses prompt and tool name from hook stdin', () => {
  expect(
    parseHookPayload(
      JSON.stringify({ hook_event_name: 'UserPromptSubmit', prompt: 'auth', session_id: 's1' })
    )
  ).toMatchObject({ prompt: 'auth', sessionId: 's1' });
  expect(
    parseHookPayload(
      JSON.stringify({ hook_event_name: 'PostToolUse', tool_name: 'Read', session_id: 's1' })
    )
  ).toMatchObject({ toolName: 'Read', sessionId: 's1' });
});

it('uses the prompt and tool name from stdin in the installed hook commands', async () => {
  const prompt = await runCliHook(
    ['hook', 'user-prompt-submit', '--repo', FIXTURE, '--db', dbPath],
    JSON.stringify({ hook_event_name: 'UserPromptSubmit', prompt: 'counter loop', session_id: 's1' })
  );
  expect(prompt.code).toBe(0);
  const payload = JSON.parse(prompt.stdout) as { topFiles: string[] };
  expect(payload.topFiles.length).toBeGreaterThan(0);

  const tool = await runCliHook(
    ['hook', 'post-tool-use', '--repo', FIXTURE, '--db', dbPath],
    JSON.stringify({ hook_event_name: 'PostToolUse', tool_name: 'Read', session_id: 's1' })
  );
  expect(tool.code).toBe(0);
  expect(tool.stdout).toContain('captured tool use: Read');
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `pnpm exec vitest run tests/hooks.test.ts -t "stdin"`
Expected: FAIL — prompt/tool are empty, and the topFiles payload is empty.

- [ ] **Step 3: Implement stdin parsing**

In `src/hooks/payload.ts`, add `prompt?: string` and `toolName?: string` to `HookPayload`, and parse:

```ts
if (typeof obj.prompt === 'string') payload.prompt = obj.prompt;
if (typeof obj.tool_name === 'string') payload.toolName = obj.tool_name;
```

In `src/cli.ts`, replace the two cases:

```ts
case 'user-prompt-submit': {
  const payload = opts.task === undefined ? parseHookPayload(await readHookStdin()) : {};
  result = await userPromptSubmit(opts.task ?? payload.prompt ?? '', repo, opts.db);
  break;
}
case 'post-tool-use': {
  const payload = opts.tool === undefined ? parseHookPayload(await readHookStdin()) : {};
  result = postToolUse(
    opts.tool ?? payload.toolName ?? '',
    opts.session ?? payload.sessionId ?? 'unknown'
  );
  break;
}
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `pnpm exec vitest run tests/hooks.test.ts tests/hook-install.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/hooks/payload.ts src/cli.ts tests/hooks.test.ts
git commit -m "fix(hooks): read prompt and tool name from stdin"
```

---

### Task 3: Reject compound receiver types

**Files:**
- Modify: `src/graph/parse.ts` (`normalizeTypeName`)
- Test: `tests/reference-resolution.test.ts`

**Interfaces:**
- Produces: `normalizeTypeName(text: string): string | undefined` keeps only a simple, optionally qualified identifier (`Foo`, `pkg.Foo`) and returns `undefined` for unions/intersections/generics/arrays/functions.
- Consumes: existing `bindingType` / `typeFromLocals` / `findReceiverType` call sites; no signature changes.

- [ ] **Step 1: Write the failing tests**

In `tests/reference-resolution.test.ts`, add:

```ts
it('leaves union, intersection, generic and array receivers unresolved', async () => {
  const repo = await makeRepo({
    'types.ts': [
      'export class A { render() { return 1; } }',
      'export class B { render() { return 2; } }',
      'export function useUnion(x: A | B) { return x.render(); }',
      'export function useIntersection(x: A & B) { return x.render(); }',
      'export function useGeneric(x: Array<A>) { return x.render(); }',
      'export function useArray(x: A[]) { return x.render(); }',
    ].join('\n'),
  });

  const rows = repo.db
    .prepare("SELECT target_symbol_id AS target, confidence FROM symbol_refs WHERE name = 'render' ORDER BY id")
    .all() as Array<{ target: number | null; confidence: string }>;

  expect(rows).toHaveLength(4);
  for (const row of rows) {
    expect(row.target).toBeNull();
    expect(row.confidence).toBe('unresolved');
  }
});

it('still resolves a qualified simple receiver type', async () => {
  const repo = await makeRepo({
    'types.ts': [
      'export class A { render() { return 1; } }',
      'export function useQualified(x: ns.A) { return x.render(); }',
    ].join('\n'),
  });

  const a = repo.symbolId('types.ts', 'A');
  expect(repo.ref('types.ts', 'render')).toMatchObject({ target: a, confidence: 'heuristic' });
});

```

Go note: the whole-codebase review found that Go `type_declaration` currently yields no
symbol at all (`src/parser/languages.ts:147`), so a Go receiver test cannot pass yet. The
normalizer still peels `*Service` for languages whose types are indexed; Go receiver
resolution is listed in the follow-up backlog below.

- [ ] **Step 2: Run the tests to verify they fail**

Run: `pnpm exec vitest run tests/reference-resolution.test.ts -t "receiver"`
Expected: the compound-receiver test fails (targets are `A.render`/`B.render`, confidence `heuristic`); the qualified test fails until the new normalizer is in place.

- [ ] **Step 3: Implement the normalizer**

In `src/graph/parse.ts`, replace `normalizeTypeName` with:

```ts
/** The final segment of a simple, optionally qualified type name (`pkg.Service` -> `Service`).
 *  Compound types (unions, intersections, generics, arrays, functions) are not uniquely
 *  identifiable and return undefined, so receiver resolution leaves them unresolved.
 *  Pointer/reference/nullability wrappers used by Go, Rust, C++ and Kotlin are peeled. */
function normalizeTypeName(text: string): string | undefined {
  let trimmed = text.trim();
  if (/[|<>[\]{},()]|=>/.test(trimmed)) return undefined;
  trimmed = trimmed
    .replace(/^(?:const\s+|mut\s+|ref\s+|&mut\s+|&\s*|\*\s*)+/, '')
    .replace(/(?:\s*[&*?!])+$/, '')
    .trim();
  if (!/^[A-Za-z_$][\w$]*(\.[A-Za-z_$][\w$]*)*$/.test(trimmed)) return undefined;
  return trimmed.slice(trimmed.lastIndexOf('.') + 1);
}
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `pnpm exec vitest run tests/reference-resolution.test.ts`
Expected: PASS (existing receiver tests continue to pass).

- [ ] **Step 5: Commit**

```bash
git add src/graph/parse.ts tests/reference-resolution.test.ts
git commit -m "fix(resolve): leave compound receiver types unresolved"
```

---

### Task 4: Restrict name matching to module-level symbols

**Files:**
- Modify: `src/graph/taxonomy.ts` (move/share the nested-type-kind set)
- Modify: `src/graph/query.ts` (import the shared set)
- Modify: `src/graph/reference-graph.ts`
- Test: `tests/reference-resolution.test.ts`

**Interfaces:**
- Consumes: `SymbolRow`-shaped `ResolvedSymbolRow[]` from the existing symbol query.
- Produces: a module-level index used only by non-receiver name matching; `findReceiverMethod` keeps using the full per-file symbol list.
- Produces: `NESTED_TYPE_KINDS: ReadonlySet<string>` exported from `taxonomy.ts` (`class`, `interface`, `type`, `enum`, `struct`, `trait`, `record`).

- [ ] **Step 1: Write the failing tests**

In `tests/reference-resolution.test.ts`, add:

```ts
it('binds a free call to the imported function, not a same-named class method', async () => {
  const repo = await makeRepo({
    'impl.ts': 'export class Widget { render() { return 1; } }\n',
    'free.ts': 'export function render() { return 0; }\n',
    'use-free.ts': [
      "import { Widget } from './impl.js';",
      "import { render } from './free.js';",
      'export function caller() { return render(); }',
    ].join('\n'),
    'use-receiver.ts': [
      "import { Widget } from './impl.js';",
      'export function receiver(w: Widget) { return w.render(); }',
    ].join('\n'),
  });

  const freeRender = repo.symbolId('free.ts', 'render');
  const widgetRender = repo.symbolId('impl.ts', 'render');

  expect(repo.ref('use-free.ts', 'render')).toMatchObject({
    target: freeRender,
    confidence: 'exact',
  });
  expect(repo.ref('use-receiver.ts', 'render')).toMatchObject({
    target: widgetRender,
    confidence: 'heuristic',
  });
});

it('leaves a free call unresolved when only a class method shares the name', async () => {
  const repo = await makeRepo({
    'impl.ts': 'export class Widget { render() { return 1; } }\n',
    'use.ts': [
      "import { Widget } from './impl.js';",
      'export function caller() { return render(); }',
    ].join('\n'),
  });

  expect(repo.ref('use.ts', 'render')).toMatchObject({
    target: null,
    confidence: 'unresolved',
  });
});

it('resolves a module-level function beside a class exactly', async () => {
  const repo = await makeRepo({
    'same.ts': [
      'export class A { render() { return 1; } }',
      'export function render() { return 0; }',
      'export function caller() { return render(); }',
    ].join('\n'),
  });

  expect(repo.ref('same.ts', 'render')).toMatchObject({ confidence: 'exact' });
  expect(repo.ref('same.ts', 'render').target).not.toBeNull();
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `pnpm exec vitest run tests/reference-resolution.test.ts -t "free call"`
Expected: the free call resolves to the class method (or heuristically) instead of the imported free function; the method-only case is not unresolved.

- [ ] **Step 3: Implement module-level filtering**

Add to `src/graph/taxonomy.ts`:

```ts
/** Kinds that can contain member symbols (methods, fields, nested declarations). */
export const NESTED_TYPE_KINDS: ReadonlySet<string> = new Set([
  'class',
  'interface',
  'type',
  'enum',
  'struct',
  'trait',
  'record',
]);
```

In `src/graph/query.ts`, delete its local `NESTED_TYPE_KINDS` and import the shared one.

In `src/graph/reference-graph.ts`, add a helper and use it while building the indexes:

```ts
/** Members whose span sits inside a type-like symbol are not module-level declarations. */
function nestedSymbolIds(symbols: readonly ResolvedSymbolRow[]): Set<number> {
  const nested = new Set<number>();
  const byFile = new Map<number, ResolvedSymbolRow[]>();
  for (const symbol of symbols) {
    const list = byFile.get(symbol.file_id);
    if (list) list.push(symbol);
    else byFile.set(symbol.file_id, [symbol]);
  }
  for (const list of byFile.values()) {
    const containers = list.filter((symbol) => NESTED_TYPE_KINDS.has(symbol.kind));
    for (const container of containers) {
      for (const symbol of list) {
        if (
          symbol.id !== container.id &&
          symbol.start_line >= container.start_line &&
          symbol.end_line <= container.end_line
        ) {
          nested.add(symbol.id);
        }
      }
    }
  }
  return nested;
}
```

Scope note: this detects members whose span sits inside a type symbol (TypeScript,
JavaScript, Java, C#, C++, Rust, Swift). Go declares methods outside the struct span, so
Go methods are not classified here; that remains a separate limitation. `findReceiverMethod`
still resolves receiver-typed Go calls from the full `byFile` map.

In `resolveReferences`:

```ts
const nested = nestedSymbolIds(symbols);
const byName = new Map<string, ResolvedSymbolRow[]>();
const byNameAndFile = new Map<string, Map<number, ResolvedSymbolRow[]>>();
const exportedByName = new Map<string, ResolvedSymbolRow[]>();
const byFile = new Map<number, ResolvedSymbolRow[]>(); // full list for receiver lookup
// ...existing languageByFile setup...
for (const symbol of symbols) {
  const inFile = byFile.get(symbol.file_id);
  if (inFile) inFile.push(symbol);
  else byFile.set(symbol.file_id, [symbol]);

  if (nested.has(symbol.id)) continue; // module-level indexes only

  // ...existing byName / exportedByName / byNameAndFile insertion...
}
```

Keep the receiver branch on the module-level `byName` (type containers are module-level) and `byFile` for `findReceiverMethod`. Branches 2–4 (same-file, imported, global) must use `byNameAndFile` / `exportedByName` / `byName`, which now exclude members.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `pnpm exec vitest run tests/reference-resolution.test.ts tests/graph-refs.test.ts`
Expected: PASS; the existing receiver-typed test still resolves `s.run()` to `Service.run`.

- [ ] **Step 5: Commit**

```bash
git add src/graph/taxonomy.ts src/graph/query.ts src/graph/reference-graph.ts tests/reference-resolution.test.ts
git commit -m "fix(resolve): restrict name matching to module-level symbols"
```

---

### Task 5: Make same-file ambiguity candidates distinguishable

**Files:**
- Modify: `src/commands/result.ts` (`formatCandidates`)
- Test: `tests/commands.test.ts`

**Interfaces:**
- Produces: `formatCandidates(candidates: readonly SymbolDef[]): string` renders `path:name (line N)` with a 1-based line, comma-separated.
- Consumes: `SymbolDef.startLine` (0-based tree-sitter row).

- [ ] **Step 1: Write the failing test**

In `tests/commands.test.ts`, add:

```ts
import { formatCandidates } from '../src/commands/result.js';

it('formats same-file ambiguous candidates with their 1-based line', () => {
  expect(
    formatCandidates([
      { id: 1, name: 'render', kind: 'method', path: 'src/a.ts', startLine: 4, endLine: 6, exported: false },
      { id: 2, name: 'render', kind: 'method', path: 'src/a.ts', startLine: 9, endLine: 11, exported: false },
    ])
  ).toBe('src/a.ts:render (line 5), src/a.ts:render (line 10)');
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `pnpm exec vitest run tests/commands.test.ts -t "ambiguous candidates"`
Expected: FAIL (current output is `src/a.ts:render, src/a.ts:render`).

- [ ] **Step 3: Implement the formatting**

In `src/commands/result.ts`:

```ts
export function formatCandidates(candidates: readonly SymbolDef[]): string {
  return candidates
    .map((candidate) => `${candidate.path}:${candidate.name} (line ${candidate.startLine + 1})`)
    .join(', ');
}
```

Update any existing assertions that match the old string (`grep -rn "candidates:" tests`).

- [ ] **Step 4: Run the tests to verify they pass**

Run: `pnpm exec vitest run tests/commands.test.ts tests/cli.test.ts tests/mcp.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/commands/result.ts tests/commands.test.ts
git commit -m "fix(cli): disambiguate same-file candidate lines"
```

---

### Task 6: Reconcile explain's trimmed transitive callers

**Files:**
- Modify: `src/explain.ts` (`transitiveSection.apply`)
- Test: `tests/explain.test.ts`

**Interfaces:**
- Produces: after explain's budget pass, `impact.transitiveCallers.omitted === total − returnedByDepthCount`.
- Consumes: `transitiveSection`'s existing `rebuild(count)` and `transitive.total`.

- [ ] **Step 1: Write the failing test**

In `tests/explain.test.ts`, add a synthetic repo with 30 direct callers and assert the invariant for a zero budget and the default budget:

```ts
it('keeps transitiveCallers.omitted consistent after budget trimming', async () => {
  const files: Record<string, string> = {
    'src/target.ts': 'export function target() { return 1; }\n',
  };
  const callers = Array.from(
    { length: 30 },
    (_, i) => `export function caller${i}() { return target(); }`
  );
  files['src/callers.ts'] = `import { target } from './target.js';\n${callers.join('\n')}\n`;
  const dir = mkdtempSync(join(tmpdir(), 'deepindex-explain-budget-'));
  const db = initDb(join(dir, 'test.db'));
  try {
    for (const [rel, source] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, rel)), { recursive: true });
      writeFileSync(join(dir, rel), source);
    }
    await buildGraph(db, dir);

    for (const budgetTokens of [0, 4_000]) {
      const outcome = explain(db, dir, 'target', { history: false, budgetTokens });
      expect(outcome).not.toBeNull();
      if (outcome === null || 'error' in outcome) throw new Error('unexpected outcome');
      const returned = outcome.impact.transitiveCallers.byDepth
        .reduce((sum, group) => sum + group.symbols.length, 0);
      expect(outcome.impact.transitiveCallers.omitted).toBe(
        outcome.impact.transitiveCallers.total - returned
      );
    }
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `pnpm exec vitest run tests/explain.test.ts -t "omitted consistent"`
Expected: FAIL at `budgetTokens: 0` (omitted stays 0 while byDepth is empty).

- [ ] **Step 3: Implement the bookkeeping**

In `src/explain.ts`, `transitiveSection.apply`:

```ts
apply(count) {
  transitive.byDepth = rebuild(count);
  // The frozen total still describes the whole reachable set; after a budget cut
  // omitted must describe everything not returned by this response.
  transitive.omitted = transitive.total - count;
}
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `pnpm exec vitest run tests/explain.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/explain.ts tests/explain.test.ts
git commit -m "fix(explain): keep omitted consistent with budget cuts"
```

---

### Task 7: Mark MCP error payloads as errors and share the result envelope

**Files:**
- Modify: `src/mcp/server.ts`
- Test: `tests/mcp.test.ts`

**Interfaces:**
- Produces: a local `toolResult(value: unknown)` returning `{ content: [{ type: 'text', text: JSON.stringify(value) }], isError?: true }`, with `isError: true` when `value` is an object with an `error` property.
- Consumes: the MCP SDK `Client` + `InMemoryTransport` pattern already used in `tests/mcp.test.ts`.

- [ ] **Step 1: Write the failing test**

In `tests/mcp.test.ts`, add:

```ts
it('sets isError on tool payloads that carry an error object', async () => {
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
  const server = createMcpServer(db);
  const client = new Client({ name: 'error-test', version: '0.0.1' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);

  const missing = await client.callTool({
    name: 'find_usages',
    arguments: { symbol: 'definitely-not-a-symbol' },
  });
  expect(missing.isError).toBe(true);
  expect(missing.content?.[0]).toMatchObject({ type: 'text' });

  const ok = await client.callTool({
    name: 'find_symbol',
    arguments: { query: 'error' },
  });
  expect(ok.isError).toBeFalsy();

  await client.close();
  await server.close();
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `pnpm exec vitest run tests/mcp.test.ts -t "isError"`
Expected: FAIL (`missing.isError` is undefined/false).

- [ ] **Step 3: Implement the shared envelope**

In `src/mcp/server.ts`, before `createMcpServer`:

```ts
type ToolResult = {
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
};

function toolResult(value: unknown): ToolResult {
  const isError =
    typeof value === 'object' && value !== null && 'error' in value;
  return {
    content: [{ type: 'text', text: JSON.stringify(value) }],
    ...(isError ? { isError: true } : {}),
  };
}
```

Replace every hand-written handler envelope with `toolResult(...)`; for `semantic_search` use `toolResult(await semanticSearch(db, args))`. This also removes the 13-copy envelope.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `pnpm exec vitest run tests/mcp.test.ts`
Expected: PASS; all 13 tools still callable, successful tools keep `isError` falsy.

- [ ] **Step 5: Commit**

```bash
git add src/mcp/server.ts tests/mcp.test.ts
git commit -m "fix(mcp): flag error payloads with isError and share the envelope"
```

---

### Task 8: Correct the doc claims

**Files:**
- Modify: `docs/USAGE.md`
- Modify: `docs/release/v0.4.0-verification.md`

**Interfaces:**
- No code interfaces. The docs must match the shipped CLI/MCP shapes.

- [ ] **Step 1: Fix the `usages` shape claim**

In `docs/USAGE.md`, replace the paragraph that says `usages`, `callers`, `callees` return `Page<T>` with:

```md
`callers`, `callees`, and the paged analysis kinds (`dead-code`, `hotspots`,
`similar`) return `Page<T>` (`total`/`items`/`omitted`; the library also pages
`testsFor`, `coChange`, and `fileHistory`). `usages --json` returns a
`SymbolContext` composite: `symbol`, `definitions`, `definitionsTotal`, `usages`
(a `Page`), `callers`, and `callees`; the text output prints only the usages page.
`find` returns a symbol array; `impact`, `history`, and `architecture` return
report objects; `analyze cycles` returns an array. `--limit`/`--offset` clamp to
the same bounded ranges as the library API.
```

- [ ] **Step 2: Fix the `/context` example in the release verification doc**

In `docs/release/v0.4.0-verification.md`, replace the claim that `POST /context` with `{"task":"auth"}` returns 200 with:

```md
- `POST /context` with `{"task":"auth","repoPath":"."}` → **HTTP 200** with top files,
  symbols, neighborhood, health, and entities. Missing `repoPath` returns 400
  (`missing field: repoPath`); missing `task` returns 400 (`missing field: task`).
```

- [ ] **Step 3: Document the line-number convention**

In `docs/USAGE.md`, next to the `find`/`usages` description, add:

```md
`find --json` reports `startLine`/`endLine` as 0-based tree-sitter rows; usage and
reference `line` fields are 1-based. The dashboard renders 1-based lines for both.
```

- [ ] **Step 4: Verify the docs against the code**

Run:

```bash
grep -n "Page<T>\|SymbolContext\|repoPath\|startLine" docs/USAGE.md docs/release/v0.4.0-verification.md
```

Expected: no remaining claim that `usages --json` is a bare `Page`, and the `/context` example includes `repoPath`.

- [ ] **Step 5: Commit**

```bash
git add docs/USAGE.md docs/release/v0.4.0-verification.md
git commit -m "docs: align usages/context/line-number claims with behavior"
```

---

### Task 9: Final verification gate

**Files:**
- No source changes.

- [ ] **Step 1: Typecheck**

Run: `pnpm exec tsc --noEmit && pnpm --dir dashboard exec tsc --noEmit`
Expected: exit 0.

- [ ] **Step 2: Full suite**

Run: `pnpm test`
Expected: all files pass, including the new resolution/explain/MCP tests.

- [ ] **Step 3: Coverage gate**

Run: `CI=1 pnpm exec vitest run`
Expected: exit 0; lines ≥70%.

- [ ] **Step 4: Surface re-check**

On a fresh synthetic repo with `A | B` and a method/free-function name clash:

```bash
pnpm build
node dist/cli.js index /tmp/verify-repo -d /tmp/verify.db
node dist/cli.js callers A.render -d /tmp/verify.db   # must NOT list the free call
node dist/cli.js callers render -d /tmp/verify.db     # must list the free call
```

Expected: the union receiver has no caller edge; the free call is attributed to the free function only.

- [ ] **Step 5: Commit**

```bash
git add -A
git commit -m "test: verify remaining v0.4.0 resolution fixes"
```

---

## Follow-up backlog from whole-codebase review

These were found by the parallel code-review pass. The two High install findings are Tasks 1–2
above; the rest are outside this plan's `/verify` scope and should be planned separately. Each
was confirmed at the surface or in source.

| Severity | Finding | Location |
|---|---|---|
| High | Go `type Service struct{}` / `type I interface{}` produce no symbol (`type_declaration` names live on `type_spec`); receiver calls stay unresolved and Go types are absent from find/explain/impact. Elixir `def`/`defmodule` are likewise not node types. | `src/parser/languages.ts:147,327`, `src/graph/parse.ts:389` |
| High | Local shadowing: a parameter/local with the same name as a function binds the call to that function as `exact` and emits a wrong call edge. `callers shadowFn` includes `shadowCaller(helper: …)`. | `src/graph/reference-graph.ts:542` |
| High | Destructuring defaults and computed keys are skipped: `{ x = helper() }` emits no ref for `helper`, so usages/callers/impact miss it. | `src/graph/parse.ts:1124` |
| High | Receiver resolution accepts locals inside method bodies as members: `a.localRun()` binds to a `const localRun` inside another method with `heuristic`. | `src/graph/reference-graph.ts:403` |
| Medium | Rust `impl_item: 'method'` synthesizes a phantom symbol named after the implemented type; `explain Service` becomes ambiguous. | `src/parser/languages.ts:168`, `src/graph/parse.ts:420` |
| Medium | Namespace/package-qualified calls (`import * as ns; ns.fn()`, Python `import mod; mod.fn()`, Rust `mod::fn()`) stay unresolved; parser needs import-alias storage. **Fixed in Task 5** (schema v9 `import_bindings` + resolver branch; defaults and Rust item imports excluded). | `src/graph/reference-graph.ts:574`, `tests/reference-resolution.test.ts` |
| Nit | Binding positions not covered by `isBindingName` (`for…of`, `catch`, Python targets, Go/Rust fields) can emit false references when a same-named symbol exists. | `src/graph/parse.ts:1128` |
| Nit | Self-references count in dead-code/callers; a recursive exported function imported nowhere else is never reported dead. | `src/graph/analysis.ts:542` |
| Medium | Callee rows pair the callee's file with the call-site line: `callees useWidget` prints `src/impl.ts:9` for a 3-line file (call is `main.ts:9`). CLI and dashboard both affected. | `src/graph/query.ts:queryCallees`, `src/commands/callgraph.ts`, `dashboard/src/DetailPanel.tsx:409` |
| Medium | `deepindex mcp install` prints "installed" and exits 0 when `installClaudeSettings` refused the write (symlink target or invalid JSONC), so hooks may not be installed. **Fixed in the final fix wave** (prints the refusal to stderr, exits 1). | `src/cli.ts:1131`, `src/mcp/install.ts:120,170` |
| Medium | `retrieve` summary treats 0-based symbol rows as 1-based: a file whose `auth` starts at row 1 summarizes row 0 (`UNRELATED`) and drops the symbol's last line. | `src/retrieve.ts:293`, `tests/retrieve.test.ts:281` |
| Low-Medium | `analyze cycles --offset` loses cycles: the CLI asks for `limit+offset` but `findCycles` caps at 200 before the slice, so offsets ≥200 return an empty page. | `src/commands/analyze.ts:115`, `src/graph/analysis.ts:700` |
| Medium | Watcher opens its only DB handle `readonly`, then `cacheDelete` issues `DELETE`; every invalidation logs `attempt to write a readonly database` and never clears the cache. | `src/watcher.ts:45,77` |
| Medium | Subdirectory indexes lose history: `git show HEAD:<path>` is top-level-relative while `git log -L` is cwd-relative, so `deepindex index packages/foo` records `repo_root=…/packages/foo` and exact history never engages (file-level also empty). | `src/git/history.ts:50`, `src/git/walker.ts:192`, `src/graph/build.ts:72` |
| Medium | Dashboard search mode-switch race: a mode change during an in-flight search can render the old mode's results under the new label, or discard the pending query. | `dashboard/src/views/Search.tsx:71-111` |
| Low | Dashboard `/api/overview` fetches twice and is uncancelled; project switches/failures can leave another project's footer counts. | `dashboard/src/App.tsx:56` |
| Low | Dashboard type filter is not reset on project switch; filtered-empty state is keyed on the unfiltered count. | `dashboard/src/views/Entities.tsx:9`, `KnowledgeGraph.tsx:24` |
| Low | No-index errors for `repair`/`retrieve` tell users to run the nonexistent `deepindex build`; the verb is `index`. | `src/cli.ts:279,321` |

## Self-Review

- **Spec coverage:** symlink containment (Task 1); hook stdin (Task 2); union/intersection/generic/array receivers (Task 3); free-call method attribution (Task 4); candidate formatting (Task 5); explain omitted bookkeeping (Task 6); MCP isError (Task 7); `usages`/`/context`/line-number docs (Task 8); full gate (Task 9).
- **Out of scope / deliberately deferred:** SQL-layer BFS for impact, hotspot rank lookup, no-op build skip, `/api/history` aggregate variant, LanguageConfig capabilities, `findCycles` Page contract, `directCallers` raw-query factoring. These are performance/design follow-ups, not correctness blockers.
- **Type consistency:** `NESTED_TYPE_KINDS` is `ReadonlySet<string>` in taxonomy and used by both query and reference-graph; `toolResult` returns the MCP SDK's text-content shape; `formatCandidates` keeps its existing signature.
