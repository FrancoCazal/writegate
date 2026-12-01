# 0012. A small core and optional adapters

> **TL;DR:** The core needs only Zod. The AI SDK adapter, the MCP proxy and gateway, and the
> Postgres store are separate exports, and the packages they need are optional peer
> dependencies.

Accepted · November 2026

## Context

Most apps use one way in. An app on the AI SDK should not install the MCP SDK, and a server
using the MCP proxy should not need `ai`. The safety logic should be the same in every case.

## Decision

- `writegate`: the guard, the memory store, the types.
- `writegate/ai-sdk`, `writegate/mcp`, `writegate/postgres`: each adapter, built on the same
  guard.
- `ai`, `@modelcontextprotocol/client`, `@modelcontextprotocol/server` and `zod` are peer
  dependencies, the first three optional.
- The Postgres store takes any client with `query` and `transaction`: PGlite has that shape as
  it is, and `fromPgPool` adapts a `pg` pool.

## Alternatives considered

- **One package per adapter.** Cleaner dependencies, more to version and release while it is
  this young.
- **Bundle the adapters' dependencies.** Two copies of the AI SDK in one app break its types.

## Consequences

- One package to publish. Until 0.5.1 it installed from GitHub, and npm built it on install;
  since 0.5.1 it is on npm.
- The benchmarks run on the same guard as the adapters, so they test what apps use.
