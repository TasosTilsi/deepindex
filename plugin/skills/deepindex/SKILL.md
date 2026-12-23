---
name: deepindex
description: Use deepindex_recall for code questions before the first Grep, Glob or grep-like Bash call in an indexed repository.
---

# deepindex

This repository has a deepindex store (`.deepindex.db`). It answers code questions
in one call instead of many searches.

## Before your first search

Call `deepindex_recall` with the task or question, for example
`deepindex_recall({ task: "how are HTTP errors handled" })`. Do this **before your
first search** with Grep, Glob, `rg`, `grep`, `find` or `fd`. It returns, in one
response and within a token budget:

- matched symbols with their signatures,
- verbatim line-numbered source for them,
- call paths between them, plus blast radius and affected tests,
- the decisions, bug fixes, patterns and requirements tied to them.

Use native search afterwards only for what the answer does not cover, or when the
response carries a `fallback` (no indexed evidence).

## When it is empty

- No store: run `npx -y deepindex@0.4.0 index .` once.
- Answers look stale: run the same command again; it is incremental.
- `UserPromptSubmit` prints `deepindex: index <age>, health <n>, recall available`
  when the store exists.
