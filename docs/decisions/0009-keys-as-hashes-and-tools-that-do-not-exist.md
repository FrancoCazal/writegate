# 0009. Keys as hashes, and tools that do not exist

> **TL;DR:** The gateway's configuration holds only the SHA-256 of each key. A user sees only
> the tools their patterns allow; any other tool answers exactly as one that does not exist.

Accepted · November 2026

## Context

The gateway puts paid API keys behind one URL for several people and agents. Its configuration
should be safe to commit, and a key should reveal nothing about what other keys can do.

## Decision

- `writegate-mcp key <name>` generates `wg_` and 32 random bytes, prints the key once on stdout
  and the configuration entry on stderr. Only `sha256:<hex>` is stored.
- Requests carry `Authorization: Bearer wg_...`; the key is hashed and compared with the users'
  hashes. A missing or wrong key gets 401.
- `users.<name>.tools` lists patterns with `*`, all tools by default. `tools/list` filters by
  them; a call to a tool outside them answers "No such tool." and is logged as `denied`.
- The user the key names is the actor for the guard, the limits and the call log.

## Alternatives considered

- **Keys in plain text in the configuration.** A leaked file leaks every key.
- **OAuth.** The right answer for a team with an identity provider, and much more to run for
  one person and a few agents ([roadmap](../roadmap.md)).
- **"Forbidden" for tools outside a user's patterns.** Tells the caller the tool exists.

## Consequences

- A lost key cannot be recovered, only replaced.
- Adding or removing a user means editing the configuration and restarting.
