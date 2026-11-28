# 0002. Check before asking, and again before running

> **TL;DR:** `authorize` and `validate` run before a person is asked, so a call that cannot go
> ahead never reaches them. They run again after the approval, together with a fresh snapshot
> of the state the write depends on; if anything changed, the write is refused as stale.

Accepted · November 2026

## Context

A person asked to approve something that breaks a rule will often approve it anyway, and a
prompt for a call the user was never allowed to make should not exist at all. And an approval
can arrive minutes after the proposal: the invoice may have been finalized by someone else, the
user's permissions may have changed.

## Decision

- Order in `guard.call`: schema, `authorize`, then for a write `validate`. Any failure is
  `denied` with a reason and the issues, and is in the audit log. No proposal is created.
- A write tool may define `snapshot(input)`: the data its write depends on. Its SHA-256 is
  kept in the proposal.
- After the approval wins its claim, `authorize`, `validate` and `snapshot` run again. A
  changed snapshot, a new issue or a lost permission moves the proposal to `stale`, and the
  tool is not called.
- If the re-check itself throws, the proposal is `failed` without having reached the tool, and
  a retry re-checks again.
- A retry of a proposal that already reached the tool skips the re-check: its own first
  attempt may have written, and the state would no longer match. The idempotency key keeps that
  retry from writing twice ([0004](0004-one-idempotency-key-per-proposal.md)).

## Alternatives considered

- **Check only at approval.** The person sees prompts for calls that were never going to run.
- **Lock the data while the prompt waits.** Holds a lock for minutes on another system's data,
  which writegate does not own.

## Consequences

- The stale-state scenarios in the benchmark pass; the naive approval passes neither.
- A tool's checks run twice per write, so they should be cheap and free of side effects.
- A tool without `snapshot` gets no stale check; the tool author decides what "the same state"
  means.
