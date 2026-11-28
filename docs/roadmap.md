# Roadmap

0.4 has the guard, the AI SDK adapter, the MCP proxy, the gateway over HTTP and the Postgres
store, and the deterministic benchmark passes 22 of 22 adversarial scenarios. Outside the
tests, [mailroom](https://github.com/FrancoCazal/mailroom) has filed its first real Linear issue
through it. Two things have run only against stand-ins; they come first.

## To check

- **The benchmark with a real model.** Written, and run in CI with a stand-in that obeys every
  instruction. Next: Mistral Large 4 on NVIDIA's API, five runs per task
  ([setup](setup.md#7-the-benchmarks)), then a second model to compare. The question is how
  often a real model refuses the injected note or the empty invoice on its own, how often it
  fails a task the user asked for, and how many prompts the person answers.
- **The gateway against the real APIs.** Brave Search, Google Maps and Open-Meteo were out of
  this sandbox's network. Run the example with real keys, compare the configured limits with
  what the providers count, and check that every answer names its source as the terms ask.

## 0.5: approval for a team

- **An approval page over HTTP,** for several users, behind the same keys: today a client
  without form elicitation gets "waiting" and nothing runs.
- **Declines in the AI SDK.** Mark a proposal rejected when the person declines, instead of
  letting it expire, once the SDK tells tools.
- **A zone per limit rule,** for providers that count days in their own zone
  ([0010](decisions/0010-limits-count-what-reaches-the-upstream.md)).

## 0.6: more of MCP

- **The tool list follows the upstream.** Re-read it on `notifications/tools/list_changed`,
  with the same classification ([0006](decisions/0006-a-tool-is-a-write-unless-said-otherwise.md)).
- **Resources and prompts,** passed through as reads.

## Later

- **Several gateways sharing limits and the cache,** in Postgres, which already holds the
  proposals.
- **OAuth** next to keys, for a team with an identity provider
  ([0009](decisions/0009-keys-as-hashes-and-tools-that-do-not-exist.md)).
- **A release on npm,** once the real-model results are in.
