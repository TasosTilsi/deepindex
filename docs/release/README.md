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

**For the next release:** add `docs/release/<version>/` (or `<version>-*.md` alongside these),
link it from the PR description, and keep the summary in `CHANGELOG.md` only.
