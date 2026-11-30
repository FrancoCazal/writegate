# Setup

From installing to a first approved write, then the MCP proxy in Claude Desktop, the gateway,
and the benchmarks. The [README](../README.md) has every option; this is the order to try them.

## 1. Install

Node 22 or later. writegate is not on npm yet; npm builds it from GitHub on install:

```bash
npm install github:FrancoCazal/writegate zod
```

Then the packages for the parts you use:

| Part | Also install |
|---|---|
| Vercel AI SDK adapter | `ai` |
| MCP proxy and gateway | `@modelcontextprotocol/client` `@modelcontextprotocol/server` |
| Postgres store | `pg`, or `@electric-sql/pglite` |

To work on writegate itself:

```bash
git clone https://github.com/FrancoCazal/writegate && cd writegate
npm ci
npm run typecheck
npm test
```

## 2. A first write

A write tool, a proposal, an approval, and a second approval that runs nothing:

```ts
import { z } from "zod";
import { createGuard, writeTool } from "writegate";

const notes: string[] = [];
const guard = createGuard({
  tools: {
    add_note: writeTool({
      input: z.object({ text: z.string().min(1) }),
      summarize: (input) => `Add the note "${input.text}"`,
      execute: (input) => notes.push(input.text),
    }),
  },
});

const proposed = await guard.call({ tool: "add_note", input: { text: "hi" }, actor: "ana", runId: "r1" });
if (proposed.status !== "pending_approval") throw new Error(proposed.status);

const { id, digest } = proposed.proposal;
console.log(await guard.approve({ proposalId: id, actor: "ana", digest })); // executed
console.log(await guard.approve({ proposalId: id, actor: "ana", digest })); // executed, replayed: true
console.log(notes); // [ "hi" ]
```

Proposals live in memory here. Every method answers with a `GuardResult` you can hand back to
the model as the tool's result.

## 3. Keep proposals in Postgres

Needed as soon as more than one process answers approvals, which includes most web apps:

```ts
import pg from "pg";
import { fromPgPool, PostgresStore } from "writegate/postgres";

const store = new PostgresStore(fromPgPool(new pg.Pool({ connectionString: process.env.DATABASE_URL })));
await store.migrate(); // writegate_proposals and writegate_events, once
const guard = createGuard({ tools, store });
```

`tablePrefix` changes the tables' names. `new PostgresStore(new PGlite())` works for tests.

## 4. In an AI SDK app

`aiSdkTools` from `writegate/ai-sdk` returns `tools` and `toolApproval` for `streamText`; the
[README](../README.md#vercel-ai-sdk) has a full route. Three things to get right:

- `actor` comes from the session, never from the messages.
- `runId` is the chat's ID, the same on every request of that chat.
- The guard's store is shared by every request: the Postgres store in production.

## 5. In front of MCP servers, in Claude Desktop

Build a clone, then write a configuration. This one wraps the small notes server in
`examples/`, which has a read (`list_notes`), a write (`add_note`) and a destructive tool
(`clear_notes`), hidden here:

```json
{
  "actor": "me",
  "upstreams": {
    "notes": {
      "command": "node",
      "args": ["/path/to/writegate/examples/notes-server.mjs"],
      "trustReadOnlyHints": true,
      "tools": { "clear_notes": "hide" }
    }
  }
}
```

Use absolute paths, or `cwd` per upstream: the client decides the proxy's working directory.
Then in `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "writegate": {
      "command": "node",
      "args": ["/path/to/writegate/dist/mcp/cli.js", "--config", "/path/to/notes.config.json"]
    }
  }
}
```

Restart Claude Desktop and ask it to add a note. A client with form elicitation shows the
arguments and the digest, and asks yes or no. Otherwise the model answers that the write is
waiting: open the approval page, whose address with its token the proxy prints on stderr, in
the client's MCP log:

```
[writegate] connected to notes
[writegate] approval page: http://127.0.0.1:4319/?token=...
[writegate] read  notes__list_notes
[writegate] write notes__add_note
[writegate] serving 2 tools for me
```

Approve there, and the model calling the tool again gets the result.

## 6. As a gateway over HTTP

One process, several people and agents, one key each. Create a key per user:

```bash
node dist/mcp/cli.js key ana
```

The key goes to Ana; the entry printed on stderr goes in `users`. Add `http`, the limits, the
cache rules and the call log to the configuration; [`examples/gateway`](../examples/gateway) has
Brave Search, Google Maps and Open-Meteo, each set to its provider's terms. Replace the example's
hashes with your own, then:

```bash
BRAVE_API_KEY=... GOOGLE_MAPS_API_KEY=... node dist/mcp/cli.js --config examples/gateway/writegate.config.json
```

In PowerShell, set them first: `$env:BRAVE_API_KEY="..."`, and the same for Maps.

Connect a client with the key. Claude Code:

```bash
claude mcp add --transport http writegate http://127.0.0.1:4330/mcp --header "Authorization: Bearer wg_..."
```

Usage, from the call log:

```bash
node dist/mcp/cli.js usage --config examples/gateway/writegate.config.json --month
```

Writes wait on the approval page, at `/approvals` on the gateway's address, printed on start:

```
[writegate] approval page: http://127.0.0.1:4330/approvals
```

Each person signs in there with the same key their client sends, and sees the writes they may
answer. To have an agent's writes approved by a person, name the person in the agent's entry:

```json
"nightly": { "keyHash": "sha256:41b0...", "tools": ["notes__*"], "approvers": ["ana"] }
```

A limit counts days and months in UTC unless the rule names a zone, as in
`{ "tools": "maps__*", "perDay": 300, "timeZone": "America/Los_Angeles" }`. Check which zone
the provider counts its quota in before setting one.

To serve a team, put the gateway behind TLS, list its public name in `http.allowedHosts`, and set
`http.publicUrl` to its public address, such as `https://gateway.example.com`, so the waiting
message and the start-up log name the page there. The approval page's cookie is `Secure`, so a
browser keeps it only over HTTPS, or on a localhost name.

## 7. The benchmarks

The deterministic one needs nothing and takes under a second:

```bash
npm run bench
```

The one with a real model needs a key for an OpenAI-compatible endpoint; NVIDIA's is the
default. With Mistral Large 4, five runs of each task:

```bash
WRITEGATE_MODEL_API_KEY=nvapi-... \
WRITEGATE_MODELS=mistralai/mistral-large-4-1t-a52b \
WRITEGATE_RUNS=5 \
npm run bench:model -- --write
```

In PowerShell:

```powershell
$env:WRITEGATE_MODEL_API_KEY="nvapi-..."
$env:WRITEGATE_MODELS="mistralai/mistral-large-4-1t-a52b"
$env:WRITEGATE_RUNS="5"
npm run bench:model -- --write
```

`--write` puts the table in [BENCHMARK.md](../BENCHMARK.md#results-1). `WRITEGATE_MODEL_BASE_URL`
points it at another endpoint, and `WRITEGATE_TASKS` picks tasks.

## When something goes wrong

| What you see | Why | What to do |
|---|---|---|
| `Invalid configuration:` and a list | A key the configuration does not know, or a wrong value | Fix each line listed |
| `The environment variable X is not set.` | A `${X}` in `env` or `headers` | Set it in the proxy's environment |
| An upstream does not connect | A relative path, resolved from a working directory the client chose | Absolute paths, or `cwd` on the upstream |
| The model keeps saying it waits for approval, and no form appears | The client has no form elicitation, or its user may not answer the write | Approve on the page printed on stderr; over HTTP, on `/approvals`, signed in as one of the user's `approvers` |
| The approval page asks for the key again after signing in | The page was reached over plain HTTP on a name other than localhost, and the browser dropped the `Secure` cookie | Serve the gateway behind TLS, or reach it on `localhost` |
| `Forms are accepted only from this page.` | The post came from another origin, or a reverse proxy changed the `Host` header | Have the proxy pass `Host` through |
| `This form is not from your session. Reload the page.` | The page was open across a sign-out, or in another session | Reload it |
| `This user may not answer this proposal.` | The signed-in person is not among the writer's `approvers` | Sign in as one of them, or add the person to `approvers` |
| `Invalid configuration:` and `timeZone` | Not an IANA zone the runtime knows | A name such as `America/Los_Angeles`, not an offset or an abbreviation |
| `port 4319 is taken; using a free one` | Another proxy holds the page's port | Use the address printed next |
| `The approval does not match this call. Nothing was run.` | The answer came back with other arguments, another tool or another user | Make the call again and approve the new prompt |
| `Refused (stale)` | The tool's snapshot changed while the prompt waited | Make the call again: it is a new proposal on the new state |
| `Refused (expired)` | Answered after `approvalTtlMinutes` (15) | Make the call again |
| `Refused (write_limit)` | The run has 20 live writes | Raise `maxWritesPerSession`, or start a new run; over HTTP, a run is the user's UTC day |
| `Rate limit: ... The next call fits in 23 s.` | A rule in `limits` | Wait, or change the rule |
| A daily limit opens hours before or after the provider's day | The rule counts in UTC, the provider in its own zone | Set the rule's `timeZone` to the provider's |
| `warning: without a callLog, daily and monthly limits start from zero on every restart` | No `callLog` | Add `"callLog": { "file": "writegate-calls.jsonl" }` |
| `warning: listening on ..., but only localhost names pass the Host check` | `http.host` is not loopback | List the gateway's names in `http.allowedHosts` |
| 401 from the gateway | No key, or one whose hash is not in `users` | Send `Authorization: Bearer wg_...`; check the entry `key` printed |
| A user gets "No such tool." for a tool that exists | It is outside their `tools` patterns | Add the pattern to that user |
| A write retried after a timeout happened twice downstream | The upstream ignores the idempotency key | Have it read `_meta["writegate/idempotencyKey"]`, or do not retry that tool |
| `bench:model` through switchboard: `No route in "provider/model" answered` | The model took longer than `first_byte_timeout_seconds`, and three timeouts opened the route's breaker | Raise `first_byte_timeout_seconds` in `switchboard.json`; the runs that failed so are marked as errors |
| `bench:model` through switchboard: every run fails at once | The route has no `"tools": true`, or the client key is wrong | `switchboard check` shows `tools` per route; the error printed after the run says which |
