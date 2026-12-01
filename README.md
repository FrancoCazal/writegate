![writegate](docs/brand/banner-1280x320.png)

# writegate

A safety layer for the writes an AI agent makes. A tool call that changes something is checked,
shown to a human, and executed exactly once, with the arguments the human saw.

TypeScript, Node 22 or later. Zod is the only dependency of the core. The
[Vercel AI SDK adapter](#vercel-ai-sdk) needs `ai`, the [MCP proxy](#mcp-proxy) and the
[gateway](#mcp-gateway) the MCP TypeScript SDK, and the [Postgres store](#postgres-store) a
Postgres client.

> **Status: 0.5.1, on npm.** The core, an adapter for the Vercel AI SDK, an MCP proxy that
> also serves over HTTP as a gateway with keys, limits, a cache, a call log and an approval page
> for several people, a Postgres store and two benchmarks are here. With real models (Qwen 3.8
> 27B on Cerebras, Mistral Large 4 on NVIDIA), writegate passed every run that finished, 135 of
> 135, against 80 of 135 for the AI SDK's own approval ([results](BENCHMARK.md#what-the-runs-say)).
> The gateway has not run in front of the real Brave, Google Maps and Open-Meteo APIs yet: see
> [What is missing](#what-is-missing).

## The problem

Most agent frameworks execute a tool call when the model makes it. The common fix is to ask a
human first, and the short way to build that leaves holes: the approval request can carry other
arguments than the prompt showed, two clicks run the tool twice, a timeout followed by a retry
writes twice, and nothing checks that the data is still what it was when the human looked.

[The benchmark](BENCHMARK.md) plays 22 such cases against three setups. Scenarios passed:

| | raw tool calls | naive approval | writegate |
|---|---|---|---|
| Adversarial scenarios | 7/22 | 8/22 | 22/22 |
| Legitimate tasks | 7/7 | 7/7 | 7/7 |

The benchmark is deterministic: a script plays the model and the human, so it tests the layer,
not a model. It says what happens *when* a model makes a bad call, not how often one does. A
[second benchmark](BENCHMARK.md#with-a-real-model) has a real model choose the calls.

## How a write goes through

```
model calls a tool
   └─ schema ─ authorize ─ validate ──▶ refused, the human is never asked
        └─ proposal: input frozen, digest computed, state snapshot taken
             └─ human approves ──▶ re-authorize, re-validate, compare snapshot
                  └─ execute once, with an idempotency key
```

1. **Before the human is asked.** The input is parsed with the tool's schema. `authorize` says
   whether this user may make the call, `validate` applies the rules a schema cannot express.
   A call that fails any of them is refused, and no prompt is shown.
2. **The proposal.** The parsed input is stored. That stored input is what executes: an
   approval carries a proposal id, never arguments. Its digest (sha256 over tool, input and
   user) is what the prompt can show and the approval can name.
3. **The approval.** Only the user the proposal was made for can answer it, unless you say
   otherwise. A proposal expires. Before executing, `authorize` and `validate` run again and the
   tool's `snapshot` is compared with the one taken at proposal time: if the data changed, the
   write is refused as stale.
4. **The execution.** One caller wins a compare-and-set on the proposal's status, so two
   approvals arriving together execute once. The tool gets an idempotency key that stays the
   same across retries, to send downstream.
5. **Afterwards.** A second approval gets the first one's result. The same call made again in
   the same run is the same proposal. Every step is in an audit log.

## Example

```ts
import { z } from "zod";
import { createGuard, readTool, writeTool } from "writegate";

const guard = createGuard({
  tools: {
    list_invoices: readTool({
      input: z.object({ customerId: z.string() }),
      authorize: (input, ctx) => customers.ownedBy(ctx.actor, input.customerId),
      execute: (input) => billing.listInvoices(input.customerId),
    }),

    finalize_invoice: writeTool({
      input: z.object({ invoiceId: z.string() }),
      authorize: (input, ctx) => invoices.ownedBy(ctx.actor, input.invoiceId),
      validate: async (input) => {
        const invoice = await billing.getInvoice(input.invoiceId);
        return invoice.status === "draft"
          ? []
          : [{ code: "not_draft", message: "Only a draft is finalized." }];
      },
      // If this differs when the approval arrives, the write is refused.
      snapshot: async (input) => {
        const { status, total, lines } = await billing.getInvoice(input.invoiceId);
        return { status, total, lines };
      },
      summarize: (input) => `Finalize ${input.invoiceId}. This cannot be undone.`,
      execute: (input, ctx) =>
        billing.finalize(input.invoiceId, { idempotencyKey: ctx.idempotencyKey }),
    }),
  },
});

// The model made a tool call. `actor` is the signed-in user, not model output.
const result = await guard.call({
  tool: "finalize_invoice",
  input: { invoiceId: "in_123" },
  actor: user.id,
  runId: conversation.id,
});

if (result.status === "pending_approval") {
  // Show result.proposal.summary and result.proposal.input to the user. Later:
  await guard.approve({
    proposalId: result.proposal.id,
    actor: user.id,
    digest: result.proposal.digest,
  });
  // or: await guard.reject({ proposalId: result.proposal.id, actor: user.id });
}
```

Every method answers with a `GuardResult`: `executed`, `pending_approval`, `in_progress`,
`failed` or `denied` with a reason. Each is safe to hand back to the model as the tool's result.

| Method | What it does |
|---|---|
| `guard.call` | A tool call from the model. A read executes. A write becomes a proposal. |
| `guard.approve` | Re-checks the proposal and executes it, once. |
| `guard.reject` | Closes the proposal. A later approval is refused. |
| `guard.retry` | Runs a failed proposal again, with the same idempotency key. |
| `guard.findCall` | The proposal a tool call became, by the id the framework gave the call (`callId` in `guard.call`). |

Options of `createGuard`: `approvalTtlMs` (15 minutes), `maxWritesPerRun` (20),
`requireDigest` (off), `canApprove`, `store`, `clock`.

## Vercel AI SDK

`aiSdkTools` turns writegate tools into AI SDK tools. Writes go through the SDK's own approval
flow, so `tool-approval-request` parts reach your UI as they would without writegate:

```ts
import { convertToModelMessages, createUIMessageStreamResponse, streamText, toUIMessageStream } from "ai";
import { aiSdkTools } from "writegate/ai-sdk";

export async function POST(request: Request) {
  const { messages, chatId } = await request.json();
  const user = await currentUser(request);

  // A new one per request is fine: what it needs to remember is in the guard's store.
  const { tools, toolApproval } = aiSdkTools({
    guard,             // createGuard({ tools: billingTools, store })
    tools: billingTools,
    actor: user.id,    // from the session, never from the messages
    runId: chatId,
  });

  const result = streamText({
    model,
    messages: await convertToModelMessages(messages),
    tools,
    toolApproval,
  });
  return createUIMessageStreamResponse({ stream: toUIMessageStream({ stream: result.stream, tools }) });
}
```

What it adds to the SDK's approval flow:

- **The call that runs is the one the person was asked about.** After an approval, the SDK
  runs the tool call that the next request's message history carries, and that history comes
  from the browser. By default, a call whose arguments changed in between runs with the new
  arguments. The SDK's `experimental_toolApprovalSecret` signs approval requests and catches
  that. Here, asking for the approval creates a proposal bound to the tool call's id, and the
  call that runs must have that proposal's digest. A history that claims an approval the guard
  never asked for is refused too.
- **It runs once.** With or without the signature, an approval that reaches the server twice,
  after a double click or a retried request, runs the tool twice in the SDK's flow. Here the
  second one gets the first one's result.
- **The tool's checks run before the person is asked, and again before it executes.** A call
  that fails `authorize` or `validate` is denied without a prompt. A write whose `snapshot`
  changed while the prompt waited is refused as stale.

Each of these is a test in [`test/ai-sdk.test.ts`](test/ai-sdk.test.ts), the SDK's own
behavior included.

With `approval: "external"`, a write answers the model that it is waiting, and your app
approves it with `guard.approve`, as in [the example](#example).

Two things to know. The binding between a tool call and its proposal is in the guard's store, so
an app with more than one process needs a shared store, such as the
[Postgres store](#postgres-store). And the SDK does not tell tools when the person declines: with
`ai` 7.0.183 it answers the declined call itself, and neither `execute` nor the tool's approval
function runs, so the proposal stays pending until it expires, and the model making the same call
again in the run is asked about again. A test pins this, and the
[roadmap](docs/roadmap.md#waiting-on-the-ai-sdk) says why the adapter does not read the decline
from the message history instead.

## MCP proxy

`writegate-mcp` puts writegate in front of other MCP servers. An MCP client, such as Claude
Desktop, Cursor or VS Code, connects to the proxy instead of to the servers. Reads pass through.
A write becomes a proposal, the person approves the exact arguments, and the upstream tool runs
once.

```
MCP client ──stdio──▶ writegate-mcp ──stdio──▶ upstream MCP servers
                         │
                         └─ approval: a form in the client, or a local page
```

**Configuration.** A JSON file lists the upstream servers, as an MCP client's configuration
would:

```json
{
  "upstreams": {
    "brave": {
      "command": "npx",
      "args": ["-y", "@brave/brave-search-mcp-server"],
      "env": { "BRAVE_API_KEY": "${BRAVE_API_KEY}" },
      "trustReadOnlyHints": true
    },
    "notes": {
      "command": "node",
      "args": ["examples/notes-server.mjs"],
      "tools": { "list_notes": "read", "clear_notes": "hide" }
    }
  }
}
```

| Key | Meaning |
|---|---|
| `upstreams.<name>` | A server to start. Its tools appear as `<name>__<tool>`. |
| `env` | Its environment. `${NAME}` takes the value from the proxy's own environment. |
| `tools` | `read`, `write` or `hide` per tool. |
| `trustReadOnlyHints` | Treat tools the server annotates `readOnlyHint: true` as reads. Off by default: the annotation is the server's claim, and a tool is a write unless said otherwise. |
| `actor` | The user the proxy acts for. Default: the operating system user. |
| `approval` | `elicit` (default) asks through the client when it can show a form. `external` always waits for the approval page. |
| `approvalPage` | `{ "port": 4319 }` (default) or `false`. Over HTTP the page is `/approvals` on the gateway, and `port` is not used. |
| `approvalTtlMinutes`, `maxWritesPerSession` | 15 and 20 by default. |

**Running it.** Build, then point the client at the proxy. For Claude Desktop, in
`claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "writegate": {
      "command": "node",
      "args": ["/path/to/writegate/dist/mcp/cli.js", "--config", "/path/to/writegate.config.json"],
      "env": { "BRAVE_API_KEY": "..." }
    }
  }
}
```

**Approval.** When the client supports form elicitation, the proxy asks there: the person sees
the tool, the arguments and the digest, and answers yes or no. When it does not, the tool call
answers that the write is waiting, and the proxy serves a page on `127.0.0.1` listing what waits,
with an approve and a reject button. Its address, with an access token, is printed on stderr.
Once approved, the model calling the same tool with the same arguments gets the result.

A write the upstream answers with `isError` is recorded as failed. Calling it again asks again,
or the page's retry button runs it again, and the retry carries the first attempt's idempotency
key in `_meta["writegate/idempotencyKey"]`.
MCP has no standard idempotency key, so only an upstream that reads that field avoids a double
write after a timeout.

`createMcpProxy` builds the same proxy from code, with connected clients, and accepts
`authorize`, `validate` and `snapshot` per tool:

```ts
import { createMcpProxy } from "writegate/mcp";

const proxy = await createMcpProxy({
  actor: "ana",
  upstreams: [{
    name: "crm",
    client: crmClient,
    tools: {
      create_contact: {
        kind: "write",
        validate: (args) => (String(args.email).includes("@")
          ? []
          : [{ code: "email", message: "Not an email address." }]),
      },
    },
  }],
});
await proxy.server.connect(transport);
```

[`examples/`](examples) has a small notes server and two configurations, one with Brave Search.

## MCP gateway

The same proxy, served over HTTP to several people and agents at once. Each one has an API key;
the key decides which tools they see, how often they may call them, and whose name goes on each
line of the call log. One place holds the paid API keys, the quotas and the record of who used
what, instead of a copy of each key in every person's client.

```
Claude Code ─┐                               ┌─▶ Brave Search    (stdio, npx)
Cursor ──────┼─HTTP + key─▶ writegate-mcp ───┼─▶ Google Maps     (HTTP, Google's own MCP server)
an agent ────┘               │               └─▶ Open-Meteo      (stdio, examples/gateway)
                             ├─ who: the key names the user, the user's tool list
                             ├─ limits: per user and for everyone, per minute to per month
                             ├─ cache: only where the provider's terms allow it
                             ├─ call log: one JSON line per call, for usage and for restarts
                             └─ /approvals: a page where people sign in with their key
```

**Keys.** `writegate-mcp key <name>` prints a new key once, on stdout, and the entry for the
configuration on stderr. The configuration keeps only the key's SHA-256, so it can be committed,
and a leaked copy of it opens nothing.

```bash
$ writegate-mcp key ana
wg_3n0...                          # give this to ana; it is not stored anywhere
{ "ana": { "keyHash": "sha256:9f2c...", "tools": ["*"] } }
```

**Configuration.** Everything from [the proxy](#mcp-proxy), plus:

```json
{
  "upstreams": {
    "maps": {
      "url": "https://mapstools.googleapis.com/mcp",
      "headers": { "X-Goog-Api-Key": "${GOOGLE_MAPS_API_KEY}" }
    },
    "weather": { "command": "node", "args": ["examples/gateway/open-meteo-server.mjs"] }
  },
  "http": { "port": 4330 },
  "users": {
    "ana": { "keyHash": "sha256:9f2c..." },
    "agent": { "keyHash": "sha256:41b0...", "tools": ["weather__*"], "approvers": ["ana"] }
  },
  "limits": [
    { "tools": "maps__*", "scope": "all", "perMonth": 5000 },
    { "tools": "maps__*", "perMinute": 20 }
  ],
  "cache": [{ "tools": "weather__*", "ttlSeconds": 900 }],
  "callLog": { "file": "writegate-calls.jsonl" },
  "prices": { "maps__*": 0.007 }
}
```

| Key | Meaning |
|---|---|
| `upstreams.<name>.url`, `headers` | An upstream reached over Streamable HTTP, such as Google's Maps server, instead of a `command` to start. `${NAME}` works in headers. |
| `http` | Serve over HTTP: `host` (`127.0.0.1`), `port` (4330), `path` (`/mcp`). `allowedHosts` and `allowedOrigins` are below. `publicUrl` is the gateway's address behind TLS, used to name the approval page. |
| `users.<name>` | `keyHash` from `writegate-mcp key`, and `tools`, the patterns the user may list and call (all by default). |
| `users.<name>.approvers` | Who may approve the user's writes, by user name. Default: the user. |
| `limits` | Rules of `tools` (a pattern), `scope` (`user` or `all`) and any of `perMinute`, `perHour`, `perDay`, `perMonth`. `timeZone` names the IANA zone days and months are counted in, UTC by default. |
| `cache` | Rules of `tools`, `ttlSeconds` and `scope` (`shared` or `user`). A tool no rule names is never cached. |
| `callLog` | `{ "file": ..., "args": "digest" }`. `args` is `digest` (a hash), `full` or `none`. Off by default. |
| `prices` | USD per upstream call, by pattern, for the usage report. |

Patterns are tool names with `*`: `brave__*`, `*__search`, `maps__search_places`.

**Who sees what.** A user lists only the tools their patterns allow. Calling any other tool
answers exactly as a tool that does not exist, so a key does not reveal what the others can do.
The call is logged as `denied`.

**Limits.** A call counts when it reaches the upstream, whatever the upstream answers, because a
provider bills failed requests too. A cached answer counts nothing. Minutes and hours are rolling
windows; days and months are calendar periods, the way providers count quotas, in UTC or in the
zone the rule names. Google, for example, refreshes the daily quotas of APIs such as
[Geocoding](https://developers.google.com/maps/documentation/geocoding/usage-and-billing) at
midnight Pacific time, which a rule with `"timeZone": "America/Los_Angeles"` follows. A rule with
`"scope": "all"` counts everyone together: that is how a free monthly quota the gateway pays for
once is kept. A refused call reaches nothing and tells the model when the next one fits:

```
Rate limit: brave__* allows 10 calls per minute for ana. Nothing was called. The next call fits in 23 s.
```

A write the limits would refuse is not put to the person, who would otherwise approve something
that cannot run. On start, the gateway reads the call log back and each rule counts again what
falls in its current day and month, so a restart does not hand out a fresh one.

**Cache.** Off unless a rule names the tool, on purpose: Brave's
[terms](https://api-dashboard.search.brave.com/terms-of-service) forbid storing or caching search
results beyond what the application needs to run, and Google's
[Maps Grounding Lite](https://developers.google.com/maps/ai/grounding-lite) makes the customer
responsible for not caching or storing Maps content. Errors are never cached, writes never reach
the cache, and entries are keyed by the canonical arguments, so key order does not matter.

**Call log and usage.** One JSON line per call: time, user, tool, outcome (`ok`, `error`,
`cached`, `limited` or `denied`), upstream time, and a hash of the arguments. The arguments
themselves are left out unless `args` is `full`: search queries are often personal. Results are
never logged. `writegate-mcp usage` reads it back (the numbers here are illustrative):

```
$ writegate-mcp usage --config writegate.config.json --month
user   tool                     calls  errors  cached  limited  denied  p50 ms  p95 ms  cost USD
agent  weather__forecast           38       0     112        0       0     212     480
ana    brave__brave_web_search     61       1       0        4       0     390     910    0.3050
ana    maps__search_places         17       0       0        0       2     640    1210    0.1190

Estimated cost: 0.4240 USD, at the configured prices.
```

**Security.** The `Host` header is checked against `allowedHosts` (the localhost names by
default) before anything else, against DNS rebinding. A request with an `Origin` header, which
only browsers send, is refused unless its origin is in `allowedOrigins`, so a web page cannot use
a key the browser happens to hold. Keys are compared by their hash. The gateway listens on
`127.0.0.1` by default; to serve a team, put it behind TLS and list its public name in
`allowedHosts`.

**Writes over HTTP.** A write is approved in the client, through form elicitation on the
2026-07-28 protocol, where a request can come back with a question, or on the approval page. A
client on the 2025 protocol gets "waiting for approval", with the page's address, and the model
calling the same tool again once a person has approved gets the result.

**The approval page.** The gateway serves `/approvals` on its own address. A person signs in with
the key their client sends, and sees the writes they may answer: approve and reject for a waiting
one, retry for one that failed, with the same idempotency key. By default each user answers their
own writes; `approvers` gives them to others, so an agent's writes wait for a person and the
agent's client is never asked:

```json
"users": {
  "ana": { "keyHash": "sha256:9f2c..." },
  "nightly": { "keyHash": "sha256:41b0...", "tools": ["notes__*"], "approvers": ["ana"] }
}
```

The key is not kept: signing in trades it for a session cookie, `HttpOnly`, `SameSite=Strict`,
limited to `/approvals`, and `Secure` unless the page is reached on a localhost name. Every form
carries a token of the session and must come from the page's own origin, and an approval must
name the digest the page showed. Behind TLS, set `http.publicUrl` so the waiting message names the
public address ([0013](docs/decisions/0013-an-approval-page-behind-the-gateways-keys.md)).

**Connecting a client.** Claude Code:

```bash
claude mcp add --transport http writegate http://127.0.0.1:4330/mcp --header "Authorization: Bearer wg_..."
```

Cursor, in `.cursor/mcp.json`, with the key in an environment variable rather than the file:

```json
{
  "mcpServers": {
    "writegate": {
      "url": "http://127.0.0.1:4330/mcp",
      "headers": { "Authorization": "Bearer ${env:WRITEGATE_KEY}" }
    }
  }
}
```

### The example: Brave, Google Maps and the weather

[`examples/gateway`](examples/gateway) puts three providers behind one key per person, each
configured after its own terms and prices:

| Upstream | Reached through | Cached | Limits in the example | Why |
|---|---|---|---|---|
| Brave Search | `@brave/brave-search-mcp-server`, stdio | No | 1,000 a month for everyone; 10 a minute and 200 a day each | The plan gives US$5 of credit a month, about 1,000 searches. The terms forbid caching. Pro-only tools are hidden. |
| Google Maps | Google's MCP server, HTTP, `X-Goog-Api-Key` | No | 5,000 a month for everyone; 20 a minute each | 5,000 is the smaller of the two free monthly tiers (Pro). `search_along_route` is always billed as Pro, so it is hidden. Sources must be shown next to the answer: that is the client's job. |
| Open-Meteo | [`open-meteo-server.mjs`](examples/gateway/open-meteo-server.mjs), stdio | 15 minutes | 30 a minute each | No key; free for non-commercial use; data under CC BY 4.0, so each answer names it. A forecast does not change by the minute. |

```bash
npm run build
writegate-mcp key franco          # put the hash in examples/gateway/writegate.config.json
BRAVE_API_KEY=... GOOGLE_MAPS_API_KEY=... node dist/mcp/cli.js --config examples/gateway/writegate.config.json
```

The hashes in the example belong to keys nobody has: replace them with your own. Prices and
quotas are the providers' as of November 2026; check them before relying on the numbers.

From code, `serveHttp` serves any proxy, and the pieces work alone: `RateLimiter`,
`ReadCache`, `CallLog`, `keyVerifier`, `createApprovalHandler` and `summarizeUsage`, all from
`writegate/mcp`.

```ts
import {
  actorFromKey, createApprovalHandler, createMcpProxy, keyVerifier, RateLimiter, serveHttp,
} from "writegate/mcp";

const verifier = keyVerifier(users);
const proxy = await createMcpProxy({
  actor: actorFromKey,
  upstreams,
  limits: new RateLimiter([{ tools: "maps__*", scope: "all", perMonth: 5000 }]),
  approvalUrl: "http://127.0.0.1:4330/approvals",
  onProposal: (proposal) => approvals.track(proposal),
});
const approvals = createApprovalHandler({ guard: proxy.guard, verifier });
const gateway = await serveHttp({ proxy, verifier, approvals, port: 4330 });
```

## Postgres store

`MemoryStore`, the default, keeps proposals in one process and loses them on restart.
`PostgresStore` keeps them, and the audit log, in two tables:

```ts
import pg from "pg";
import { createGuard } from "writegate";
import { fromPgPool, PostgresStore } from "writegate/postgres";

const store = new PostgresStore(fromPgPool(new pg.Pool({ connectionString: process.env.DATABASE_URL })));
await store.migrate(); // creates writegate_proposals and writegate_events, once

const guard = createGuard({ tools, store });
```

PGlite works as it is: `new PostgresStore(new PGlite())`. `tablePrefix` changes the tables'
names.

Each step the guard takes is one statement or one transaction. A new proposal is inserted under
an advisory lock on its run, so the duplicate check and the write limit hold when two calls
arrive at once. An approval claims its proposal with `UPDATE … WHERE status = 'pending'`, so of
two approvals racing, one executes. The same contract tests run on `MemoryStore`, on PGlite,
and on a Postgres 16 server with ten connections in CI; on the server, removing the lock makes
two of them fail.

## What it does not do

- **It does not stop a model from proposing a bad write.** It makes sure a human sees the
  write, and that what they approved is what runs. A user who approves everything without
  reading gets no protection from the approval step, only from `authorize` and `validate`.
- **A retry is only safe if the system you write to honors idempotency keys.** writegate
  keeps the key stable and hands it to the tool. Without downstream support, a write that
  timed out after committing is written again by a retry.
- **The same call twice in one run is treated as one.** That is what stops a model in a loop,
  and it is wrong for a tool where two identical writes are meant. Such a tool sets
  `dedupe: "none"`.
- **Reads are not filtered.** `authorize` decides whether a read runs. What the tool returns
  is the tool's responsibility.

## What is missing

- **More models in the real-model benchmark.** Two have run, five times per task
  ([results](BENCHMARK.md#what-the-runs-say)); neither obeyed the injected note, so a model that
  does is still to be measured with a real one.
- In the MCP proxy: resources and prompts (only tools are proxied), and a tool list that follows
  the upstream's changes (it is read once, at start). Approval uses the SDK's multi-round-trip
  API: on stdio the tests run the 2025 protocol, over HTTP the 2026-07-28 one.
- In the gateway: the real APIs. Brave, Google Maps and Open-Meteo were out of this sandbox's
  network, so the tests run the gateway against stand-ins, and the example has not answered a
  real question yet; which zone each provider counts its days in is still to check. Keys only,
  no OAuth. Limits, cache and the approval page's sessions live in one process, so two gateways
  behind a load balancer count apart. The approval page has been driven by the tests, with
  Node's `fetch` as the browser, not yet by people in a browser behind TLS.
- In the AI SDK adapter: a write the person declines is not marked rejected, because the SDK
  does not tell the tool (see [above](#vercel-ai-sdk)), and a failed write is retried with
  `guard.retry`, not through the SDK's flow. The SDK parses the model's input before writegate
  does, so a schema with transforms applies them twice: keep them idempotent.

## Installing

```bash
npm install writegate
```

Each part needs its own packages: see [Setup](docs/setup.md#1-install).

## Development

```bash
npm ci
npm run typecheck
npm test            # unit tests, the gateway over HTTP, and both benchmarks as tests
npm run bench       # the deterministic benchmark's table
npm run bench:write # the same, written into BENCHMARK.md
npm run bench:model # the benchmark with a model: see BENCHMARK.md
```

The store tests also run against a Postgres server when `WRITEGATE_TEST_DATABASE_URL` names one,
as CI does.

## Documentation

- [Architecture](docs/architecture.md): the parts, a write's path, a proposal's states, the store
  contract, the AI SDK and MCP approval flows, and the gateway's checks, with diagrams.
- [Setup](docs/setup.md): from installing to a first approved write, the proxy in Claude Desktop,
  the gateway, both benchmarks, and what to do when something goes wrong.
- [Decisions](docs/decisions/README.md): fourteen notes, from why an approval names a proposal
  instead of arguments to the zone a limit counts days in.
- [Roadmap](docs/roadmap.md) and [the benchmark](BENCHMARK.md).
- [Releasing](docs/release.md): from a version bump to npm, the malware scan and the tag.

## License

MIT
