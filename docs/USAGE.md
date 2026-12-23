# DeepIndex Usage

## Installation

```bash
npm install -g deepindex
# or
pnpm add -g deepindex
```

The `deepindex` binary is the CLI. It reads/writes a single SQLite database (default `.deepindex.db` in the current directory).

## Upgrading

**0.4.0 (schema v12) needs no manual rebuild.** Opening an older store marks it stale, and
the next build re-parses every file once so raw reference occurrences, symbol column spans,
fingerprints and lexical binding scopes exist. The same build then resolves them; later builds
are incremental again. Each schema step is gated on the stored `user_version` (v8 reference
tables, v9 scope/import bindings, v10 symbol `start_col`/`end_col`, v11 fingerprinted shingles,
v12 binding scope spans), so a v6 or v9 store takes only the migrations it still needs.
`deepindex index . --rebuild` remains an optional escape hatch, not an upgrade step:

```bash
deepindex index .
```

Sanctioned meaning changes in 0.4.0 (each documented and tested):

- `health.dimensions.freshness` now reads `files.checked_at` — the share of indexed files
  checked within the last 24h. An empty store scores `1.0` (previously `parsed_at` with a `0.5`
  fallback).
- Derived git relationships are capped at **200 per file**, so very large histories write fewer
  `relates_to`/`fixes` rows.
- **Method symbols are now captured** (TypeScript/JavaScript, Go, and where a grammar exposes
  them), so symbol counts, retrieve seeds, dashboard counts, and call edges rise.

Existing `retrieve`, `search` text output, MCP, and dashboard shapes stay backward compatible;
new fields are additive. The 0.4.0 semantic CLI intentionally breaks three flags and the search
JSON shape — see [Semantic mode](#semantic-mode) and the CHANGELOG migration table.

One MCP change does break clients that call the old menu directly: **only `deepindex_recall` is
listed by default**. Nothing was removed — set `DEEPINDEX_MCP_TOOLS` to a comma-separated list
of the old tool names, or to `all`, to restore them (see [MCP Server](#mcp-server)).

The older note about import classification still applies if you jump from a pre-0.3.5 store:
that fix is also covered by the forced re-parse above, so no separate `--rebuild` is required.

## Indexing

```bash
# Index a repository (parse files, build the symbol/import graph)
deepindex index <repo>

# Force a full re-parse (bypass hash cache). Also resets a store that was built
# for a different root: use --db to keep both indexes.
deepindex index <repo> --rebuild
```

`deepindex index` walks the repo, parses supported files via tree-sitter, and populates the SQLite store. Re-running skips unchanged files (hash-based invalidation). **It also indexes git history** into the knowledge graph (entities + backlinks) in the same pass.

**Supported languages (32):** TypeScript, JavaScript, Python, Java, C, C++, Go, Rust, PHP, Ruby, C#, Swift, Kotlin, Scala, Bash, Dart, Lua, Elixir, Objective-C, HTML, CSS, JSON, YAML, Markdown, Vue, Svelte, Perl, R, Haskell, Clojure, Erlang, Zig.

## Code Intelligence

`deepindex index` also extracts raw symbol occurrences and resolves them into a reference/call
graph. The new verbs read that graph. Every verb is read-only with respect to the repository
and deterministic, uses the same symbol-target grammar, and accepts `--json` for machine output.
`explain` and `history` first run an incremental git sync into the local store, so they may
write to the index (never to the repository).

**Target grammar** (`<symbol>` below): a numeric id (`123` or `#123`), a path-qualified name
(`src/config.ts:parseConfig` or `src/config.ts#parseConfig`), a bare name, or `Class.method`.
A bare name with more than one definition is reported as **ambiguous with its candidates**;
no verb silently picks one.

| Verb | What it answers |
|------|-----------------|
| `deepindex find <query>` | Ranked symbol declarations matching a name/substring. |
| `deepindex usages <symbol>` | Resolved occurrences (path, line, column, kind, enclosing symbol, receiver, confidence). `--calls-only` keeps call/new/jsx occurrences. |
| `deepindex callers <symbol>` | Direct callers over the resolved call graph. |
| `deepindex callees <symbol>` | Direct callees over the resolved call graph. |
| `deepindex impact <symbol>` | Blast radius: direct/transitive callers, affected files and tests, breaking-change signal. `--depth` defaults to 3 (max 10). |
| `deepindex explain <symbol>` | One budgeted composite answer: definitions, usages, callers, callees, impact, risk, data-flow, requirements, and history. |
| `deepindex history <target>` | Symbol timeline plus linked decisions/bugs/patterns/requirements. `--path` treats the target as a file path. |
| `deepindex analyze <kind> [target]` | `dead-code`, `cycles`, `hotspots`, `architecture`, or `similar <symbol>`. |

```bash
deepindex find parseConfig --limit 5 --json
deepindex usages parseConfig --limit 20 --offset 0
deepindex callers parseConfig
deepindex impact parseConfig --depth 3
deepindex explain parseConfig --budget 4000 --json
deepindex explain parseConfig --no-history
deepindex history src/config.ts --path
deepindex analyze hotspots --limit 20
deepindex analyze architecture --json
deepindex analyze similar parseConfig
```

`callers`, `callees`, and the paged analysis kinds (`dead-code`, `hotspots`,
`similar`) return `Page<T>` (`total`/`items`/`omitted`; the library also pages
`testsFor`, `coChange`, and `fileHistory`). `usages --json` returns a
`SymbolContext` composite: `symbol`, `definitions`, `definitionsTotal`, `usages`
(a `Page`), `callers`, and `callees`; the text output prints only the usages page.
`find` returns a symbol array; `impact`, `history`, and `architecture` return
report objects; `analyze cycles` returns an array. `--limit`/`--offset` clamp to
the same bounded ranges as the library API.

`find --json` reports `startLine`/`endLine` as 0-based tree-sitter rows; usage and
reference `line` fields are 1-based. The dashboard renders 1-based lines for both.

Unpaged report arrays are bounded too. `impact.directCallers`, the flattened
`impact.transitiveCallers.byDepth`, `impact.affectedFiles`, `impact.affectedTests`, and
`symbolContext.definitions` hold at most **200** entries each, in deterministic order.
The true counts are always reported: `directCallersTotal`, `transitiveCallers.total`
(distinct callers reached within the depth cap) with `transitiveCallers.omitted` (symbols
dropped from `byDepth` by the cap), `affectedFilesTotal`, `affectedTestsTotal`, and
`definitionsTotal`.

### Confidence: no false certainty

Each resolved link is labelled:

- **`exact`** — same-file definition, a definition reached through a resolved import, or a
  namespace/module-qualified member (`import * as lib; lib.helper()`).
- **`heuristic`** — a unique global name, or a receiver-based method match. Plausible, not
  proven.
- **`unresolved`** — no safe target. Stored, but never returned as a caller. A
  receiver-typed access whose declared type or member is not uniquely identifiable stays
  `unresolved`; it is never bound to a same-named free function.

Callers/callees walk only resolved call/construction/inheritance occurrences. Languages with no
per-language call-node list use the shared `COMMON_CALL_NODES` fallback; unsupported constructs
and anything the fallback cannot match stay identifier occurrences or `unresolved` — never a
guessed call, and every retained link keeps its `exact`/`heuristic`/`unresolved` label. Methods
are captured where the grammar exposes them, so member calls can resolve. `impact` reports the
weakest link in the chain and `explain` reports the weakest confidence across all evidence it
returned.

### Explain budgets

`explain` approximates tokens as `chars / 4`. The default budget is **4,000** and the hard cap
is **20,000**; values below the default are honoured (`0` reduces every optional section to its
skeleton). Sections are always emitted in a fixed order; paged sections (usages, callers,
callees) report `total`/`omitted`, while array sections (definitions, impact callers/files/
tests) are capped at 200 entries and report their capped length alongside the `*Total`
counts described above. `budget.usedTokens` is the real approximate cost of the serialized response
(excluding the `budget` field), `budget.dropped` records how many items each section lost, and
`budget.truncated` is true when any section was cut **or** when the mandatory skeleton alone is
over budget. `impact.transitiveCallers.omitted` is recomputed after budget trimming, so it
includes the symbols dropped by the token budget, not only those cut by the 200-entry cap.
Snippets are off by default and capped to three lines per hit. History is on by
default (10 commits); `--no-history` skips git entirely.

### History semantics

`history <symbol>` runs `git log -L` over the indexed symbol span only while the stored file
hash matches the blob at `HEAD:<path>` and the repository is not shallow. The indexed path is
rebased from the repo root onto the git top level, so a checkout indexed from a subdirectory
still matches. When the digest differs only because of a clean filter (for example `autocrlf`
stores LF in the blob but the checkout is CRLF), the file counts as matching if
`git diff --quiet HEAD -- <path>` reports it clean and the stored hash still matches the
on-disk bytes. Any genuine difference for **that file** (a dirty edit to it, an index behind
`HEAD`, a moved symbol), or a shallow/non-git repository, **degrades to file-level history**
from the indexed commit graph, and every row is labelled `confidence: 'file-level'`. Unrelated
dirty files do not affect span history.
It never throws and never claims `exact` for a span that no longer matches. `authors`,
`firstSeen`, and `lastChanged` describe the full known history, not just the returned page.
`explain` asks for 10 commits; the standalone `history` verb defaults to 50 (`--limit`, max 200).

The index records the repository root it was built from (`metadata.repo_root`). `history`,
`explain`, `retrieve`, `search`, the MCP symbol tools, and the dashboard `/api/history`
endpoint resolve project context from the store, so `--db` alone is enough from any working
directory. Stores built before this key fall back to the process cwd.

### Analysis semantics

- **Module key** — `crossModule` and `architecture.modules` group by the first **two** path
  segments (`.` for root files). This supersedes the earlier "first path segment" wording.
- **Breaking change** — computed from the symbol's export status and caller modules, without
  consulting confidence: `likely` = exported/public with at least one caller in a different
  module; `possible` = exported/public with only same-module callers, **or with no callers at
  all** (exported surface, though no observed call breaks); `unlikely` = unexported. Resolution
  confidence is reported separately (`impact.confidence`), not folded into this label.
- **Hotspots** — `score = fanIn × complexity × (1 + churn)`, ordered by score desc, then path/id.
- **Dead code** — exported symbols with no resolved incoming reference, whose file *is*
  imported by another file. Entry files (`main`, `index`, `cli`, `app`, `server`), route/handler
  conventions and files nothing imports are excluded. Dynamic/reflective usage is invisible and
  re-export-only barrels can cause false positives.
- **`Page.omitted`** — every matching row not on the returned page, including rows skipped by
  `offset`; it is `total − items.length`.
- **Similar symbols** — `similarity = 1 − hamming64(hashA, hashB) / 64`, default threshold 0.7.
  The fingerprint is a SimHash over 4-gram shingles of a canonicalized token stream
  (identifiers replaced by their order of first appearance, numbers by `L`), so it is
  order-sensitive and unchanged by a consistent rename. It measures **structure**, not intent:
  short bodies with the same shape (a one-line export, a single `db.prepare(...)` call) collide
  by design, so treat similarity 1.0 as "same shape", not "same code".
- **Co-change** — shared-commit count and support; needs at least 3 shared commits by default.

### Pruning guard

The repository walk is authoritative: deleted files are pruned (cascading symbols, imports,
refs, fingerprints). Two guards prevent a transient walk from wiping a store: a zero-file walk
is refused, and a walk that would remove more than **75% of a store with at least 20 files** is
refused with a warning. Small stores still prune normally.

## Git-History Knowledge Graph

```bash
# Walk full git history, extract typed entities (deterministic by default)
deepindex git-index <repo>

# Incrementally sync commits since the last index
deepindex git-sync <repo>

# Force a full reindex
deepindex git-sync <repo> --full

# Search the knowledge graph — hybrid by default when vectors are ready,
# lexical fallback otherwise; --lexical forces the lexical page
deepindex search "auth"
deepindex search "auth" --lexical
```

Entities are typed: `decision`, `bug_fix`, `pattern`, `tech_debt`, `concept`, `breaking_change`, `security_fix`, `workflow`. They have bidirectional backlinks with typed relationships (`fixes`, `implements`, `depends_on`, `relates_to`, `breaks`).

## Retrieval & Health

```bash
# Retrieve top-K files for a task (auto git-syncs first)
deepindex retrieve "how does auth work" --top-k 5

# Health report (JSON)
deepindex health <repo>

# Run the 4-stage repair pipeline
deepindex repair <repo>
```

`deepindex retrieve` and `deepindex search` run an **incremental git-sync** (from the last indexed commit) before querying, so entities are always current.

### The health score, and what moves it

`deepindex health <repo>` prints a JSON report:

```
score = round(100 * (0.3*freshness + 0.3*consistency + 0.2*coverage + 0.2*confidence))
```

| Dimension | Meaning | Neutral value |
| --- | --- | --- |
| `freshness` | share of indexed files **checked** in the last 24h (`files.checked_at`, written for every walked file on every build) | 1.0 for an empty store |
| `consistency` | resolved ÷ **in-repo** imports (external specifiers are not counted — they can never have a target here) | 0.5 with no internal imports |
| `coverage` | `tests_rate × lint_factor`, both from signals | neutral 0.5 when neither signal exists |
| `confidence` | `0.5 × importsResolvedRate + 0.5 × testsPassRate` | 0.5 |

The issue list is **paged, not capped silently**: the report always carries `issuesTotal` and `issuesTruncated` alongside the returned `issues` page, plus `issueSummary` (the ten most frequent `(type, message)` groups counted over the whole set) for consumers that cannot page.

```bash
deepindex health <repo> --issues-limit 50 --issues-offset 50
```

#### Feeding signals

`coverage` and `confidence` read four keys from the `health_signals` table. Values are **ratios in `[0,1]`**, not counts — `recordSignal()` rejects anything else:

| Key | Meaning |
| --- | --- |
| `tests_pass` | test pass rate, e.g. `148/150 → 0.9867` |
| `tests_total` | accepted for compatibility; **ignored** by the score (the value already is the ratio) |
| `lint_errors` | share of **linted files that reported at least one error**, e.g. `1 of 40 files → 0.025`. Not `errors / (errors + warnings)`: that made warnings improve the signal and saturated to 1.0 for any error-only run |
| `lint_total` | accepted for compatibility; ignored like `tests_total` |

`deepindex signal` is the supported way to feed them — it does the division for you:

```bash
# counts, straight from a CI step
deepindex signal tests_pass=148 tests_total=150

# or let it parse a report
deepindex signal --from-vitest test-results/vitest.json     # vitest --reporter=json
deepindex signal --from-eslint eslint-output.json           # eslint -f json
deepindex signal --from-junit target/surefire-reports/      # a file or a directory

# a ratio is accepted as-is when no denominator is given
deepindex signal lint_errors=0.05

# forget everything (back to the neutral fallbacks)
deepindex signal --reset
```

A numerator is divided by its denominator when both are given; the partner key is then stored as the sentinel `1.0`, so older readers that still divide by it get the same answer. Exit codes follow the other verbs: `2` for a missing index or an unreadable report, a malformed pair, `tests_total=0`, or `--reset` combined with signals; `1` for a report file that parses but is malformed, including an empty one.

Two consequences worth knowing before you wire this into CI:

- **A missing factor is neutral, not a penalty.** With no test signal, `tests_rate` is `1.0`; with no lint signal, `lint_factor` is `1.0`. A lone signal therefore carries its own value (`coverage = tests_rate x 1`), and only a repo with no signals at all scores the neutral `0.5`. Feed both to make the dimension meaningful.
- **`coverage_lines` is not part of the score.** Recording a coverage summary (line percentage) has no effect on any dimension; the `coverage` dimension is the test/lint product above. The parser is available (`parseCoverageJson`) but wiring it in would change what `coverage` means — a separate decision.

### Retrieval tips

`retrieve` matches queries against **file paths and symbol names** (exact + substring, case-insensitive) and ranks by TF-IDF + graph proximity. Phrase queries with both a concept and a likely identifier/path term:

```bash
# Path term recovers a symbol-free config file
deepindex retrieve "persistence application.properties"

# Identifier term finds the domain type even from a concept-heavy query
deepindex retrieve "monetary amount Money"
```

Plural/singular variants are probed automatically — `validations` also matches `validation`. Near-synonym phrasing that shares no vocabulary with paths or symbols (e.g. "cash value object" for `Money`) needs semantic mode; see [Semantic mode](#semantic-mode).

## Measured token savings

Measured on this repository at the 0.3.x line (169 indexed files, 1,788 symbols; 140 tracked code+docs files, ~674 KB), against a fresh `deepindex index` of that tree, over five pre-declared representative queries. The ratios, not the absolute counts, are the claim; a later checkout indexes more files:

| Context strategy (per task) | Avg tokens | vs DeepIndex |
|---|---|---|
| Whole-repo dump (read all tracked code+docs) | ~168,500 | 12.6× more |
| Grep-fallback (grep query terms, read every matched file) | ~90,900 (28–83 matched files/query) | 6.8× more |
| `deepindex retrieve --json --top-k 10` (output alone) | ~6,200 | — |
| **retrieve + read the top-3 files it points to (realistic agent usage)** | **~13,400** | **baseline** |

**Headline: ~85% fewer context tokens per task than the grep-fallback workflow (~92% vs dumping the whole repo).** Per-query range vs grep-fallback: 72%–96%.

Method: token counts are bytes/4 (ASCII-dominant source heuristic — not a model-specific tokenizer; exact byte counts were verified alongside). Grep-fallback = `git grep -il` over stopword-filtered query terms, every matched file read fully. Protocol: index the repo, `deepindex retrieve <query> --top-k 10 --json`, sum the output plus the top-3 pointed files; compare against the grep-matched file set and the whole-repo dump.

Caveats — read before quoting these numbers:

- The sample queries follow the recommended phrasing (concept + identifier/path term — see [Retrieval tips](#retrieval-tips)). Cross-vocabulary phrasing is weaker lexically: the on-record A/B measured 3/5 precision on a 7-file Java demo ([archive/ISSUES-0.3.x-history.md](archive/ISSUES-0.3.x-history.md), DI-08); near-synonym phrasing needs semantic mode.
- Savings are only useful if the retrieval is relevant: hits were 7–10 files/query here; a total miss returns nothing and the agent falls back to grep — which then costs MORE overall.
- Single-repo sample (~170 files). Whether the gap widens on larger repos is plausible but unmeasured — needs-a-run on a bigger codebase before claiming it.

## Semantic mode

Semantic search is **on by default**. `deepindex install` enables it, fetches the pinned model
once when a terminal is attached, and embeds the first index. A pipe or CI run writes
`enabled = true`, fetches nothing, and prints one line telling you to run
`deepindex semantic setup`.

| Command | What it does |
|---|---|
| `deepindex semantic setup [repo] [-d db] [--model minilm\|bge] [--model-path <dir>] [--full]` | The explicit bootstrap: validate the model, fetch the pinned revision (or use a local export), write `enabled = true` and the chosen model, embed the current index. Exit 2 for usage/config, 1 for fetch/verify/load/embed failures. |
| `deepindex semantic status [repo] [--json]` | Report `ready` / `lexical-disabled` / `lexical-uncached` / `degraded`, the model and revision, cache and marker state, vector coverage and reason. Always exits 0. |
| `deepindex semantic on\|off [repo]` | Edit only the config. `on` prints the setup command when the model is missing. |
| `deepindex install --no-semantic` | Write `enabled = false`; never fetch. |
| `deepindex install --semantic` | Force enable + fetch even when the config said `false` (including without a TTY). |
| `deepindex search <q>` | Hybrid by default when the layer is ready; lexical fallback otherwise. |
| `deepindex search <q> --lexical` | Force the lexical page. |
| `deepindex embed [repo] [--full]` | Advanced incremental embedding (hash-guarded). Never fetches. |

`search --json` emits `{ mode, degraded, degraded_reason?, results }`. MCP `semantic_search`
keeps `mode` and adds `degraded` / `degraded_reason`; a degraded answer is a successful result,
not `isError`.

- **Network guarantee**: only `deepindex install` (TTY, unless `--no-semantic`) and
  `deepindex semantic setup` may access the network, and only for the pinned model revision plus
  its tree listing (checksums). `index`, `search`, `retrieve`, `status`, MCP tools, the
  dashboard, hooks, and every model load never fetch.
- **Dependency**: `@huggingface/transformers` ships as an `optionalDependency` — installed by default, so pinned `npx -y deepindex@<version>` consumers get the vector layer. Escape hatch: `npm i --omit=optional` / `pnpm i --no-optional`. Without it every semantic feature degrades to a warning + lexical fallback — never a crash. A default install is roughly 827 MB (the native stack dominates); core-only via `--omit=optional` is roughly 242 MB.
- **Audit advisories**: `npm audit` can report findings against `sharp` and `onnxruntime-node`, the transitive native dependencies of the optional `@huggingface/transformers` package. Core indexing, health scoring, and lexical retrieval never load them. MCP tools other than `semantic_search` never do either; `semantic_search` reaches them only when the semantic layer is enabled and its embedder is available. If those advisories are unacceptable to your policy, install with `--omit=optional` (or `pnpm i --no-optional`): the vector layer degrades to the documented lexical fallback, and no native binary is installed.
- **Model**: `Xenova/all-MiniLM-L6-v2` (Apache-2.0, [huggingface.co/Xenova/all-MiniLM-L6-v2](https://huggingface.co/Xenova/all-MiniLM-L6-v2)) — 384-dim MiniLM; `Xenova/bge-small-en-v1.5` is selectable. Inference is local-only — code snippets never leave the machine; only the bootstrap touches the network.
- **Reproducibility pin**: the model revision is pinned per release (commit sha recorded in `MODEL_CONFIGS` in the source) and passed to every pipeline fetch/load — two machines running the same deepindex version fetch identical weights. A cached model fetched under a different revision triggers a stderr warning on load; re-run `deepindex semantic setup` to re-pin.
- **Supply chain**: fetched LFS weight files are sha256-verified against the HuggingFace tree listing at fetch time; the verified digests + revision are recorded in `<cache>/<model>/.deepindex-model.json`. NOTE for audit tooling: the weights arrive via this explicit out-of-band download and are NOT visible to CycloneDX / osv-scanner SBOMs — account for the artifact via the marker file. Cache location: `~/.deepindex/models` (override: `DEEPINDEX_MODEL_CACHE_DIR`).

### Offline / air-gapped use (`model_path`)

Where outbound access is restricted, point the embedder at a model directory you supply out of band. Nothing is downloaded on that path, and a missing file fails loudly rather than reaching for the network:

```toml
[semantic]
enabled = true
model_path = "/opt/models/all-MiniLM-L6-v2"
```

```bash
# Validate + embed from a local export; no network call
deepindex semantic setup --model-path /opt/models/all-MiniLM-L6-v2

# Or inject it in CI without touching committed config
DEEPINDEX_MODEL_PATH=/opt/models/all-MiniLM-L6-v2 deepindex semantic setup
```

The directory is a standard HuggingFace / `optimum-cli export onnx` layout:

```
all-MiniLM-L6-v2/
  config.json
  tokenizer.json
  tokenizer_config.json
  onnx/model.onnx            # fp32 (the runtime default) — or:
  onnx/model_quantized.onnx  # quantized; selected automatically with dtype q8
```

- A repository-supplied `[semantic] model_path` is never auto-loaded by an ambient path —
  `index`/`git-sync` auto-embed, the session-start hook, `install`, and `search` all refuse it,
  because a checkout can ship ONNX weights. Use `deepindex embed` (or `semantic setup
  --model-path`) explicitly, or set `DEEPINDEX_MODEL_PATH` (user-controlled) to let ambient
  paths use it. The same rule is exposed as `semantic status`'s `modelPathTrusted`.
- Precedence: CLI `--model-path` > `DEEPINDEX_MODEL_PATH` > `[semantic] model_path` > the
  fetched cache. A relative TOML value resolves against the repository root; the environment
  variable and the CLI flag resolve against the cwd.
- A local directory skips the download and cached-weight checksum verification. A missing
  `config.json`, `tokenizer.json`, or ONNX weight is a usage error (exit **2**).
- **No load path fetches.** `allowRemoteModels` is forced off on every load, not only for
  `model_path`: a partially populated cache cannot fall through to a silent download.

### Environment

| Variable | Meaning |
|---|---|
| `DEEPINDEX_MODEL_PATH` | Local model directory; wins over `[semantic] model_path`, loses to `--model-path`. Relative values resolve against the cwd. |
| `DEEPINDEX_MODEL_CACHE_DIR` | Where fetched models live. Default `~/.deepindex/models`. |

## Data-Flow & Requirements

```bash
# List discovered database tables
deepindex list-tables

# Find code reading/writing a table
deepindex find-table-usage <table>

# Impact analysis (Table -> Query -> File -> Service)
deepindex analyze-impact <table>

# Parallel-storage detection
deepindex check-parallel-storage

# Sync requirements from a JSON file (canonical shape)
deepindex sync-requirements <file>

# Or import a tracker export — Jira and GitHub shapes are adapted offline
deepindex requirements import jira-export.json --format jira
deepindex requirements import gh-issues.json --format github
deepindex requirements import requirements.json --format deepindex   # default
deepindex requirements import jira-export.json --format jira --dry-run

# Requirements coverage report
deepindex check-req-coverage
```

## Advanced Commands

The following commands are hidden from `deepindex --help` (they're niche or internal), but remain functional. Run `deepindex <command> --help` for each one's full usage.

### Data-flow analysis

| Command | Purpose |
|---------|---------|
| `deepindex build-graph` | Build + validate the data-flow projection (Table↔Query↔Service). |
| `deepindex list-tables` | List every discovered database table/collection (from SQL, ORM, config mappings). |
| `deepindex find-table-usage <table>` | Find code that reads/writes a specific table. |
| `deepindex summarize-graph` | Print a summary of the SQL-impact projection (table/query/service counts). |
| `deepindex analyze-impact <table>` | Impact chain: which queries/files/services touch a table. `--domain/--region/--system` filter by context tags. |
| `deepindex check-parallel-storage` | Flag tables stored in more than one storage system (e.g. DB2 + MongoDB). `--domain/--region/--system` filters supported. |

### Requirements traceability

| Command | Purpose |
|---------|---------|
| `deepindex sync-requirements <file>` | Index requirements from a JSON file. |
| `deepindex check-req-coverage` | Report requirements without code and code without requirements (uses `@req` annotations). |

### Internal (automatic)

| Command | Purpose |
|---------|---------|
| `deepindex git-index <repo>` | Walk full git history into the knowledge graph. **Automatic** — run inside `deepindex index`. Only needed for manual full re-index. |
| `deepindex git-sync <repo>` | Incrementally sync commits since the last index. **Automatic** — run before `search`/`retrieve`. `--full` forces a full re-index. |
| `deepindex hook <name>` | Claude Code / Codex / OpenCode hook entry points. **Called by the harness** — not for manual use. |

## HTTP Server & Dashboard

```bash
# Start the server (POST /context + GET /api/* + GET / dashboard)
deepindex serve --port 7331
```

`deepindex serve` reads the **project registry** (`~/.deepindex/projects.json`) and serves a **multi-project dashboard** on localhost. The dashboard and its API have no authentication, so there is no remote mode: the CLI and the library `serve({ host })` refuse every non-loopback host (`127.0.0.1`, `::1`, `localhost` only). Every `deepindex index <repo>` registers the project, so the dashboard shows all indexed projects with a project selector. The Docker service uses host networking to keep the same loopback guarantee.

```bash
# Dashboard API
curl http://127.0.0.1:7331/api/projects          # list all projects
curl http://127.0.0.1:7331/api/overview          # default project
curl http://127.0.0.1:7331/api/overview?project=myrepo   # specific project
curl http://127.0.0.1:7331/api/entities?project=myrepo
curl http://127.0.0.1:7331/api/dataflow?project=myrepo
curl "http://127.0.0.1:7331/api/search?q=auth&project=myrepo"
curl http://127.0.0.1:7331/api/symbols?project=myrepo

# 0.4.0 code-intelligence endpoints (read-only)
curl "http://127.0.0.1:7331/api/symbols/search?q=parseConfig&project=myrepo"
curl "http://127.0.0.1:7331/api/symbol?id=42&project=myrepo"
curl "http://127.0.0.1:7331/api/impact?id=42&project=myrepo"
curl "http://127.0.0.1:7331/api/history?id=42&limit=50&project=myrepo"
curl "http://127.0.0.1:7331/api/architecture?project=myrepo"
curl "http://127.0.0.1:7331/api/hotspots?limit=20&project=myrepo"
```

Open `http://127.0.0.1:7331/` in a browser for the read-only dashboard with a project
selector in the nav: Dashboard, Entities, Relations, Episodes, Search, Data Flow, Symbols, and
Architecture (entry points, module rollups, import cycles, hotspots). Data Flow opens on a table
explorer: pick a table to see the queries that touch it, the files that run them, and a one-hop
diagram; test/fixture SQL is hidden by default and can be shown. Two static overview maps
(services → queries → tables, and an ER-style table/query map) remain behind explicit buttons
for orientation. There is no whole-graph
view: each entity and episode panel draws its own one-hop neighborhood as a small static SVG, and
a relation row expands to its two endpoints, so the browser never renders the full graph at once.
A symbol detail panel opened from Search shows usages, callers/callees, impact summary, and the
history timeline; Symbols rows are a browse list, not detail links. `/api/symbol`, `/api/impact`, and
`/api/history` take a symbol `id`; a malformed/missing id is `400`, an unknown id is `404`.

## MCP Server

```bash
# Start the MCP server (stdio)
deepindex mcp serve

# Install MCP + hooks into a harness
deepindex mcp install
```

The MCP server lists **one read-only tool by default**: `deepindex_recall`. One call returns
matched symbols with line-numbered source, the call paths between them, blast radius and
affected tests, and the decisions, bug fixes, patterns and requirements tied to them, fitted to
a token budget (`{ task, maxTokens?, path?, minConfidence?, includeCode? }`). Symbol and file
selection is **hybrid when vectors are ready** (vector + FTS + file hits lead the ranking, then
the lexical pass fills in) and **lexically identical to before when they are not** — a disabled
semantic layer, a missing model or an embedder failure degrades silently. `includeCode: true`
keeps the verbatim source even under a tiny budget, so "show me the code" answers return code.
`coverage` reports what was
searched, the confidence, the approximate `usedTokens` (measured with the same
`chars / 4` rule `explain_symbol` reports), and what the budget cut (`dropped`). `fallback`
appears when confidence is weaker than `minConfidence` — weaker than `heuristic` by default, so
it carries zero-match answers; set `minConfidence: "exact"` to also flag heuristic-only matches.

The previous menu stays implemented and comes back through `DEEPINDEX_MCP_TOOLS`:

```bash
# Restore the full 14-tool menu
DEEPINDEX_MCP_TOOLS=all deepindex mcp serve

# Restore only the named tools (deepindex_recall is always listed)
DEEPINDEX_MCP_TOOLS=find_symbol,explain_symbol deepindex mcp serve
```

The tools behind `DEEPINDEX_MCP_TOOLS`:

| Tool | Purpose |
|------|---------|
| `search_knowledge` | FTS5 keyword search over entities. |
| `semantic_search` | Hybrid semantic (vector + lexical + file) search. `mode` stays as an escape hatch; a lexical fallback returns `degraded: true` + `degraded_reason`, not an error. |
| `get_entity`, `get_backlinks`, `get_decisions`, `get_bugs`, `get_patterns` | Entity detail, relationship traversal, and category browsing. |
| `find_symbol` | Ranked symbol declarations. |
| `find_usages` | Paged resolved occurrences of one symbol. |
| `call_graph` | Direct callers and/or callees. |
| `impact` | Blast radius, affected tests, breaking-change signal. |
| `explain_symbol` | Budgeted composite answer (history on by default). |
| `symbol_history` | Symbol timeline or file commit history. |

None of them modifies the working tree, git history, or remotes. Every query tool may first run
an **incremental git-sync on read** (the same sync `search`/`retrieve` perform); that only
updates DeepIndex's own index metadata — commits, entities, and backlinks in the local SQLite
store — never repository contents. Results are bounded: `find_usages` returns
`{ symbol, usages: Page }` and `call_graph` returns `{ callers?, callees? }` (each a `Page`
with `total`/`omitted`); `symbol_history` returns `{ history: SymbolHistory }` in
symbol mode and `{ history: Page<SymbolCommit> }` in `path` mode, and defaults to 50 commits
like the standalone `history` verb; `find_symbol` is capped at 200 rows;
`impact` caps each array at 200 entries and reports the true totals (`directCallersTotal`,
`transitiveCallers.total`/`omitted`, `affectedFilesTotal`, `affectedTestsTotal`). The
`call_graph` tool takes no `depth` — it returns direct caller/callee pages only. All logging
goes to stderr (stdout is the protocol).

## Harness Integration

`deepindex install` onboards the repository and wires your harness in one command. Run it
from the repository root:

```bash
# Interactive — choose harness(es)
deepindex install

# Or name one
deepindex install --harness claude-code
deepindex install --harness codex
deepindex install --harness opencode
deepindex install --harness deepseek-harness

# See what it would do, and write nothing
deepindex install --harness claude-code --dry-run

# Semantic opt-out / force (default: on; a TTY fetches the pinned model once)
deepindex install --no-semantic
deepindex install --semantic
```

Beyond the harness wiring it creates or updates, so the repository is usable the moment the
command returns:

| Step | Detail |
| --- | --- |
| `.deepindex.toml` | created when absent — `repair_below`, the hooks session budget, `[semantic] enabled = true`, an `[index] ignore` placeholder. An existing file is untouched except by `--no-semantic` / `--semantic`, which update only the `[semantic]` keys and preserve the rest |
| Semantic bootstrap | default-on: a TTY fetches the pinned model once and embeds the first index. A pipe performs no network call and prints one line pointing at `deepindex semantic setup`. `--no-semantic` never fetches; a fetch failure warns once and still exits 0 |
| `.gitignore` | `.deepindex.db`, its WAL/SHM siblings and the backup root. Idempotent |
| `package.json` | `di:index`, `di:health`, `di:serve`, `di:retrieve`, pinned to the same `npx -y deepindex@<version>` the wiring uses. Skip with `--no-scripts` |
| Backup | every file it may rewrite is copied to `.deepindex-backup/<timestamp>/` first |
| First index | `index` + `health` on the current repository. Skip with `--no-index` |
| Instructions file | **asks first**, then appends a short section on how to use deepindex — `CLAUDE.md` for Claude Code, `AGENTS.md` for the other harnesses, reusing whichever of the two the repository already has. `--guidance` answers yes without asking, `--skip-guidance` never asks, and a non-interactive run skips it and says how to ask |

Two guarantees worth knowing:

- **It refuses rather than destroys.** If `.claude/settings.json` is not valid JSON (JSONC or
  comments), install stops with exit 1 and writes nothing at all — the installer would
  otherwise replace the whole file with one holding only its own hooks. When the four hook
  events already exist, they are named on stderr before they are replaced, and the backup
  holds the previous file.
- **It is idempotent.** A second run adds nothing: same config, same gitignore, same scripts,
  and the instructions text is marker-guarded so it can never be duplicated.

| Language | Import forms the resolver understands |
| --- | --- |
| TypeScript / JavaScript | `import`/`export`, relative and bare, with the NodeNext emitted-extension mapping (`.js` → `.ts`) |
| Java | `import a.b.C;`, `import static a.b.C.m;`, `import a.b.*;`, and default-package (`import C;`) |
| Python | `import pkg.mod`, `import a.b as m`, `from .pkg import x` (dots climb packages from the module's own package). Roots: the repository root and `src/` |
| Ruby | `require_relative 'helper'` resolved against the file; `require 'json'` is external |
| Swift | `import MyModule` linked to the first file of `Sources/MyModule/`; the standard library and package dependencies are external |
| PHP | `require`/`include` (and their `_once` forms) resolved relative to the working directory then the file. An unresolvable one stays external, since `include_path` may hold it; the `__DIR__ . '/x.php'` concatenation form produces no row |
| Elixir | `alias MyApp.Accounts.User` and `import MyApp.Helpers` mapped by convention to `lib/my_app/accounts/user.ex`; anything not in the project is external |
| C# | `using App.Data;` through the same in-tree map, with `namespace` read where the others read `package`; `System.Text` and the framework stay external, and a miss inside a known namespace is broken |
| Kotlin / Scala | `import com.example.foo.Bar` through the same in-tree map Java uses; `import com.example.foo.*` and Scala's `import com.example.foo._` name the package, and a miss inside a known package is broken |
| Go | `import "example.com/mod/pkg/sub"` mapped through `go.mod`'s module path to the package directory, linked to its first file in path order. A miss inside the module is broken; `fmt` and other modules are external |
| Lua | `require('mod.sub')` → `mod/sub.lua`, then next to the requiring file, then `mod/sub/init.lua`; an unknown module stays external |
| Bash | `source ./x.sh` and `. ./x.sh`, relative to the working directory then to the script; a missing one is broken |
| Dart | `import 'src/x.dart'` relative to the file; `package:` URIs are not extracted |
| C / C++ / Objective-C | `#include "local.h"` next to the file, at the repository root, or under `include/`. Angle-bracket includes are system headers and produce no row; an unresolved quoted include stays external, since `-I` may point at it |
| Rust | `use crate::a::b::Item` (the file is the longest module prefix), `use self::x`, `use super::y`, `mod sibling`, and `::other_crate` stays external. The crate root is `src/` |

| Harness | What's installed |
|---------|------------------|
| Claude Code | root `.mcp.json` — MCP server + `.claude/settings.json` — 4 hooks (SessionStart, UserPromptSubmit, PreToolUse, SessionEnd) |
| Codex | `.codex/hooks.json` (3 hooks — no tool interception) + `.codex/config.toml` (MCP) |
| OpenCode | root `opencode.json` — `mcp.deepindex` entry + `.opencode/plugins/deepindex/index.ts` (event plugin) |
| DeepSeek Harness | `~/.dsh/cordis.patch.yml` — `dsh-mcp-client` entry |

Every generated command is pinned `npx -y deepindex@<version>` (version read from package.json at install time) — safe for pinned-npx consumers; a bare `deepindex` command would assume a global install.

The Claude Code hooks are:

| Hook | Behavior |
|------|----------|
| `SessionStart` | git sync, incremental re-index, staleness-gated embedding, deterministic repair, inside `[hooks] session_budget_ms` |
| `UserPromptSubmit` | one line: `deepindex: index <age>, health <n>, recall available` — no retrieval, no file list |
| `PreToolUse` | advisory nudge for `Grep`, `Glob`, and `Bash(grep|rg|find|fd *)`: counts only, never a permission decision, silent without a store or below `health.repair_below`, one nudge per session and normalized query. `DEEPINDEX_GATE=off` disables it |
| `SessionEnd` | async session summary |

`PostToolUse` is retired from every harness in 0.4.0 (it spawned an npx process per tool call and
wrote a log nothing read); the module stays in the tree, unwired, for one release.

### Claude Code plugin

Claude Code can also install DeepIndex as a plugin, which adds the same pinned MCP server, the
hooks above, and a skill that says to call `deepindex_recall` before the first search:

```bash
claude plugin marketplace add TasosTilsi/deepindex
claude plugin install deepindex@deepindex
```

The plugin lives under `plugin/`; its hook commands and pinned version are tested against what
`deepindex install` writes. Codex, OpenCode and DeepSeek Harness stay on `deepindex install`
and are documented as skill-only, with no tool interception claimed.

## Docker (optional)

The native CLI remains the default and the recommended install. The image exists for machines
without a Node toolchain, and for serving the dashboard/HTTP API as a long-running service.

```bash
# Build the image (multi-stage: CLI, dashboard bundle, semantic dependencies)
docker compose build

# Index the repository mounted at /repo into the named volume at /data
DEEPINDEX_REPO="$PWD" docker compose run --rm index

# Serve the dashboard and POST /context on http://localhost:7352
DEEPINDEX_REPO="$PWD" docker compose up -d deepindex
```

- `DEEPINDEX_REPO` is bind-mounted read-only at `/repo`; the index never writes into the
  repository. The serve service uses `network_mode: host`, so `DEEPINDEX_PORT` is the host
  port and the dashboard binds the host's loopback only. There is no authentication and no
  remote mode; host networking on Docker Desktop for macOS/Windows is limited, so the native
  CLI is the better path there.
- `deepindex-data` holds the SQLite store, `deepindex-models` the semantic model cache
  (`DEEPINDEX_MODEL_CACHE_DIR=/models`). Both are named volumes, so a second `index` run is
  incremental and `docker compose down` does not delete the index.
- The model is never downloaded during an index run. Fetch it once when you want semantic
  search: `docker compose run --rm deepindex semantic setup`.
- The container runs as the `node` user (uid 1000). If your host uid differs and a bind mount
  causes permission errors, add `user: "${UID}:${GID}"` under the service.
- Bind mounts on macOS/Windows are slow for large repositories; on Linux the performance is
  close to native.
- The image includes `git` and marks bind-mounted repositories as safe directories, so history
  indexing works on a read-only mount. Under rootless Podman, a *bind-mounted* data directory
  maps to a different uid; use the named volumes as the compose file does, or add
  `--userns=keep-id` to the `podman run` command.

MCP stays stdio, one process per client, so compose does not host it. Point the client at a
short-lived container instead:

```json
{
  "mcpServers": {
    "deepindex": {
      "command": "docker",
      "args": [
        "run", "-i", "--rm",
        "-v", "/absolute/path/to/repo:/repo:ro",
        "-v", "deepindex_deepindex-data:/data",
        "deepindex:local",
        "mcp", "serve", "-d", "/data/index.db"
      ]
    }
  }
}
```

The container starts with the session, answers over stdin/stdout, and exits when the client
closes it: no idle daemon, no port. `index` must have run first against the same data volume.

## Watcher

```bash
# Watch files and invalidate the summary cache on change
deepindex watch --debounce 250
```

## Exit codes & preconditions

| Verb | 0 | 1 | 2 |
|------|---|---|---|
| `index <repo>` | indexed (warnings may appear on stderr) | parse/build error | repo path not found |
| `health <repo>` | score ≥ `repair_below` | score **below** `repair_below` | **no index** (`--db` file missing) or repo path not found |
| `retrieve <query>` | results printed (possibly none) | query error | no index, or invalid `--top-k` |
| `search <query>` | results printed (possibly none; lexical fallback may warn once) | query error | no index, invalid `--limit`, or a removed flag (`--mode`/`--semantic`) |
| `semantic setup [repo]` | ready and embedded | fetch/verify/load/embed failure | bad repo, invalid `--model`, or an invalid `model_path` |
| `semantic status [repo]` | always (the state is in the output) | — | — |
| `semantic on\|off [repo]` | config updated | — | repo path not found |
| `find <query>` | results printed (possibly none) | runtime error | no index, or invalid `--limit` |
| `usages` / `callers` / `callees` | results printed (possibly none) | runtime error | no index, unknown/ambiguous symbol, or invalid `--limit`/`--offset` |
| `impact <symbol>` | report printed | runtime error | no index, unknown/ambiguous symbol, or invalid `--depth` |
| `explain <symbol>` | report printed | runtime error | no index, unknown/ambiguous symbol, or invalid `--budget` |
| `history <target>` | timeline or file history printed (possibly none) | runtime error | no index, unknown/ambiguous symbol, or invalid `--limit` |
| `analyze <kind> [target]` | report printed (possibly none) | runtime error | no index, unknown kind, unknown/ambiguous target, or invalid `--limit`/`--offset` |
| `embed [repo]` | embedded — **or semantic layer unavailable** (deliberate: a missing optional dependency is a warning + lexical fallback, never a failure) | other errors | repo path not found / no index / `--fetch-model` (removed: use `deepindex semantic setup`) |
| `git-index` / `git-sync <repo>` | synced | sync error | repo path not found |
| `mcp serve` | runs until stdin closes | server error | no index |
| `install` | installed (semantic may be degraded; a failed fetch still exits 0) | a harness/repo write was refused | unknown harness |

**Preconditions:** `index` accepts any existing directory — git history is optional. Outside a git repo the knowledge-graph layer is skipped with a loud stderr warning (`not a git repository — knowledge-graph layer skipped`); the symbol/import graph is still fully built, and `git-sync`/`search`/MCP entity tools will be empty for that repo. The `health` 1-vs-2 distinction: 1 means the index exists but scored below `repair_below` (run `deepindex repair`); 2 means there is nothing to score yet (run `deepindex index <repo>`).

## Configuration

Health thresholds are configurable via a `.deepindex.toml` file in the repo root:

```toml
[health]
repair_below = 80

[semantic]
enabled = true             # default; `deepindex semantic off` to disable
model = minilm             # or bge
# model_path = "/opt/models/all-MiniLM-L6-v2"   # offline path

[hooks]
session_budget_ms = 10000

[index]
# ignore = ["vendor", "generated"]
```

Semantic environment variables: `DEEPINDEX_MODEL_PATH` (local model directory) and
`DEEPINDEX_MODEL_CACHE_DIR` (fetched-model cache, default `~/.deepindex/models`).

LLM enrichment (repair fallback, batch extraction) is never required and never configured: a caller that wants it supplies its own client (`repair({ llm })`), and no config key turns it on. Earlier text here promised an `llm.enabled` flag that does not exist in the code.
