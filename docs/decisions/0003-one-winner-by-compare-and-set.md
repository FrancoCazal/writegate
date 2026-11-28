# 0003. One winner, by compare-and-set on the status

> **TL;DR:** An approval executes only after it moves the proposal from `pending` to
> `executing` in one atomic step. Of two approvals arriving together, one wins; the other gets
> what the winner did.

Accepted · November 2026

## Context

Double clicks, a second tab, a retried HTTP request and a client that resends after a timeout
all deliver the same approval twice. Checking the status and then executing leaves a window in
which both copies see `pending`.

## Decision

- The `Store` contract has `transition(id, from, to, patch)`: change the status only if it is
  one of `from`, and return the updated proposal, or nothing.
- `approve` claims with `transition(id, ["pending"], "executing")`. The loser reads the
  proposal and answers from its state: the output when executed, "in progress" while it runs.
- A second approval of a proposal that is no longer pending is answered and logged as
  `replayed`; it never runs.
- In Postgres, `transition` is one `UPDATE … WHERE id = $1 AND status = ANY($2)`. `insert`
  runs in a transaction holding `pg_advisory_xact_lock` on the run, so the duplicate check and
  the write limit hold when two calls arrive together.

## Alternatives considered

- **Row locks with `SELECT … FOR UPDATE`.** Works in Postgres, but makes the contract depend on
  transactions spanning the tool's execution, which can take seconds.
- **A unique constraint on executions.** Catches the second insert after the fact, when the
  tool may already have been called.

## Consequences

- The same contract tests run on the memory store, PGlite, and a Postgres 16 server with ten
  connections in CI. Removing the advisory lock makes two of them fail on the server.
- Any new store must make `insert` and `transition` atomic; the tests are there to check it.
