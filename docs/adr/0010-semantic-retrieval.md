# ADR-0010: Semantic Retrieval & Embeddings (sqlite-vec + hybrid search)

- **Status:** Accepted
- **Date:** 2026-09-09
- **Updated:** 2026-12-21 (v0.4.0 — default-on, one bootstrap command, explicit network guarantee)
- **Phase:** 08 v3 (decisions D-20..D-29) and v0.4.0 Phase 4 (issue #31)

## Context

Lexical retrieval alone misses paraphrase: a query that shares no token with an entity's name or content cannot find it. The 0.3.x line shipped a working vector layer behind an opt-in that most users never reached: install wrote `enabled = false`, the model was fetched only by `deepindex embed --fetch-model`, and search needed `--mode hybrid` to use vectors at all. A default install therefore paid the optional dependency's footprint without getting any vector value.

Two constraints shaped the change:

1. **No silent network surprises.** The model is an 87 MB download; CI and air-gapped machines must never trigger it by indexing or searching.
2. **Degradation is normal.** The vector layer depends on an optional native package (`@huggingface/transformers`) and a local model cache. Every read path must keep working, without crashing, when either is absent.

## Decision

### Default-on, one opt-out

`[semantic] enabled` defaults to `true`, and `deepindex install` writes it explicitly. An existing `.deepindex.toml` with `enabled = false` is honored: a plain install does not override an explicit choice.

| Intent | Command |
|---|---|
| Default install (TTY) | `deepindex install` — enables, fetches the pinned model once, embeds after the first index |
| Default install (pipe/CI) | `deepindex install` — enables, **fetches nothing**, prints one line: run `deepindex semantic setup` |
| Opt out | `deepindex install --no-semantic` (writes `enabled = false`) |
| Force even after `enabled = false` | `deepindex install --semantic` (enables and fetches, even without a TTY) |
| Fetch/validate later | `deepindex semantic setup [repo] [-d db] [--model minilm\|bge] [--model-path <dir>] [--full]` |
| Inspect | `deepindex semantic status [repo] [--json]` (always exits 0) |
| Config edit only | `deepindex semantic on\|off [repo]` |

A fetch failure during install warns once, keeps `enabled = true`, and exits 0. The installed index is fully usable lexically.

### The only network paths

Only two commands may access the network:

- `deepindex install` when a TTY is present and semantic is enabled (or `--semantic` forces it);
- `deepindex semantic setup`.

Both fetch only the pinned model revision and its HuggingFace tree listing (for sha256 verification of LFS weights). `index`, `search`, `retrieve`, `status`, MCP tools, the dashboard, hooks, and every model *load* path never fetch — `allowRemoteModels` is forced off on every load. Escape hatches: `--no-semantic`, `deepindex semantic off`, `--omit=optional`, and a local `model_path` / `DEEPINDEX_MODEL_PATH`.

### Model selection and the offline path

Default `minilm` (`Xenova/all-MiniLM-L6-v2`); `bge` (`Xenova/bge-small-en-v1.5`) is opt-in via `semantic setup --model bge`. Both are 384-dimensional and revision-pinned.

Path precedence: CLI `--model-path` > `DEEPINDEX_MODEL_PATH` > `[semantic] model_path` > the fetched cache. A `[semantic] model_path` is repository-controlled input: explicit `embed`/`semantic setup --model-path` may load it, while ambient paths (`index` auto-embed, the session-start hook, `install`, `search`) load it only when `DEEPINDEX_MODEL_PATH` authorizes it. A local HuggingFace/`optimum-cli` export is validated for `config.json`, `tokenizer.json`, and one ONNX weight; that path downloads nothing and skips cached-weight checksum verification. A model change triggers a full re-embed (recorded per row in `embeddings_meta`).

### One degradation contract

| State | Condition | Behavior |
|---|---|---|
| `ready` | enabled, model available, vec extension loads, `embeddings_meta` and vec rows non-empty | hybrid search |
| `lexical-disabled` | `enabled = false` | lexical, silent |
| `lexical-uncached` | enabled, model missing | lexical; warn once per process with `deepindex semantic setup` |
| `degraded` | enabled, model present, but extension/load/checksum fails or vectors are empty | lexical; warn once; MCP reports `degraded: true` |

`deepindex search` is hybrid by default when `ready` and otherwise returns the legacy lexical page; `--lexical` forces lexical. The JSON form is `{ mode, degraded, degraded_reason?, results }`. MCP `semantic_search` keeps `mode` as a machine escape hatch and returns `degraded`/`degraded_reason` as a successful result, never `isError`. The dashboard keeps `mode` server-side, defaults the view to hybrid, and shows a fallback badge when the layer is not ready.

Exit codes: `semantic setup` returns 2 for usage/config (bad repo or model, invalid `model_path`) and 1 for fetch/verify/load/embed failures; `semantic status` always returns 0; `install` returns 0 when the core install succeeded even if semantic degraded; `search`/`index` return 0 in every semantic state.

### Config writing

`enabled`, `model`, and `model_path` are edited by an idempotent `[semantic]` section editor that preserves the rest of the file, other keys, comments, and ordering, and creates the section when absent. No new dependency.

## Consequences

- **Positive:** a default install delivers vector value without documentation archaeology. The explicit TTY gate keeps CI and pipes network-free while the config stays default-on. Failure is total across surfaces: one state classification drives CLI, MCP, dashboard, status, and index.
- **Install footprint:** the optional transformers stack makes a default install roughly 827 MB (`onnxruntime-node` 536 MB plus transformers 49 MB among dependencies); core-only via `--omit=optional` is roughly 242 MB. The vector layer degrades to lexical without it.
- **Supply chain:** fetched LFS weights are sha256-verified against the pin's tree listing, and the marker at `<cache>/<model>/.deepindex-model.json` records the revision and digests. The artifact is out of band for CycloneDX/osv-scanner SBOMs; the marker is the audit record.
- **Negative:** status and readiness load the sqlite-vec extension on the index connection; a store whose extension cannot load reports `degraded` and searches lexically. The real-model path is still exercised only by manual smoke (CI injects fakes), so model behavior changes surface outside CI first.
- **Breaking:** `embed --fetch-model`, `search --mode`, and `search --semantic` are removed with migration messages in 0.4.0; `search --json` now returns the mode envelope. See CHANGELOG.

## Alternatives considered

- **Keep semantic opt-in:** rejected — the default install paid the dependency footprint and returned nothing.
- **Fetch the model on `index`/first search:** rejected — silent network access in CI and air-gapped machines is the exact surprise this ADR prevents.
- **Auto-detect a TTY in CI via an environment allowlist:** rejected — `process.stdin.isTTY` plus an explicit `--semantic` is one rule, not a policy list.
- **Standalone vector DB (LanceDB / Qdrant):** rejected — a second store to run and keep consistent; sqlite-vec keeps vectors transactional with the graph rows they mirror.
- **`@huggingface/transformers` as a core dependency:** rejected — its native tree taxes every install for an optional enrichment layer; the dynamic import keeps `--omit=optional` viable.
