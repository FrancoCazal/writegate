# 0011. Cache only where allowed, and log a digest of the arguments

> **TL;DR:** The gateway caches a read only when a rule names the tool, because providers'
> terms restrict caching. The call log keeps a hash of the arguments, not the arguments, and
> never the results.

Accepted · November 2026

## Context

Caching saves quota, but Brave's terms forbid storing or caching search results beyond what the
application needs, and Google's Maps Grounding Lite makes the customer responsible for not
caching Maps content. Search queries are often personal, and a log of them is a liability.

## Decision

- Cache rules have `tools`, `ttlSeconds` (above 0) and `scope`: `shared`, the default, or
  `user`. A tool no rule names is never cached.
- Errors are never cached, writes never reach the cache, and entries are keyed by canonical
  arguments, so key order does not matter.
- Call log lines have time, user, tool, kind, outcome, upstream time, the limit that refused
  the call when one did, and `args`: a SHA-256 of the arguments by default, the arguments
  themselves with `args: "full"`, neither with `"none"`.
- The example caches Open-Meteo for 15 minutes and nothing from Brave or Google.

## Alternatives considered

- **Cache every read for a short time.** Breaks two providers' terms out of the box.
- **Log full arguments for debugging.** Available, off by default.

## Consequences

- The usage report can count calls, errors, cache hits and refusals per user and tool without
  knowing what anyone searched for.
- A rule is the operator's statement that the provider allows it; writegate cannot check that.
