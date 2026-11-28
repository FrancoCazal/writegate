# 0004. One idempotency key per proposal

> **TL;DR:** Every proposal gets `writegate:<proposal id>` as its idempotency key, passed to the
> tool on every attempt. A retry after a lost response sends the same key, so a system that
> honors it writes once.

Accepted · November 2026

## Context

A write can commit downstream and then time out on the way back. The caller cannot tell it
from a write that never happened, and the natural retry writes twice. writegate cannot fix that
alone: only the downstream system knows whether it already did the work.

## Decision

- The key is generated with the proposal and stored in it; `execute` gets it as
  `ctx.idempotencyKey`.
- `guard.retry` runs a `failed` proposal again with the same key.
- The MCP proxy passes it to the upstream in `_meta["writegate/idempotencyKey"]`, since MCP has
  no standard field for it.

## Alternatives considered

- **A key per attempt.** Each retry would look new downstream.
- **A key derived from the digest.** Two separate approvals of the same arguments, on purpose,
  would collide.

## Consequences

- With an API that honors keys, such as the benchmark's billing API, the retry scenarios pass.
- With one that does not, a retry after a timeout that committed writes again. The README says
  so under "What it does not do".
- MCP upstreams avoid double writes only if they read the `_meta` field.
