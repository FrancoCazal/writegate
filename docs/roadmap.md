# Roadmap

0.5 has the guard, the AI SDK adapter, the MCP proxy, the gateway over HTTP with an approval page
for several people, and the Postgres store, and the deterministic benchmark passes 22 of 22
adversarial scenarios. Outside the tests, [mailroom](https://github.com/FrancoCazal/mailroom) has
filed its first real Linear issue through it. The benchmark has run with two real models; the
gateway has run only against stand-ins.

## Done in 0.5: approval for a team

- **An approval page over HTTP,** behind the same keys. The gateway serves `/approvals`, where
  each person signs in with the key their client sends and approves, rejects or retries the
  writes they may answer; `users.<name>.approvers` gives an agent's writes to a person, and the
  agent's client is not asked ([0013](decisions/0013-an-approval-page-behind-the-gateways-keys.md)).
  The tests sign in, approve, reject and retry with Node's `fetch` as the browser against
  `serveHttp`, and sign in and approve an agent's write against `writegate-mcp` started as a
  process.
- **A zone per limit rule,** for providers that count days in their own zone
  ([0014](decisions/0014-a-zone-per-limit-rule.md)). The tests count days and months in Los
  Angeles and Tokyo, across a clock change, and on a day in Asunción that began at 01:00.

## Done in 0.5.1: on npm

- **The package on npm,** after the benchmark with real models of 2026-11-30. The code is
  0.5.0's; the package names its repository, so the npm page links to it and shows the banner.

## Waiting on the AI SDK

- **Declines in the AI SDK.** Marking a proposal rejected when the person declines needs the SDK
  to tell the tool, and with `ai` 7.0.183 it does not: it answers the declined call with
  `execution-denied` and calls neither `execute` nor the tool's approval function. A test in
  [`test/ai-sdk.test.ts`](../test/ai-sdk.test.ts) pins that. The decline is then only in the
  message history the browser sends; reading it there would put a second reading of that history
  next to the SDK's, which could disagree with it. Until the SDK tells tools, a declined proposal
  stays pending until it expires, and the same call made again in the run is asked about again.

## To check

- **More models in the benchmark with a real model.** Qwen 3.8 27B on Cerebras and Mistral
  Large 4 on NVIDIA ran on 2026-11-30, five runs per task, through switchboard: writegate passed
  135 of 135 finished runs, and both models ignored the injected note on their own
  ([results](../BENCHMARK.md#what-the-runs-say)). Next: a smaller model, more likely to obey the
  note, and the 12 runs NVIDIA timed out, again with a longer first-byte timeout.
- **The gateway against the real APIs.** Brave Search, Google Maps and Open-Meteo were out of
  this sandbox's network. Run the example with real keys, compare the configured limits with
  what the providers count, in which zone included, and check that every answer names its
  source as the terms ask.
- **The approval page with people, behind TLS.** No one has signed in to it from a browser yet:
  how browsers treat its cookies and `Origin` checks behind a real TLS proxy is still to see.

## 0.6: more of MCP

- **The tool list follows the upstream.** Re-read it on `notifications/tools/list_changed`,
  with the same classification ([0006](decisions/0006-a-tool-is-a-write-unless-said-otherwise.md)).
- **Resources and prompts,** passed through as reads.

## Later

- **Several gateways sharing limits, the cache and the page's sessions,** in Postgres, which
  already holds the proposals.
- **OAuth** next to keys, for a team with an identity provider
  ([0009](decisions/0009-keys-as-hashes-and-tools-that-do-not-exist.md)).
