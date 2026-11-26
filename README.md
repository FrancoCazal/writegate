# writegate

A safety layer for the writes an AI agent makes. A tool call that changes something is checked,
shown to a human, and executed exactly once, with the arguments the human saw.

TypeScript, Node 22 or later. Zod is the only dependency at run time.

> **Status: 0.1, not on npm.** The core and the benchmark are here. The adapters for the
> Vercel AI SDK and for MCP, and a Postgres store, are not written yet: see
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
- A proxy that puts writegate in front of any MCP server.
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
