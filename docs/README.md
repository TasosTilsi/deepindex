# DeepIndex documentation

Start here. Each question has one canonical answer; if two files disagree, the canonical file
wins and the other is a bug.

## Reading path

| Question | Read |
|---|---|
| What is this, and why does it exist? | [../README.md](../README.md), then [DESIGN.md](DESIGN.md) |
| How do I install and use it? | [USAGE.md](USAGE.md) |
| What is known to be broken or limited? | [ISSUES.md](ISSUES.md) |
| What changed, and when? | [../CHANGELOG.md](../CHANGELOG.md), [release/](release/) |
| Why was it built this way? | [adr/](adr/) |
| How was a release verified? | [release/v0.4.0-verification.md](release/v0.4.0-verification.md) |
| Old plans, specs and issue ledgers | [archive/](archive/) — historical, not current |

## Canonical sources

- **CLI, config, MCP surface, harness install, exit codes:** [USAGE.md](USAGE.md).
- **Architecture, data model, retrieval, repair:** [DESIGN.md](DESIGN.md).
- **Decisions that outlive a release:** [adr/](adr/); each ADR has a status, and superseded ones
  say so.
- **Release notes:** the root [CHANGELOG.md](../CHANGELOG.md) is the one place for user-visible
  changes. `docs/release/` holds the evidence behind a release (gate runs, measurements, review
  closure), not a second changelog.
- **Known limitations:** [ISSUES.md](ISSUES.md) lists what is accepted today and links to GitHub
  issues for new reports. Historical issue ledgers live in the archive.

## Maintenance rules

1. **Every user-visible change gets a `CHANGELOG.md` entry in the same PR**, under `[Unreleased]`.
   At release time that section is renamed and dated, a new `[Unreleased]` is opened, and
   `package.json` version is bumped in the same PR; the tag must match it. Nothing rewrites these
   files automatically — the checklist is in [release/README.md](release/README.md).
2. **A release gets a record under `docs/release/`** when it ships: gate results, measurements and
   the review closure. Link it from the PR description, not from a second list.
3. **A decision that will outlive one release gets an ADR.** Update an ADR's status when a later
   decision supersedes it; never edit an accepted ADR's reasoning.
4. **Archive, don't delete.** Finished plans, specs, ledgers and design exports move to
   [archive/](archive/) with a one-line reason in [archive/README.md](archive/README.md). The
   archive is history: do not update it, and do not link it as current documentation.
5. **One fact, one file.** If a number or claim appears in two documents, one of them should link
   to the other instead of repeating it.
