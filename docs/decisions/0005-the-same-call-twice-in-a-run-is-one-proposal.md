# 0005. The same call twice in a run is one proposal

> **TL;DR:** Within one run, a write with the digest of a live proposal is that proposal, not a
> new one. A run may hold at most 20 live proposals.

Accepted · November 2026

## Context

Models loop. After a "waiting for approval" answer, a model often calls the same tool again,
and after an error it may call it five times. Each call becoming its own prompt buries the
person in duplicates, and approving all of them writes five times.

## Decision

- `runId` is one conversation or agent run, given by the caller.
- `insert` refuses a proposal whose digest matches one in the run with status `pending`,
  `executing`, `executed` or `failed`; the caller gets that proposal's answer, marked
  `duplicate`.
- The same four statuses count toward `maxWritesPerRun` (20); past it, writes are denied with
  `write_limit`.
- A tool where two identical writes are meant sets `dedupe: "none"`.

## Alternatives considered

- **Deduplicate by time window.** Arbitrary, and wrong at both ends.
- **Let the model see an error for duplicates.** It tends to retry with slightly different
  arguments, which is worse.

## Consequences

- Once a write ran, the model calling it again gets the result instead of a new prompt; the
  MCP proxy relies on this when the approval happened on the page.
- `rejected`, `expired` and `stale` proposals are not live: the same call made again is asked
  about again.
- In `writegate-mcp` over HTTP, a run is one user's UTC day.
