# 0.4.0: one-tool surface, advisory grep gate, Claude Code plugin

Status: design only, no code in this document's scope. Ships under the 0.4.0 release on the
`feat/v0.4.0-code-intelligence` branch, alongside PR #26.
Date: 2026-12-21. Owner: Tasos.

## Why this exists

PR #26 already delivers the engine work: schema v12, a reference graph with
`exact | heuristic | unresolved` confidence, `callers` / `callees` / `callPath` / `impact` /
`testsFor`, a token-budgeted composite answer behind `explain_symbol`, and 13 MCP read tools.
Nothing here rebuilds any of that.

What #26 does not change is how an agent meets that engine:

1. Thirteen MCP tools are listed on every request. A menu that large invites mis-picks and
   charges prompt tokens on every turn.
2. Nothing points the agent at the composite tool at the moment it is about to grep. The
   guidance lives only in the server's `instructions` string.
3. `UserPromptSubmit` pushes a pointer list (`topFiles`, entity names, health) on every
   prompt. That is the retrieval shape this project measured as the weaker one.
4. `PostToolUse` spawns `npx -y deepindex@<ver> hook post-tool-use` on **every** tool call to
   append a line to `.deepindex/tool-use.log`, and nothing in `src/` reads that file.
5. There is no Claude Code plugin, so install is a settings merge rather than
   `claude plugin install`.

## Goal

One call is the fast path, the knowledge layer arrives inside that call, and a non-blocking
gate steers agents to it without ever denying a tool.

## Non-goals

- No new parser, indexer, native kernel, or SCIP ingestion.
- No schema change. Every surface here reads the existing store.
- No `permissionDecision: deny` on Grep, Glob or Bash. A stale or empty index must never be
  able to strand a session.
- No re-work of the items owned by #25 and #27 through #31.
- No plugin packaging for harnesses other than Claude Code in this release.
- No dashboard changes beyond keeping current endpoints green.

## Naming

Listed tool: `deepindex_recall`. `brief` reads like a document rather than an action;
`recall` states the action the tool performs.

## Architecture

```
agent turn
   |
   +-- UserPromptSubmit hook --> one line: index freshness + health. No retrieval.
   |
   +-- Grep / Glob / grep-like Bash
   |       +-- PreToolUse hook --> additionalContext nudge only. Never denies.
   |                            --> silent when unindexed or below health floor.
   |
   +-- deepindex_recall(task)
           |
           +-- symbol resolution        (reuse: findSymbols, resolveSymbolTarget)
           +-- source slices            (read from disk at query time, line-numbered)
           +-- call paths + blast radius(reuse: callPath, impact, testsFor)
           +-- knowledge fusion         (reuse: entities, backlinks, requirement links)
           +-- budget accounting        (reuse: explain_symbol's usedTokens / dropped)
   |
   +-- other 13 tools: unlisted, re-enabled with DEEPINDEX_MCP_TOOLS
```

Reuse points are named at contract level. If #26 renames an internal function before merge,
`recall` follows the merged name; this document deliberately does not pin signatures.

## Components

### 1. `deepindex_recall` (the only listed tool)

Input: `{ task: string, maxTokens?: number, path?: string }`.

Response sections, in order, each omitted when empty:

1. `coverage` - `{ files, symbols, decisions, bugs, patterns, confidence, usedTokens, dropped }`.
2. `symbols` - matched declarations with file, span, kind, signature.
3. `source` - verbatim line-numbered slices for the top symbols, grouped by file.
4. `paths` - call paths between the matched symbols; blast radius (`impact`, `testsFor`) for
   the symbols the task names.
5. `knowledge` - decisions, bug_fix, pattern and requirement entities whose linked symbols
   intersect the matched set, each with id, one-line summary, and `related` backlinks.
6. `fallback` - only when `confidence` is below the configured floor: one sentence naming
   what was searched and that native search is the next step.

Implementation reuses `explain_symbol`'s budgeting measurement rather than forking it:
`tokenCost` lives in `explain.ts` and `recall` imports it, and the measurement harness does the
same. The delta is a task-scoped entry point, knowledge fusion, and an ordered last-to-first
drop; `explain`'s allocator distributes proportionally, so section fitting is knowingly not
shared (the ordered drop is a spec requirement and has its own boundary test).

### 2. Surface flip

- `deepindex_recall` is the only tool registered by default.
- The other 13 stay implemented and callable when `DEEPINDEX_MCP_TOOLS` lists them.
  `DEEPINDEX_MCP_TOOLS=all` restores today's menu exactly.
- `instructions` shrinks to: what the store is, that `recall` is the entry point, and how to
  re-enable the menu.
- Breaking change, with migration text in CHANGELOG and USAGE naming the env var.

### 3. Advisory PreToolUse gate

New hook `pre-tool-use`, registered for `Grep|Glob|Bash`, with Bash narrowed by `if` to
`Bash(grep *)`, `Bash(rg *)`, `Bash(find *)`, `Bash(fd *)`.

Output is `hookSpecificOutput` carrying `hookEventName: "PreToolUse"` and `additionalContext`,
exit 0. It never sets `permissionDecision`. Two facts shaped this design:

- PreToolUse supports `additionalContext`, delivered next to the tool result. That makes the
  nudge post-hoc for the triggering call and pre-emptive from the next call onward. Claiming
  otherwise would be false.
- Nothing can order the first grep of a task without denying. The pre-emptive lever is the
  plugin skill plus one line in the plugin's instructions, both saying to call
  `deepindex_recall` before the first search.

Gate rules:

- Silent unless `.deepindex.db` exists and health is at or above `health.repair_below`.
- At most one nudge per (session, normalized query key); repeats stay silent.
- The nudge states counts only: `deepindex_recall has 3 files, 9 symbols, 1 decision for
  "<query>". Call paths available.`
- `DEEPINDEX_GATE=warn` keeps the nudge; `DEEPINDEX_GATE=off` disables the hook.
- Any hook error exits 0 silently. A broken gate must never surface as a failed tool call.

### 4. Hook cleanup

| Hook | Change | Done-check |
|---|---|---|
| `session-start` | Keep. Fast boot path: git sync plus incremental re-index; embedding stays behind the staleness gate. | Boot hook finishes inside its configured budget on the fixture repo. |
| `user-prompt-submit` | Replace the pointer JSON with one line: `deepindex: index <age>, health <n>, recall available`. | Hook output contains no file paths and no entity list. |
| `pre-tool-use` | New, advisory, as above. | Table-driven tests below. |
| `post-tool-use` | Remove from the installer. Keep the module unwired for one release, then delete. | Installer test asserts no harness receives it. |
| `session-end` | Keep the #26 stdin implementation; the earlier no-op concern is closed by #25. | Existing #26 test stays green. |

### 5. Claude Code plugin

```
.claude-plugin/marketplace.json      # catalog: name, owner, plugins[0] -> ./plugin
plugin/.claude-plugin/plugin.json    # manifest: name deepindex, version, mcpServers
plugin/.mcp.json                     # npx -y deepindex@<pinned> mcp serve
plugin/hooks/hooks.json              # the four surviving hooks, same commands as install.ts
plugin/skills/deepindex/SKILL.md     # "call deepindex_recall before your first search"
```

Install: `claude plugin marketplace add TasosTilsi/deepindex`, then
`claude plugin install deepindex@deepindex`. `deepindex install` remains for Codex, opencode
and DSH. Manifest version is pinned and bumped with the release, matching what `install.ts`
already does for npx.

## Data flow and failure behavior

- `recall` reads source from the working tree. A missing or unreadable file drops that
  symbol's `source` entry, records it in `dropped`, and still succeeds.
- Store absent: `recall` returns zeroed `coverage` plus `fallback`. No exception, no stack.
- Store from an older schema: the existing migration path runs first, unchanged.
- Budget exhaustion: sections drop from last to first, and `dropped` names them. `usedTokens`
  is computed exactly as the existing composite tool computes it.
- Hook timeout: the client kills the hook and the tool call proceeds. The observed behavior
  is written into the release notes rather than assumed.

## Testing

Deterministic, no network:

1. `recall` golden output on `fixtures/sample-repo`: section order, line numbers, budget
   accounting, and exactly the fixture's linked decision in `knowledge`.
2. Registered set is `['deepindex_recall']` with no env var, and 14 with
   `DEEPINDEX_MCP_TOOLS=all`.
3. Gate: table over (no store, healthy store, health below floor, repeated query, malformed
   input, `DEEPINDEX_GATE=off`), asserting exit 0, exact JSON shape, and that
   `permissionDecision` is never present.
4. Installer: `post-tool-use` written for no harness; `pre-tool-use` written only where the
   harness supports PreToolUse. DSH and opencode documented as skill-only.
5. Plugin: all four plugin files parse, their commands match `install.ts`, and the version
   matches `package.json`.

## Measurement

Protocol on three real repositories, recorded under `docs/release/`:

- Same task, four runs per arm, median reported. Arm A: 0.4.0 default surface. Arm B: this
  design.
- Report tokens, tool calls, wall time, cost.
- Control hygiene: the `deepindex` CLI blocked in both arms so the comparison is MCP against
  MCP, never MCP against a shell shortcut.
- Report gate compliance (how often the nudge was followed) and how many sessions the gate
  saw with a stale index.
- Zero blocked or failed tool calls attributable to the gate.

## Phases

- **Phase A.** Hook cleanup, `pre-tool-use` advisory hook behind `DEEPINDEX_GATE=warn`,
  installer changes, tests. Shippable alone.
- **Phase B.** `deepindex_recall` implemented and registered in addition to the current set;
  measured against the existing composite tool on the protocol above.
- **Phase C.** Surface flip to one listed tool, plugin packaging, docs, 0.4.0 release notes.

Each phase is independently revertable.

## Risks

| Risk | Mitigation |
|---|---|
| The nudge arrives after the grep already ran | Skill and prompt-time line establish the entry point; compliance is measured so the claim stays checkable |
| One listed tool hides a capability | `DEEPINDEX_MCP_TOOLS=all` restores the menu; `recall`'s `fallback` text names it |
| Rebase conflict with #26 | This work touches MCP registration, `src/hooks/*`, `src/install.ts`, and adds `plugin/`; it never touches resolver or schema |
| Budget accounting drifts from the existing composite tool | `recall` and the measurement harness import `explain`'s exported `tokenCost`, so there is one formula for every surface. The two surfaces return different payloads by design, so identical token counts across them are not a goal |

## Release notes for 0.4.0

> **MCP surface.** `deepindex_recall` is now the single tool listed by default: one call
> returns matched symbols with verbatim line-numbered source, the call paths between them,
> blast radius and affected tests, and the decisions, bug fixes, patterns and requirements
> tied to them. The previous tool set remains available with `DEEPINDEX_MCP_TOOLS=all`.
>
> **Claude Code gate.** A PreToolUse hook now adds a one-line note when a Grep, Glob or
> grep-like Bash call could have been answered by `deepindex_recall`. It never blocks a tool.
> Disable with `DEEPINDEX_GATE=off`, or downgrade nothing but the text with
> `DEEPINDEX_GATE=warn`.
>
> **Hook cleanup.** The per-tool-call `post-tool-use` hook no longer ships: it spawned an npx
> process on every tool call and its log had no reader. `user-prompt-submit` now emits a
> single freshness and health line instead of a file pointer list.
>
> **Claude Code plugin.** Install with
> `claude plugin marketplace add TasosTilsi/deepindex` and
> `claude plugin install deepindex@deepindex`. `deepindex install` continues to cover Codex,
> opencode and DSH.

## Implementation notes (recorded after landing, 2026-12-21)

- Budget accounting reuses `explain`'s measurement: `tokenCost` is exported from `explain.ts` and
  imported by `recall.ts` and by `scripts/measure-recall.ts`, so there is one formula in the
  codebase and a change to it is inherited by every surface by construction. Sections drop
  last-to-first as
  specified here (knowledge, paths, source, symbols), not proportionally; a boundary test walks
  each drop in order.
- `fallback` is gated on a configured floor: `confidenceFloor` (`minConfidence` on the MCP tool),
  default `heuristic`, so a zero-match `unresolved` answer falls back and a caller can demand
  `exact` to flag heuristic matches too.
- Knowledge linkage uses `entity_symbols` and `commit_files` first, then falls back to a
  deterministic match of the entity's own text against the matched file path or file stem. The
  fallback exists because a first-ever git sync populates `commit_files` only for files already
  in the store, so on a one-shot index the joins are empty for older commits.
- The plugin's `hooks/hooks.json` and `.mcp.json` are generated by hand but tested against
  `install.ts` output: commands, matchers, `if` filters, async flag and pinned version all match.
  The manifest deliberately re-declares neither path: Claude Code merges an explicit
  `hooks`/`mcpServers` path with the default-location files, which would run every handler
  twice. Both files load from their default locations.
- Measurement is recorded in `docs/release/0.4.0-recall-measurement.md`. It covers the
  `tools/list` payload (2,109 → 226 tokens) and scripted MCP arm-A/arm-B runs on three
  repositories. Live-agent gate compliance remains unmeasured and is named as such there.
