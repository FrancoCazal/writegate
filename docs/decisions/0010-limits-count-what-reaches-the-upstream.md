# 0010. Limits count what reaches the upstream

> **TL;DR:** A call counts toward a limit when it reaches the upstream, whatever the upstream
> answers. Minutes and hours are rolling windows; days and months are calendar periods in UTC.
> A restart reads the month back from the call log.

Accepted · November 2026

## Context

Providers bill failed requests too, and count monthly quotas by calendar month. A gateway that
counted only successes, or reset on restart, would overspend a free tier without noticing.

## Decision

- A rule has `tools` (a pattern), `scope` (`user`, the default, or `all`) and any of
  `perMinute`, `perHour`, `perDay`, `perMonth`. `scope: "all"` counts everyone together, which
  is how a monthly quota the gateway pays once is kept.
- `take` counts the call just before the upstream is called; a cached answer counts nothing.
- A refusal reaches nothing and tells the model when the next call fits, for example "The next
  call fits in 23 s."
- A write the limits would refuse is refused before the person is asked; it is counted only
  when it runs.
- On start, `writegate-mcp` reads this month's call log and counts the lines that reached the
  upstream (`ok` and `error`). Without a call log it warns that daily and monthly limits start
  from zero.

## Alternatives considered

- **Count only successes.** Undercounts what the provider bills.
- **Each provider's own zone,** as switchboard tracks for model providers. Here every period is
  UTC, which can be hours off for a provider that counts in its own zone; a zone per rule is on
  the [roadmap](../roadmap.md).
- **A database for the counts.** The call log already has every line needed.

## Consequences

- Limits live in one process: two gateways behind a load balancer count apart.
- A call that fails before reaching the upstream, such as a refused write, costs nothing.
