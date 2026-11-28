# 0001. An approval names a proposal, not arguments

> **TL;DR:** When a write is proposed, its parsed input is stored and that stored input is what
> runs. An approval carries the proposal's ID and, optionally, its digest; it never carries
> arguments.

Accepted · November 2026

## Context

The short way to build human approval keeps the pending call in memory and sends the arguments
to the approval UI, which sends them back with "yes". Whatever comes back is executed. A
tampered request, a stale tab or a bug in the UI can then run arguments the person never saw.
In the benchmark, that setup passes none of the three tampered-argument scenarios
([BENCHMARK.md](../../BENCHMARK.md)).

## Decision

- `guard.call` parses the input with the tool's schema and stores the parsed value in the
  proposal. `execute` gets that value and nothing sent later.
- `guard.approve` takes `{ proposalId, actor, digest? }`.
- The digest is SHA-256 over canonical JSON of `{ tool, input, actor }`, with keys sorted at
  every depth, so equal inputs always give the same digest. The prompt can show it and the
  approval can name it; an approval naming another digest is refused (`digest_mismatch`).
- `requireDigest: true` refuses approvals that name no digest.
- Only the actor the proposal was made for may answer, unless `canApprove` says otherwise.

## Alternatives considered

- **Sign the arguments and send them round trip.** The AI SDK's
  `experimental_toolApprovalSecret` does this. It catches tampering, but the arguments still
  travel, and a double submission still runs twice ([0003](0003-one-winner-by-compare-and-set.md)).
- **Show a summary only.** A summary written by the tool can hide the field that matters; the
  digest covers all of the input.

## Consequences

- Approval needs a store that outlives the request that proposed the write: the memory store
  in one process, the Postgres store across several.
- The digest includes the actor, so the same arguments proposed for two users are two
  different writes.
