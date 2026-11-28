# 0006. A tool is a write unless said otherwise

> **TL;DR:** The MCP proxy treats every upstream tool as a write, needing approval, unless the
> configuration marks it `read` or `hide`. The upstream's own `readOnlyHint` counts only with
> `trustReadOnlyHints: true`.

Accepted · November 2026

## Context

The proxy sits in front of servers writegate did not write. MCP lets a server annotate a tool
`readOnlyHint: true`, but the annotation is the server's claim: a buggy or hostile server can
mark a delete as read-only.

## Decision

- Per upstream, `tools` maps a tool name to `read`, `write` or `hide`, or to an object with
  `authorize`, `validate`, `snapshot`, `summarize` and `dedupe` from code.
- A tool without an entry is a write, unless `trustReadOnlyHints` is on and the server marks
  it read-only.
- A write's description gains "This action runs only after a person approves it.", and its
  output schema is dropped, since its result may be the proxy's message instead.
- Upstream names are letters, digits, `_` and `-`; tools appear as `<upstream>__<tool>`.

## Alternatives considered

- **Trust the annotations by default.** One wrong annotation turns a write into a silent call.
- **Read unless said otherwise.** Shorter configurations, and every new tool an upstream adds
  would run without asking.

## Consequences

- A new upstream starts out asking about everything; the configuration says what to relax.
- The tool list is read once at start, so a tool the upstream adds later appears only after a
  restart ([roadmap](../roadmap.md)).
