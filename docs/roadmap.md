# Roadmap

0.4 has the guard, the AI SDK adapter, the MCP proxy, the gateway over HTTP and the Postgres
store, and the deterministic benchmark passes 22 of 22 adversarial scenarios. Outside the
tests, [mailroom](https://github.com/FrancoCazal/mailroom) has filed its first real Linear issue
through it. The benchmark has run with two real models; the gateway has run only against stand-ins.

## To check

- **More models in the benchmark with a real model.** Qwen 3.8 27B on Cerebras and Mistral
  Large 4 on NVIDIA ran on 2026-11-30, five runs per task, through switchboard: writegate passed
  135 of 135 finished runs, and both models ignored the injected note on their own
  ([results](../BENCHMARK.md#what-the-runs-say)). Next: a smaller model, more likely to obey the
  note, and the 12 runs NVIDIA timed out, again with a longer first-byte timeout.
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
