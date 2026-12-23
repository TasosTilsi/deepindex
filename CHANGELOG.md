# Changelog

All notable changes to this project are documented here.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this
project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

Entries reference the issue that drove the change. Every measured number in this file comes
from a recorded run in the repository named in the entry; nothing is estimated.

## [Unreleased]

Nothing yet. Add entries here as they land; move them under a released version when it ships.

## [0.4.0] — 2026-12-23

Reference graph & code intelligence. The schema reaches **v12**: raw symbol occurrences,
resolved references/calls, SimHash fingerprints, scope/import bindings, and per-symbol source
columns; new CLI verbs, seven MCP tools (one listed by default), dashboard endpoints and an
Architecture view expose them. Semantic search is now the default: install enables it and fetches the pinned model on a
terminal, while pipes stay network-free and every command degrades to lexical. The
`embed --fetch-model` and `search --mode` flags are removed in favor of `deepindex semantic
setup` and hybrid-by-default search. No-change git sync and incremental builds are
substantially faster. Also ships the post-0.3.4 fixes (#3–#17), the pre-release backlog items
(#23), and the Claude Code hook corrections (#25) recorded below.

### Recall uses semantic candidates

- `deepindex_recall` now ranks symbols and files from the hybrid (vector + FTS + file) search when
  vectors are ready, then fills in lexically. With no model, a disabled semantic layer or an
  embedder failure it returns the previous lexical answer unchanged.
- New `includeCode` option keeps verbatim line-numbered source under a tight budget (sections drop
  symbols before source), for "show me the code" requests.

### Performance — large-repository indexing

- The parser no longer leaks tree-sitter trees, marshals `node.text` for every node in the binding
  collector, or walks `node.parent` once per identifier in binding predicates; receiver-type
  lookups are cached per body/parameter list instead of rescanning them per occurrence.
  `apps/web/src/components/FileViewer.tsx` (872 KB) drops from 50.4 s to 6.6 s and
  `apps/daemon/src/server.ts` (825 KB) from 27.8 s to 2.2 s.
- Fingerprint bodies are capped at 8 KB, so a minified single-line bundle cannot be tokenized once
  per symbol.
- A full build streams: parse one file, write it, release it, then prune undeclared references,
  instead of holding every parse result and file body until the end. Peak RSS on a 2,429-file app
  falls from 2.5 GB to 1.89 GB.
- The git walker batches commit detail through two `git diff-tree --stdin` calls instead of three
  subprocesses per commit: 3,860 commits drop from 325 s to 19.4 s with identical entity and
  backlink counts.
- `[index] max_file_bytes` defaults to 2 MiB; larger files keep a row but are not parsed, and the
  skipped paths are printed. Raise it in `.deepindex.toml` for legacy repositories with large
  hand-written files.

The full open-design repository (13,557 walked files) now indexes end to end in 19.4 minutes at
3.35 GB peak, where it previously did not finish. Recorded in
`docs/release/0.4.0-real-project-validation.md`.

### Added — reference graph and code intelligence

- **Schema v8–v10** add `symbol_refs` (one row per identifier occurrence: kind, span,
  enclosing symbol, receiver, resolved target, confidence), `symbol_fingerprints` (64-bit
  SimHash + token count, never source bodies), `files.checked_at`, and a unique index on
  `(from_symbol_id, to_symbol_id, kind)` (v8); `local_bindings`/`import_bindings` for
  scope-aware shadowing and namespace aliases (v9); and `symbols.start_col`/`end_col` so
  containment is exact for one-line and same-line sibling declarations (v10). Each migration
  is gated on `user_version`; an older store is marked stale and re-parses once on the next
  build, so **`--rebuild` is not required**; the store self-heals.
- **Reference/call extraction** reuses `LANGUAGE_CONFIGS`: call, construction, inheritance and
  identifier occurrences are collected per file (calls regardless of the current name set),
  declaration names and import subtrees excluded, 20,000 refs/file cap. Methods are captured
  (TS/JS, Go, and where a grammar exposes them), so member calls can resolve.
- **Deterministic resolution** labels every link `exact` (same file / resolved import),
  `heuristic` (unique global or receiver-typed method), or `unresolved` (never guessed).
  Resolved call-like refs also populate `edges` kinds `calls`/`extends`/`implements`; existing
  BFS consumers keep import-only defaults.
- **CLI** — `find`, `usages`, `callers`, `callees`, `impact`, `explain`, `history`, `analyze
  <dead-code|cycles|hotspots|architecture|similar>`; shared target grammar (id, `#id`,
  `path:name`, `path#name`, bare name, `Class.method`), `--json`/text, paged output where
  applicable, exit `2` for no index / unknown or ambiguous target / invalid option.
- **MCP** — six new read-only tools (`find_symbol`, `find_usages`, `call_graph`, `impact`,
  `explain_symbol`, `symbol_history`), bringing the server to **13** read-only tools. Results
  are bounded; the paged tools return `total`/`omitted`, and handlers may sync index metadata
  on read.
- **Dashboard** — `/api/symbols/search`, `/api/symbol`, `/api/impact`, `/api/history`,
  `/api/architecture`, `/api/hotspots`; a symbol detail panel opened from Search (usages,
  callers/callees, impact, timeline), and an Architecture view (entry points, module rollups,
  cycles, hotspots).
- **Analysis** — impact/blast radius, affected tests, dead exports, import cycles (Tarjan SCC),
  hotspots (`fanIn × complexity × (1 + churn)`), architecture (two-segment module key),
  co-change, similar symbols. `Page.omitted` is `total − items.length` (includes rows before
  `offset`).
- **History** — `git log -L` over the indexed span only while the file hash matches `HEAD` and
  the repo is not shallow. The indexed path is rebased from the repo root onto the git top
  level, so a store built from a subdirectory still matches; when the digest differs only
  because of a clean filter (`autocrlf` stores LF in the blob but the checkout is CRLF), the
  file counts as matching if `git diff --quiet HEAD -- <path>` reports it clean and the stored
  hash still matches the on-disk bytes. A genuine hash mismatch for that file (dirty edit,
  index behind HEAD, moved symbol) or a shallow/non-git repo degrades to indexed file-level
  history with `confidence: 'file-level'`. `authors`/`firstSeen`/`lastChanged` describe the
  full known history. `explain` asks for 10 commits by default; the history verb defaults to 50.
- **Indexed root** — the store records the absolute repository root (`metadata.repo_root`) at
  build time, so `history`, `explain`, `retrieve`, `search`, the MCP symbol tools, and the
  dashboard `/api/history` endpoint work from any working directory; older stores fall back to cwd.
- **Explain** — fixed section order, history on by default, snippets off by default. Budget is
  `chars / 4`, default 4,000, hard cap 20,000; the mandatory skeleton is measured first and may
  exceed a tiny budget; `usedTokens` is the real serialized cost and `dropped` records
  per-section cuts.
- **Pruning guard** — a zero-file walk is refused, and a walk that would remove more than 75%
  of a store with at least 20 files is refused with a warning.
- **Public API** — `src/index.ts` exports the query, analysis, history, and explain surface and
  its types. `tests/cross-surface.test.ts` proves CLI, MCP, dashboard, and library agreement.

### Added — task-scoped recall surface, advisory gate and Claude Code plugin

**MCP surface.** `deepindex_recall` is now the single tool listed by default: one call returns
matched symbols with verbatim line-numbered source, the call paths between them, blast radius
and affected tests, and the decisions, bug fixes, patterns and requirements tied to them. The
previous tool set remains available with `DEEPINDEX_MCP_TOOLS=all`; a comma-separated list
restores the named tools from that menu (the `deepindex_recall` entry point stays listed). The 14-tool `tools/list` payload costs about 2,163 tokens; the
default one-tool payload about 259 (measured with `scripts/measure-recall.ts`'s
`tokenCost` over the SDK's `listTools()` at this tree: 1,904 tokens, -88.0%, per request).

**Claude Code gate.** A `PreToolUse` hook now adds a one-line note when a Grep, Glob or
grep-like Bash call (`grep`, `rg`, `find`, `fd`) could have been answered by
`deepindex_recall`. It emits `hookSpecificOutput.additionalContext` only, exits 0 on every
path, and never sets `permissionDecision`, so a stale or empty index cannot block a tool. It is
silent without a store or below `health.repair_below`, and nudges once per session and
normalized query. Disable with `DEEPINDEX_GATE=off`.

**Hook cleanup.** The per-tool-call `PostToolUse` hook no longer ships: it spawned an npx process
on every tool call and its log had no reader. The module stays in the tree, unwired, for one
release. `UserPromptSubmit` now emits a single freshness and health line
(`deepindex: index <age>, health <n>, recall available`) instead of a file pointer list.

**Claude Code plugin.** `claude plugin marketplace add TasosTilsi/deepindex` then
`claude plugin install deepindex@deepindex` installs the same pinned MCP server, the surviving
hooks, and a skill that says to call `deepindex_recall` before the first search. `deepindex
install` continues to cover Codex, OpenCode and DeepSeek Harness, which stay skill-only.

**Measured.** The arm-against-arm run on three local repositories is recorded in
`docs/release/0.4.0-recall-measurement.md`.

### Breaking changes — semantic default-on and the streamlined CLI

Semantic search is now the default experience, and the bootstrap/mode flags were collapsed.
A migration table:

| Removed / changed in 0.4.0 | Replacement |
|---|---|
| `[semantic] enabled = false` as the scaffold default | `enabled = true`; opt out with `deepindex install --no-semantic` or `deepindex semantic off` |
| `deepindex embed --fetch-model` | `deepindex semantic setup [--model minilm\|bge] [--model-path <dir>]` (and `deepindex install` on a TTY) |
| `deepindex search q --semantic` | `deepindex search q` — hybrid by default, lexical fallback |
| `deepindex search q --mode lexical` | `deepindex search q --lexical` |
| `deepindex search q --mode hybrid` | `deepindex search q` |
| `deepindex search q --mode semantic` | removed (no replacement; hybrid is the default) |
| `search --json` returning a bare hits array | `{ mode, degraded, degraded_reason?, results }` |

New verbs: `deepindex semantic setup`, `semantic status [--json]`, `semantic on`, `semantic off`.
MCP `semantic_search` keeps `mode` and adds `degraded` / `degraded_reason`; degradation is a
successful result, not `isError`. Network surface is now exactly two commands: `install` (TTY,
unless `--no-semantic`) and `semantic setup`, both pinned to the model revision plus its tree
listing. `index`, `search`, `status`, MCP, the dashboard and hooks never fetch; failures warn
once and degrade to the lexical path. Exit codes: `semantic setup` 2 usage/config, 1
fetch/verify/load/embed; `semantic status` always 0; `install` 0 even when semantic degraded.

### Changed — sanctioned meaning changes in 0.4.0

- `health.dimensions.freshness` reads `files.checked_at` (share checked within 24h; empty
  store = `1.0`) instead of `parsed_at` with a `0.5` fallback.
- Derived git relationships are capped at 200 per file, so very large histories write fewer
  `relates_to`/`fixes` rows.
- Method symbols are captured, so symbol counts, retrieve seeds, dashboard counts, and call
  edges rise.

Everything else — `retrieve` ranking, search outputs, existing MCP tools, existing dashboard
endpoints — stays backward compatible. New fields and surfaces are additive.

### Fixed

- **The import graph was wrong for most real repositories.** Two independent defects:
  - Every non-relative specifier — `node:` builtins, npm packages, workspace aliases — was
    stored as a broken import, because `resolveImport` returned null for anything not
    starting with `.`. On this repository that flagged **456 of 482 imports (94.6%)** and
    pinned `consistency` at 0.054. Externals are now an explicit, indexed classification
    (`imports.external`), and the consistency dimension is computed over in-repo imports
    only, so external mass can neither dilute the ratio nor hide a genuine break. (#8)
  - Relative imports written with the **emitted** extension never resolved:
    `import { db } from './db.js'` against a `db.ts` on disk, which is what TypeScript's
    NodeNext convention prescribes and what this repository itself uses. 213 of 239
    in-repo imports were false negatives. Together with the classification fix, the same
    repository went from **485 unresolved imports to 1** — the one remaining being the
    deliberate broken import in the test fixture — with `consistency` 0.0509 → **0.9959**
    and the health score 42 → **80**. (#16)
- **`consistency` and, with it, the graph were empty for Java.** Java contributed no import
  rows at all (the extractor matched only the JS/TS `import_statement` node), and no Java
  symbol was ever marked `exported`, so even a resolved import could not become an edge.
  Both landed together on purpose: extraction alone made Java scores *worse* (60 → 53),
  and resolution alone still produced zero edges. A Maven-layout fixture now reports
  `consistency` 1.0000 with real edges, and no `pom.xml` parsing was needed — a Java source
  names its own FQN. (#5, #13)
- **The health report looked complete when it was not.** The issue list was capped at 100
  with nothing in the payload to say so — on this repository that hid 356 of 456 rows — and
  the repair LLM prompt embedded the truncated list twice. `HealthReport` now carries
  `issuesTotal`, `issuesTruncated` and `issueSummary` (the ten most frequent groups over the
  full set), and `deepindex health --issues-limit/--issues-offset` pages the list. (#9)
- **The signal contract could not be used as documented.** `recordSignal` enforces values
  in `[0,1]`, so the `_total` keys were presence flags whose values were ignored; requiring
  them made a lone `tests_pass` raise `confidence` while leaving `coverage` at its neutral.
  The reader now consumes the value directly, `_total` stays accepted and ignored, and
  `coverage_lines` — written by tests, read by nothing — is documented as outside the score
  rather than silently inert. (#12)
- **The checksum verification added in 0.3.4 never verified anything.** It hashed
  `<cacheDir>/<model>/<path>` while a revision-pinned fetch stores files under
  `<cacheDir>/<model>/<revision>/<path>`, so every candidate was skipped and the marker
  recorded `verified: []`. Fixed, and a mismatch between the tree listing and what is on
  disk is now reported instead of passing quietly. (#14)
- **A merge commit with a lowercase subject lost its data.** The walker skipped merges by
  matching the subject against `Merge `; `git merge -m "..."` does not produce that, so the
  commit's two parents were handed to `git diff` as a single argument and the run failed with
  `fatal: ambiguous argument '<p1> <p2>'` — on stderr, exit code 0, with the commit's files,
  entities and backlinks silently dropped. The diff is now taken against the first parent,
  which is what the code always claimed to do. (#3)
- **`check-req-coverage` printed a literal `\n`**, `docs/DESIGN.md` listed a verb group that
  does not exist and the wrong MCP tool count, and `docs/adr/README.md` was missing its
  ADR-0010 row. (#15)
- **`analyze similar` returned the whole repository.** `symbol_fingerprints` replaced every
  identifier with the literal token `I` before hashing, so any identifier-majority body — which
  is every real function — voted exactly `fnv1a64('I')`. On a 4,775-symbol index only **178
  hashes were distinct (3.7%)**, a 3,673-token function and a 3-token symbol shared one hash,
  and `similarSymbols` returned **4,772 of 4,775 symbols at similarity 1.0**. Identifiers are
  now canonicalized by order of first appearance and the fingerprint is a SimHash over
  **4-gram shingles** of that stream: rename invariance (the documented contract) is preserved
  exactly, order now counts, and the same index measures **51.4% distinct hashes** with
  `analyze similar buildGraph` returning **11** structurally close symbols instead of 4,772.
  Schema **v11**, because the stored hashes changed meaning; the bump forces the one-time
  re-parse, so no `--rebuild` is needed.
- **`history` reported `exact` history through an uncommitted edit.** The gate returned true as
  soon as the `HEAD:<path>` blob matched the stored hash, and only consulted the working tree
  when that comparison had already failed — so editing a line inside the indexed span, the case
  `docs/USAGE.md` lists as a file-level trigger, still produced `confidence: 'exact'` rows. The
  working tree is now checked first, and a dirty file degrades to file-level history.
- **`index` claimed the git layer was skipped when it was not.** The warning keyed on
  `existsSync(<repo>/.git)`, which is false for a subdirectory of a repository — a monorepo
  package, or `fixtures/sample-repo` inside this repository — so indexing those paths announced
  "not a git repository — knowledge-graph layer skipped" and then wrote the git entities anyway
  (217 rows on the fixture). The check is now `git rev-parse --is-inside-work-tree`, and the
  helper that reports git failure by returning `''` no longer leaks git's own
  `fatal: not a git repository` onto stderr, which used to appear twice per non-git index and
  once more inside hook output.

### Added

- **`deepindex signal`** — the CLI surface the health score was missing. `recordSignal` had
  no caller outside tests, so `coverage` and `confidence` sat on their neutral fallbacks and
  the score was capped at exactly 80, the default `repair_below`, which in turn made
  `sessionStart` run the repair pipeline on repositories that were fine. Accepts
  `key=value` pairs (counts or ratios), `--reset`, and `--from-vitest`, `--from-eslint`,
  `--from-junit` (a file or a directory — one parser covers surefire, pytest, Gradle,
  dotnet and cargo-nextest). A numerator is divided by its denominator and the partner key
  is written as the sentinel `1.0`, so an older reader gets the same answer. (#4)
- **Offline / air-gapped semantic search.** `[semantic] model_path` (and
  `DEEPINDEX_MODEL_PATH`, which wins) points the embedder at a local HuggingFace /
  `optimum-cli export onnx` directory; `--fetch-model` then skips the download entirely.
  Every load path now forbids remote fetches, so a partially populated cache can no longer
  fall through to a silent download — which the code had always claimed it never did. (#6)
- **`deepindex requirements import <file> --format jira|github|deepindex`** with
  `--dry-run` and `--json`. Adapts a tracker export offline, and `get_entity("PROJ-123")`
  now answers with the requirement, its atomic statements, the symbols linked through `@req`
  annotations and the commits that cite it — derived as a query rather than stored, so it
  cannot go stale. (#7)
- **Configurable index ignores.** One shared ignore set for the symbol graph and the markdown
  corpus, with the regenerable toolchain caches (`.nx`, `.turbo`, `.output`, `.gradle`,
  `.idea`, `tmp`) covered by default and `[index] ignore = [...]` per repository. On the
  ai-ready-nx-workspace integration this dropped 24 files of cache and scratch noise from the
  index. (#10)
- **`SCHEMA_V7`** moves the requirements tables into the shared schema. They were created only
  by the requirements verbs, so a database that never ran one had no such table and any other
  surface touching requirements would have failed with "no such table". (#15)
- A test suite for the release workflow, which had none — see below. (#11)

### Added

- **`deepindex install` now onboards the repository**, not just the harness: it creates
  `.deepindex.toml`, adds the index artifact to `.gitignore`, adds the `di:*` npm scripts
  pinned to the same `npx -y deepindex@<version>` the wiring uses, backs up every file it may
  rewrite into `.deepindex-backup/<timestamp>/`, and indexes the repository with a health
  reading before returning. `--dry-run` reports all of it and writes nothing; `--no-index` and
  `--no-scripts` opt out of parts; `--guidance` appends a retrieval nudge once, off by
  default. This replaces the separate bootstrap shell script, whose pnpm allowlist had
  silently stopped working because it wrote to `package.json#pnpm`, a location pnpm 10 and
  later no longer read. (#19)
- **A refusal you can rely on:** an unparseable `.claude/settings.json` stops install with
  exit 1 and writes nothing at all, instead of replacing the file with one holding only
  deepindex's hooks. When the four hook events already exist they are named on stderr before
  being replaced. (#19)

### Added

- **C# is extracted and resolved**, through the same in-tree map as Java, Kotlin and Scala, since a
  `using` names a namespace. The map reads `namespace` where the others read `package`, and it now
  records every namespace *prefix* it knows, because a project need not declare its parent namespaces
  in files of their own — `using App.Gone;` is inside the project when `App` is a prefix of something
  here, and calling it external hid a dangling reference. (#20)
- **Swift, PHP and Elixir are extracted and resolved** — the last languages whose imports can name a
  file here. A Swift import names a module, linked to the first file of its `Sources/<Module>/`
  target directory; a PHP `require`/`include` resolves relative to the working directory then the
  file and stays external when unresolvable (`include_path` may hold it), while the
  `__DIR__ . '/x.php'` concatenation form produces no row; an Elixir `alias`/`import` is mapped by
  convention to `lib/my_app/accounts/user.ex`. (#20)
- **Kotlin and Scala are extracted and resolved** through the same in-tree map Java uses — they
  spell imports the same way (a package declaration plus a dotted path), so the map is now shared
  rather than copied, and named for what it does (`package-resolve.ts`). The differences the map had
  to learn: their `package` lines carry no semicolon, their file stems are not `.java`, and Scala
  writes `_` where Java writes `*` while `import a.b.{C, D}` reads down to the package `a.b` — a bare
  path that names a package now resolves to that package. (#20)
- **Go, Lua, Bash and Dart are extracted and resolved.** A Go import names a *package directory*, so
  the module path is read from `go.mod` and the package links to its first file in path order — a
  deliberate directory-level approximation, since the graph is file-to-file and a package is several
  files. A miss inside the module is broken; the standard library and other modules stay external.
  Lua's `require('mod.sub')` maps onto `mod/sub.lua`, Bash's `source ./x.sh` resolves relative to the
  working directory then to the script (a miss is broken — the path is explicit), and Dart's
  `import 'src/x.dart'` resolves relative to the file while `package:` URIs are not extracted. Go
  exports what it capitalises and Dart hides what it prefixes with `_`, so visibility is now read
  from the name where the language says so. (#20)
- **Ruby and the C family are extracted and resolved.** `require_relative 'helper'` is relative to
  the file, so it resolves (normalised to `./helper`) and a miss is broken; a bare `require 'json'`
  stays an external row, like `import express` does. A quoted `#include "local.h"` is looked for
  next to the file, at the repository root, then under `include/`, and an unresolved one stays
  **external rather than broken** — reporting it broken would fill the health report with false
  positives for every header that lives behind a `-I` directory. Angle-bracket includes are system
  headers and produce no row. Ruby symbols report `exported` (no visibility keyword), and C symbols
  report it unless `static` makes them file-local. (#20)
- **Rust imports are extracted and resolved.** `use` and `mod` declarations produced no rows, so
  no edge could exist whatever the export flag said. A path is resolved the Rust way: `crate::` is
  the crate root (`src/`), `self::` the current module's directory, `super::` its parent, and the
  file to link is the **longest module prefix** of the path — `use self::local::Thing;` links
  `local.rs`, because the last segment names an item inside the module. `mod helpers;` is itself a
  file reference. A path that fails from an in-crate root is broken; `::serde::Serialize` and a bare
  external crate stay external. Rust also needs the **inverse** visibility rule — `pub` marks what
  is importable, so the absence of a modifier means private, where Java's `private` marks the
  opposite side. (#20)
- **Python imports are extracted and resolved.** Python produced no import rows at all: the
  extractor read the JS/TS `import_statement` `source` field and Java's `import_declaration`, and
  Python's imports are neither — `import a.b, c.d` carries one `dotted_name` per module, and
  `from .mod import x` is an `import_from_statement` whose `module_name` field is a
  `relative_import`. A specifier is now resolved as a package path: `import pkg.mod` against the
  repository root and a `src/` layout, `from ..pkg import x` by climbing one package per leading dot
  from the module's own package. A relative miss is broken; `import os` stays external. Python
  symbols also report `exported`, since the language has no visibility keyword. (#20)


- **A warning count can no longer change the lint signal.** `signal --from-eslint` mapped ESLint
  to `errors / (errors + warnings)`, which the reader turns into `lint_factor = 1 - value`. One
  error with no warnings therefore stored 1.0 and drove `coverage` to zero, while the *same* error
  beside ninety-nine warnings stored 0.01 — a dirtier report scoring better, saturating for any
  error-only run, and firing auto-repair on repositories that were fine. It now stores the share
  of linted files that reported at least one error: bounded, proportional, and independent of how
  many warnings surround the failure. `parseEslintJson` exposes that count as `filesWithErrors`.
  Found by the pre-release review, not by the suite — which had pinned the wrong value. (#4)

- `deepindex install` and the harness wiring are unchanged; the release workflow is not.
  The tag-triggered workflow could not fail: it published twice and ended in `true`, and its
  registry gate grepped for the literal `"0.3.4"`, which is true forever once shipped. It also
  requested `contents: read`, so `gh release create` would have been refused with a 403 even
  after a good publish. There is now one real publish that is allowed to fail the job, the
  OIDC diagnostics run only on failure, and the gate names the version being released. (#11)
- **Upgrade note: run `deepindex index . --rebuild` once.** The classification is written when
  a file is parsed and the incremental indexer skips unchanged files, so an existing index
  keeps its old readings — an incremental re-index left 310 imports unresolved where a full
  rebuild left 1.
- `consistency` reads 0.5 (neutral) for a repository whose only imports are external, since
  there is nothing internal to resolve. That is a deliberate reading, not a defect: the
  previous behaviour was 0.0 for such a repository, and 0.99 in the presence of a hundred
  external imports and one genuine break.

### Out of scope for 0.4.0

These were considered and are not in this release; the review backlog that *was* deferred is
closed in 0.4.0 (see "Post-review backlog closed in 0.4.0" below and
`docs/release/0.4.0-review-backlog.md`):

- A live Jira/GitHub requirements pull with its credential model. Requirements sync from a
  committed export is supported; the network pull is not.
- A `--from-playwright` signal parser. `signal` accepts vitest, eslint and junit reports.
- Linear and Azure DevOps requirements adapters.
- Workspace path aliases beyond the shipped Java/Maven, TypeScript and Go resolution.

### Post-review backlog closed in 0.4.0

- **Deleted `hook post-tool-use`**, its `--tool` option, the module and its barrel export. The
  design spec had retired it for one release; it is gone now. The installer still strips a
  legacy `PostToolUse` entry from settings written by older versions.
- **`sql-parser-cst` dependency removed.** Measured over 18 real statements, the CST path added
  only quoted identifiers (CREATE/INSERT/DELETE) and `UPDATE ONLY`; the regex path now covers
  all five (`QUOTED_TABLE_PATTERNS`), a re-run adds nothing, so the dependency and its walk are
  gone.
- **Containers are indexed:** TypeScript `namespace`/`module` (`N.f` resolves) and class
  expressions; `Class.method` now rejects a method owned by any nested symbol, which closes
  nested types, class expressions and Java anonymous classes.
- **`commits.message` is sanitized at storage**, so `/api/commits` cannot serve what the entity
  path already redacts.
- **Dead public kinds removed** (`ReferenceKind 'decorator'`, `CycleReport.kind: 'call'`), and
  three zero-reference exports (`McpServeOptions`, `AtomicRequirement`, `DEFAULT_MODEL_KEY`).
- **`SymbolDef.startCol`/`endCol` are required**; the four hand-rolled TOML section readers
  collapse into `src/toml.ts`; `withProject` uses `URL`/`URLSearchParams`; the five inline
  numeric option parsers in `src/cli.ts` route through `parseOptionOrError`; `BuildOptions`
  gains a `parsePool` test seam with a worker-crash test.

### Review fixes before release

- **Security.** Every git invocation pins `-c core.fsmonitor=`: a repository-configured
  `core.fsmonitor` ran arbitrary commands when it was merely indexed (`git ls-files` refreshes
  the index). The git-based default walk now skips a committed symlink with `lstatSync`, so
  `ln -s ../../outside.ts src/leak.ts` is no longer read, hashed or parsed. `retrieve` reads
  summaries through `readTextWithin`, closing the same escape for a shipped `.deepindex.db`.
  `serve` caps a POST body at 1 MiB (413), refuses an `Origin: null` request, no longer
  returns the store path in a 500, and clamps `topK`; every dashboard list endpoint is capped
  by `MAX_LIMIT`. A repository-supplied `[semantic] model_path` is never loaded by an ambient
  path (`index` auto-embed, the session-start hook, `install`, `search`): only an explicit
  `embed`/`semantic setup` or `DEEPINDEX_MODEL_PATH` authorizes it. The dashboard has no
  authentication, so `--allow-remote` is gone and every non-loopback bind is refused, in the
  container too (host networking, bare `::1` accepted). Commit messages are sanitized like
  diffs before they are stored - in the entity name and content the FTS index reads, and in the
  LLM prompt - and every history read passes `--no-textconv`, because `git log -p` ran a
  repository-configured `diff.<driver>.textconv`. `[index] max_file_bytes` is ceilinged at
  64 MiB, and the import-edge pass caps exports per target.
- **Confidence.** Same-file resolution keeps a nested declaration as a candidate only inside its
  own lexical scope, so a call outside a block no longer claims the local `const` `exact`; a
  named-import proof requires a module-level symbol (Java static imports keep their member
  exception); Python unpacking and walrus targets are bindings, not references to the module
  function of the same name; Java lambda parameters bind. Declarations nested in an exported
  function body are indexed, and `const`-declared functions carry a real complexity so they can
  reach hotspots.
- **Incremental builds.** A newly added file re-parses the unchanged importers whose unresolved
  import it now satisfies; the reference sweep writes each file in one transaction and withdraws
  its completion marker first; a vanished file is skipped instead of aborting the index; the
  build lock is stolen only when its pid is gone; cycle detection is iterative, so a 4,200-file
  import chain reports instead of throwing.
- **Performance.** Direct-member and function-local membership are computed once per file with a
  span-ordered pass instead of a `list.some` per pair. Measured with the review's own probe: one
  8k-symbol file `resolveReferences` 15.39 s -> 18 ms; 200 classes x 40 methods 19.38 s -> 172 ms.
- **Docs.** The health `coverage` claim (a tests-only CI does not cap the score at 80), the
  `--rebuild` root-reset effect, the dashboard view count, the read-only wording for
  `explain`/`history`, the prune threshold in ADR 0011 and the `tools/list` measurement
  (259 / 2,163 tokens, -88.0%) now match the code.

## [0.3.5] — 2026-10-15

Health-score correctness, import coverage, and install onboarding. This line also carries the
security fixes the pre-release review found before tagging.

### Fixed

- External specifiers (`node:` builtins, package ids, workspace aliases) no longer count as
  broken imports; `imports.external` records the classification and consistency is computed
  over in-repo imports only. (#8)
- `health` reports the true issue total and pages the list; the signal contract stores the
  ratio it documents. (#9, #12)
- Relative imports written with the emitted `.js`/`.mts`/`.cts` extension resolve to their
  TypeScript source. The walk has one shared ignore set with default-covered toolchain caches
  plus `[index] ignore`. (#10, #16)
- `git-index` diffs a merge commit against its first parent instead of passing two SHAs as one
  argument. (#3)
- The release workflow can fail a bad publish, gates on the version being released, and can
  write the GitHub release. (#11)

### Added

- Import extraction and in-tree resolution for 18 languages, including Java, Python, Rust,
  Ruby, C/C++, Go, Kotlin, Scala, Swift, PHP, Elixir, C#, Lua, Bash and Dart. (#5, #13, #20)
- `deepindex signal` feeds test and lint results into the health score. (#4)
- Offline `model_path` support and working checksum verification; no load path touches the
  network. (#6, #14)
- Offline requirements import and derived ticket-to-commit links; the requirements tables move
  into the shared schema. (#7, #15)
- `deepindex install` onboards a repository in one command (config, gitignore, scripts, harness
  wiring, optional instructions-file entry, first index), retiring the bootstrap shell script.
  A refused harness write exits non-zero. (#19)

### Security

- All directory walks skip symbolic links, so a repository cannot index or retrieve files
  outside itself, and a symlink cycle cannot explode the walk. (#24)
- `npm pack` ships only `.tree-sitter/*.wasm`, not agent-session state from the working tree.
- `serve` ships only the bundled dashboard and refuses a foreign `Host`/`Origin` and a
  non-JSON POST; installers back up and refuse an unparseable harness config and a symlinked
  target. (#24)

### Documentation

- The CHANGELOG (Keep a Changelog) and upgrade notes ship in the npm tarball.

## [0.3.4] — 2026-09-12

The integration release: everything found while wiring deepindex into
[ai-ready-nx-workspace](https://github.com/codeaiforge/ai-ready-nx-workspace), closed
test-first (`docs/ISSUES.md`, DI-01…DI-09 and N-01).

### Fixed

- DI-01 — `@huggingface/transformers` ships as an `optionalDependency`, so pinned-`npx`
  consumers get the vector layer by default.
- DI-02 — Java `record` and `enum` declarations are captured as symbols.
- DI-04 — sha256 verification of fetched LFS weights against the HuggingFace tree listing.
  *(Later found not to be in force: the verification hashed the wrong cache level. Fixed in
  0.3.5 — see #14.)*
- DI-05 — the installer pins `npx -y deepindex@<version>` across all four harness targets
  instead of writing a bare `deepindex`.
- DI-06 — MCP tool handlers run an incremental git-sync before answering, so a long-lived
  server does not serve a stale knowledge graph.
- DI-08 — retrieval seeds from file paths as well as symbols, and probes light plural
  variants, so symbol-free files and near-miss terms are reachable.

### Added

- DI-03 — the embedding model revision is pinned per release and recorded in the cache
  marker; a drift is reported on load rather than silently differing between machines.
- DI-07 — documented exit codes and preconditions, and a loud warning when `index` runs
  outside a git repository.

### Documentation

- DI-09 — USAGE and README explain that `retrieve` matches file paths *and* symbol names,
  and advise phrasing a query as a concept plus a likely identifier.

## [0.3.3] — 2026-09-10

### Fixed

- The `npx` one-shot entry point read as "did nothing": a bare invocation printed help to
  stderr and exited 1, `--version` reported a stale literal, and a long first parse looked
  like a hang. Help now goes to stdout with exit 0, the version is read from `package.json`,
  and long-running verbs emit liveness on stdout. (#2)

## [0.3.2] — 2026-09-10

### Added

- `sessionStart` runs a deterministic auto-repair (rebuild, cache invalidation, git-history
  probe) when the stored health score is below `repair_below`; the LLM stage stays manual.

## [0.3.1] — 2026-09-10

### Added

- An npm-publishable package layout, with the dashboard bundled so a global or `npx`
  install serves the UI without a checkout.

## [0.3.0] — 2026-09-09

### Added

- Semantic retrieval: local embeddings, a `sqlite-vec` KNN store, and hybrid search that
  fuses FTS5 entities, vector neighbours and file hits with reciprocal rank fusion.
- Local-only inference with an explicit `--fetch-model` opt-in as the single network path,
  and a lexical fallback whenever the vector layer is unavailable.

[Unreleased]: https://github.com/TasosTilsi/deepindex/compare/v0.4.0...HEAD
[0.4.0]: https://github.com/TasosTilsi/deepindex/compare/v0.3.5...v0.4.0
[0.3.5]: https://github.com/TasosTilsi/deepindex/compare/v0.3.4...v0.3.5
[0.3.4]: https://github.com/TasosTilsi/deepindex/compare/v0.3.3...v0.3.4
[0.3.3]: https://github.com/TasosTilsi/deepindex/compare/v0.3.2...v0.3.3
[0.3.2]: https://github.com/TasosTilsi/deepindex/compare/v0.3.1...v0.3.2
[0.3.1]: https://github.com/TasosTilsi/deepindex/compare/v0.3.0...v0.3.1
[0.3.0]: https://github.com/TasosTilsi/deepindex/releases/tag/v0.3.0
