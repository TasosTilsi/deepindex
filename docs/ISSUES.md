# Known issues and limitations

Current for **0.4.0**. This page lists what is deliberately accepted today; everything else is
either fixed (see [../CHANGELOG.md](../CHANGELOG.md)) or tracked as a GitHub issue.

**Reporting a new issue:** [open a GitHub issue](https://github.com/TasosTilsi/deepindex/issues).
The historical 0.3.x integration ledger, including the evidence for each closed item, is in
[archive/ISSUES-0.3.x-history.md](archive/ISSUES-0.3.x-history.md).

## Accepted limitations

- **Default exports are not modelled.** An import of a default export is never claimed `exact`;
  it stays `heuristic` or `unresolved` rather than guessing.
- **A namespace is not import-reachable by name.** Its members are indexed and `Namespace.member`
  resolves, but `import { x } from './ns'` style name-proofs do not apply to a namespace container.
- **Call resolution is deliberately conservative.** Only `exact` when a same-file span or a named
  import proves the target; receiver-typed and unique-name links are `heuristic`; anything
  ambiguous is `unresolved`. A wrong `exact` is treated as worse than no answer.
- **The dashboard is loopback-only and unauthenticated by design.** `serve` refuses every
  non-loopback host; remote access needs a reverse proxy with its own auth.
- **The dashboard has no React component tests.** Its API, build and serve behaviour are covered;
  visual behaviour is verified by inspection.
- **Semantic search is optional weight.** The transformer runtime ships as an optional dependency
  (`--omit=optional` skips it); without a cached model every surface degrades to lexical.
- **A repository-supplied `[semantic] model_path` is never auto-loaded.** Use
  `deepindex embed` / `semantic setup --model-path`, or set `DEEPINDEX_MODEL_PATH`.
- **MCP lists one tool by default.** `deepindex_recall`; the other 13 return with
  `DEEPINDEX_MCP_TOOLS=all`. This is a cost decision, not a missing feature.
