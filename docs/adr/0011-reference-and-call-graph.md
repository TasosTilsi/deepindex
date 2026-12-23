# ADR-0011: AST Reference & Call Graph for Code Intelligence

- **Status:** Accepted
- **Date:** 2026-12-12
- **Release:** 0.4.0 (schema v12)

## Context

Before 0.4.0 DeepIndex answered *what exists* — declarations, imports, SQL/data-flow, and
git-derived entities — but not *where is this used*, *where is this called*, *what breaks if I
change it*, or *why is it like this*. Those questions fell back to grep, an LSP, or an LLM
reading files: slower, less deterministic, and token-expensive, and none of them carries a
confidence label or joins to the indexed history.

The project's constraints are fixed: deterministic-first, local-first, LLM-optional, ESM-only,
SQLite as the single store, and no breaking change to existing retrieval/search/MCP/dashboard
outputs.

## Decision

Extract raw symbol occurrences once at index time and resolve them against the symbol/import
graph that already exists.

- **Schema v8, extended by v9, v10, v11 and v12.** `symbol_refs` stores one row per identifier
  occurrence of an indexed name (`file_id`, optional enclosing `from_symbol_id`, name, kind,
  span, `receiver`, `receiver_type`, `target_symbol_id`, `confidence`).
  `symbol_fingerprints` stores only a 64-bit SimHash and token count — never source bodies.
  `files.checked_at` gives the health score monotonic freshness. A unique index on
  `(from_symbol_id, to_symbol_id, kind)` makes edge writes idempotent. Schema v9 adds
  `local_bindings`/`import_bindings` for scope-aware shadowing and namespace aliases; v10 adds
  `symbols.start_col`/`end_col` so span containment is exact on one-line and same-line sibling
  declarations. v11 changes what `symbol_fingerprints.hash` means (see the SimHash bullet);
  v12 gives each local binding its own source scope (and lets a top-level callback binding
  exist without an owner symbol) so shadowing follows lexical scope, not symbol nesting.
  Each migration is gated on `user_version`; existing stores are marked stale and re-parse
  once on the next build, so the store self-heals — `--rebuild` is not required.
- **Similarity is structural, and rename-invariant by construction.** The fingerprint
  canonicalizes the token stream (identifiers become their order of first appearance, numeric
  literals become `L`, punctuation is kept) and hashes **4-gram shingles** of it with FNV-1a
  into a 64-bit SimHash. Canonicalizing to a single identifier token — the first
  implementation — was wrong: real bodies are identifier-majority, so the bit vote was decided
  by one bucket and every function hashed to `fnv1a64('I')` (measured: 178 distinct hashes in
  4,775 symbols, `analyze similar` returning 4,772 of 4,775). The shingle stream keeps the
  documented rename invariance while restoring entropy (51.4% distinct on the same index), and
  ties are broken from the feature stream so the hash stays a pure function of the body.
- **Extraction reuses the existing per-language config.** `LANGUAGE_CONFIGS` gains optional
  `callNodes`, `referenceNodes`, and `importNodes`. Call/construction/inheritance occurrences
  are collected regardless of the current symbol-name set (so incremental builds can resolve
  an unchanged caller of a newly added symbol); other occurrences are name-filtered. Import
  subtrees and declaration name spans are excluded. Methods are captured (`method_definition`
  for TS/JS, `method_declaration` for Go, and where other grammars expose them), because most
  calls in object-oriented code are member calls. References are capped at 20,000 per file,
  with truncation flagged by the parser.
- **Deterministic resolution.** Same-file definitions and uniquely-imported definitions are
  `exact`; a unique exported global or a receiver whose declared type resolves to the method is
  `heuristic`; everything else stays `unresolved` rather than guessed. A receiver-typed access
  runs only the receiver rule: when the declared type or the member it names cannot be uniquely
  identified, the ref stays `unresolved` and is never bound to a same-named free function. All
  refs are re-resolved on every build. A name-set change triggers one reference-only sweep over
  unchanged files so non-call usage completeness survives incremental builds.
- **Call-like edges.** Resolved `call`/`new`/`jsx`/`extends`/`implements` occurrences also
  populate `edges` kinds `calls`/`extends`/`implements`. Existing BFS consumers keep their
  import-only default via an optional `kinds` argument.
- **Surfaces share one query core.** `src/graph/query.ts` (find, target resolution, context,
  callers/callees, call paths), `src/graph/analysis.ts` (impact, tests-for, dead code, cycles,
  hotspots, architecture, co-change, similar symbols), `src/git/history.ts` (symbol/file
  timelines), and `src/explain.ts` (budgeted composite answer) are exported from `src/index.ts`
  and drive the CLI, MCP, and dashboard. The same target grammar — id, `#id`, `path:name`,
  `path#name`, bare name, `Class.method` — is used everywhere, and ambiguity returns candidates
  instead of silently picking one.

## Confidence model

Every inferred link carries one of:

| Label | Meaning |
|---|---|
| `exact` | Same-file definition, or a definition reached through a resolved import. |
| `heuristic` | Unique global name, or a receiver-based method match; plausible, not proven. |
| `unresolved` | No safe target. Stored, never returned as a caller. |

`impact` reports the weakest link in the traversed chain, and `explain` reports the weakest
confidence across all evidence it returned.

## Limits

- No compiler-grade type inference, virtual dispatch, reflection, or runtime tracing. Dead-code
  findings cannot see dynamic/reflective use and may false-positive through re-export barrels.
- Languages whose grammar/config exposes no call nodes degrade to identifier occurrences or no
  references; they never produce wrong calls. Unsupported constructs are `unresolved`.
- History is exact only while the indexed file hash matches `HEAD` and the repository is not
  shallow; a dirty tree, an index behind HEAD, a moved symbol, or a non-git directory degrades
  to file-level history with `confidence: 'file-level'`. Never an error.
- Results are paged and token-budgeted (`explain` default 4,000 tokens, hard cap 20,000).
  `usedTokens` is the real serialized cost; `dropped` records per-section cuts. Unpaged impact
  and definition arrays are capped at **200** entries in deterministic order, with truthful
  totals (`directCallersTotal`, `transitiveCallers.total`/`omitted`, `affectedFilesTotal`,
  `affectedTestsTotal`, `definitionsTotal`).

## Alternatives considered

- **Query-time textual search (grep/LIKE over files).** No schema change, but it repeats work on
  every query, matches comments and strings, has no enclosing symbol or call kind, cannot
  support impact or history reliably, and contradicts the deterministic, token-efficient
  posture. Rejected.
- **32 hand-written per-language tree-sitter query files.** Highest precision per grammar, but
  a large maintenance surface and a long tail of grammar-version drift. Rejected as the single
  mechanism; the config-driven node-type sets reuse `LANGUAGE_CONFIGS` and fall back to a
  generic identifier default.
- **Persisting token streams or source bodies for similarity.** Rejected: `symbol_fingerprints`
  keeps only a SimHash and count, so similar-code search adds no source duplication.

## Consequences

- **Positive:** usages, callers/callees, impact, tests, dead exports, cycles, hotspots,
  architecture, co-change, similar symbols, history, and a composite `explain` answer are
  available from the index with one deterministic call and explicit confidence.
- **Cost:** one extra parse pass over changed files plus one resolution pass over stored refs;
  a reference-only sweep when the symbol-name set changes; capped per file. Pruning is guarded
  — a walk missing more than max(3, 50% of the stored files), or an empty walk, is refused with a warning (so a 4-file store tolerates 3 deletions but refuses all 4)
  rather than wiping the store.
- **Meaning changes:** freshness now reads `checked_at` (empty store = 1.0); derived git
  relationships are capped at 200 per file; method symbols are captured. These are sanctioned
  and documented; every other existing output stays additive/unchanged.
- **Maintenance:** new language support is config, not a resolver fork. Query and analysis
  semantics (two-segment module keys, breaking-change thresholds, hotspot score, paging) are
  fixed contracts covered by tests, including a cross-surface consistency test that asserts
  CLI, MCP, dashboard, and library results agree.
