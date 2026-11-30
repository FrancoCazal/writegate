# 0014. A zone per limit rule

> **TL;DR:** A limit rule may name an IANA time zone; its days and months are calendar periods in
> that zone, UTC by default. A day ends when the zone's clock says so, on a day with a clock
> change too.

Accepted · November 2026

## Context

[0010](0010-limits-count-what-reaches-the-upstream.md) counts days and months in UTC. A provider
that counts in its own zone starts its day at another hour: Google documents that the daily
quotas of APIs such as
[Geocoding](https://developers.google.com/maps/documentation/geocoding/usage-and-billing) are
refreshed at midnight Pacific time. A UTC day ends seven or eight hours before that, so a gateway
counting in UTC can let through up to two days' worth of calls within one of the provider's days.

## Decision

- A rule takes `timeZone`, an IANA name such as `America/Los_Angeles`. A name the runtime does
  not know is a configuration error.
- The day and month a call falls in are its date in that zone. The next period starts at the
  first instant whose date in the zone is the next day or month. It is found by searching, not
  by adding the zone's offset, because a zone that moves its clocks at midnight starts that day
  at 01:00, as Asunción did on 2023-10-01.
- Minutes and hours stay rolling windows: a zone changes nothing there.
- A refusal names the zone: "allows 100 calls per day (America/Los_Angeles)".
- On start, every line of the call log is offered to the limits, and each rule keeps what falls
  in its own current day and month. Reading from the start of the UTC month, as before, would
  drop the calls a zone east of UTC made in its month before the UTC month began, and in the
  first hours of a UTC month, those of a zone west of UTC whose month has not ended yet.

## Alternatives considered

- **A fixed offset per rule,** such as `-08:00`. Wrong for half the year wherever clocks change.
- **One zone for the whole gateway.** The providers behind one gateway need not count in the
  same zone.
- **The period's start from the zone's offset.** An hour off on a day whose midnight does not
  exist.

## Consequences

- The example configuration stays in UTC. Which zone each provider counts its quotas in is to be
  checked against the real APIs, with the rest of the example ([roadmap](../roadmap.md)).
- `writegate-mcp usage --month` still reports the UTC month.
- Runs over HTTP, which bound duplicate writes and the write limit, are still the user's UTC day
  ([0005](0005-the-same-call-twice-in-a-run-is-one-proposal.md)).
