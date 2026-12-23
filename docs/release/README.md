# Release records

Evidence behind a release: gate runs, measurements, review closure. The user-visible change list
is the one in [../../CHANGELOG.md](../../CHANGELOG.md); this directory does not repeat it.

## 0.4.0 (2026-12-23)

| File | What it answers |
|---|---|
| [v0.4.0-verification.md](v0.4.0-verification.md) | Did the release gate pass, with which tools and counts? |
| [0.4.0-review-closure.md](0.4.0-review-closure.md) | What did the four reviews find, and what closed or deferred each finding? |
| [0.4.0-recall-measurement.md](0.4.0-recall-measurement.md) | What do the tool-surface and per-task token numbers measure, and how? |
| [0.4.0-real-project-validation.md](0.4.0-real-project-validation.md) | How did it behave on real repositories (time, memory, findings)? |
| [0.4.0-release-handoff.md](0.4.0-release-handoff.md) | How is it published (pre-publish runbook; historical after the release) |
| [0.4.0-review-backlog.md](0.4.0-review-backlog.md) | The ledger of once-deferred review items; every item is closed in 0.4.0 |

Superseded material moved to [../archive/](../archive/): the 0.4.0 follow-up plan and the red/green
evidence transcript.

## Release checklist

1. **Version:** bump `package.json` (`version`) in the release PR. The plugin manifest, `.mcp.json`
   pins, hook commands and skill command follow it; `tests/plugin.test.ts` fails on drift. There is
   no separate version file.
2. **Changelog:** move the `[Unreleased]` entries into a new `## [x.y.z] — YYYY-MM-DD` section and
   leave `[Unreleased]` empty at the top; add the compare link at the bottom. The date is the
   publish date.
3. **Merge, then tag:** `git tag -a vx.y.z -m "deepindex x.y.z" && git push origin vx.y.z`. The tag
   must equal `package.json` exactly; the `release` job refuses a mismatch.
4. **CI publishes and releases:** the `Release` workflow verifies the tag, publishes with
   provenance, then creates or updates the GitHub release whose body is that changelog section
   (falling back to generated notes only if the section is missing). The release step is gated on
   the registry containing the version and on `verify` passing, not on the publish step's
   conclusion, so a version published by hand still gets its release; it is idempotent, so a re-run
   ends with the same notes. Nothing rewrites the changelog or the version automatically, so a
   release is always the content that was reviewed.
5. **Evidence:** add the release record under `docs/release/` (gate results, measurements, review
   closure) and link it from the PR description.
