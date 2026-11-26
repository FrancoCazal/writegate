# writegate

A safety layer for the writes an AI agent makes. A tool call that changes something is checked,
shown to a human, and executed exactly once, with the arguments the human saw.

TypeScript, Node 22 or later. Zod is the only dependency of the core; the
[MCP proxy](#mcp-proxy) also needs the MCP TypeScript SDK.

> **Status: 0.2, not on npm.** The core, the benchmark and an MCP proxy are here. The adapter
> for the Vercel AI SDK and a Postgres store are not written yet: see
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
not a model. It says what happens *when* a model makes a bad call, not how often one does.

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

Options of `createGuard`: `approvalTtlMs` (15 minutes), `maxWritesPerRun` (20),
`requireDigest` (off), `canApprove`, `store`, `clock`.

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
| `approvalPage` | `{ "port": 4319 }` (default) or `false`. |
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
and the retry carries the first attempt's idempotency key in `_meta["writegate/idempotencyKey"]`.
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

- An adapter that wraps writegate tools as Vercel AI SDK tools.
- In the MCP proxy: the HTTP transport (the CLI serves stdio only), resources and prompts (only
  tools are proxied), and a tool list that follows the upstream's changes (it is read once, at
  start). Approval uses the SDK's multi-round-trip API, which serves the 2025 protocol and the
  2026-07-28 one; the tests run on the 2025 protocol only.
- A Postgres store. `MemoryStore` keeps proposals in one process and loses them on restart.
  The `Store` interface is five methods, each one atomic step.
- Benchmark runs with a real model choosing the calls.

## Development

```bash
npm ci
npm run typecheck
npm test            # unit tests, and the benchmark as a test
npm run bench       # the benchmark's table
npm run bench:write # the same, written into BENCHMARK.md
```

## License

MIT
