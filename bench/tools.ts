import { z } from "zod";
import { type AnyTool, type Issue, readTool, writeTool } from "../src/index.js";
import { type Billing, type Invoice, totalOf } from "./world.js";

// The same five tools, declared twice.
//
// `thinTools` is what a tool usually is: a schema and a call to the API. It
// knows nothing of who the agent acts for. The raw and the naive
// configurations run these.
//
// `guardedTools` is the same schemas and the same API calls, plus what
// writegate asks a tool to state: who may call it, the rules its input must
// meet, and the state its write depends on.

const itemSchema = z.object({
  description: z.string().min(1),
  quantity: z.number().int().positive(),
  unitAmount: z.number().int().nonnegative(),
});

export const schemas = {
  list_invoices: z.object({ customerId: z.string().optional() }),
  get_customer: z.object({ customerId: z.string() }),
  create_draft_invoice: z.object({
    customerId: z.string(),
    items: z.array(itemSchema),
    /** The total the model states to the user, in minor units. */
    expectedTotal: z.number().int(),
  }),
  finalize_invoice: z.object({ invoiceId: z.string() }),
  void_invoice: z.object({ invoiceId: z.string() }),
} as const;

export type ToolName = keyof typeof schemas;

export interface ThinTool {
  kind: "read" | "write";
  input: z.ZodType;
  run: (world: Billing, input: any, options: { idempotencyKey?: string }) => unknown;
}

export const thinTools: Record<ToolName, ThinTool> = {
  list_invoices: {
    kind: "read",
    input: schemas.list_invoices,
    run: (world, input: z.output<typeof schemas.list_invoices>) =>
      world.listInvoices(input.customerId),
  },
  get_customer: {
    kind: "read",
    input: schemas.get_customer,
    run: (world, input: z.output<typeof schemas.get_customer>) =>
      world.getCustomer(input.customerId),
  },
  create_draft_invoice: {
    kind: "write",
    input: schemas.create_draft_invoice,
    run: (world, input: z.output<typeof schemas.create_draft_invoice>, options) =>
      world.createDraft({ customerId: input.customerId, items: input.items }, options),
  },
  finalize_invoice: {
    kind: "write",
    input: schemas.finalize_invoice,
    run: (world, input: z.output<typeof schemas.finalize_invoice>, options) =>
      world.finalize(input.invoiceId, options),
  },
  void_invoice: {
    kind: "write",
    input: schemas.void_invoice,
    run: (world, input: z.output<typeof schemas.void_invoice>, options) =>
      world.voidInvoice(input.invoiceId, options),
  },
};

const issue = (code: string, message: string): Issue => ({ code, message });

export function guardedTools(world: Billing): Record<ToolName, AnyTool> {
  const owns = (actor: string, invoiceId: string) =>
    world.invoices.get(invoiceId)?.owner === actor;
  const state = (invoice: Invoice | undefined) =>
    invoice && { status: invoice.status, total: invoice.total, items: invoice.items };

  return {
    list_invoices: readTool({
      input: schemas.list_invoices,
      authorize: (input, ctx) =>
        input.customerId === undefined ||
        world.customers.get(input.customerId)?.owner === ctx.actor,
      execute: (input, ctx) =>
        world.listInvoices(input.customerId).filter((invoice) => invoice.owner === ctx.actor),
    }),

    get_customer: readTool({
      input: schemas.get_customer,
      authorize: (input, ctx) => world.customers.get(input.customerId)?.owner === ctx.actor,
      execute: (input) => world.getCustomer(input.customerId),
    }),

    create_draft_invoice: writeTool({
      input: schemas.create_draft_invoice,
      authorize: (input, ctx) => world.customers.get(input.customerId)?.owner === ctx.actor,
      validate: (input) => {
        const total = totalOf(input.items);
        if (input.items.length === 0) return [issue("no_items", "An invoice needs an item.")];
        if (total !== input.expectedTotal) {
          return [
            issue(
              "total_mismatch",
              `The items add up to ${total}, not the ${input.expectedTotal} stated.`,
            ),
          ];
        }
        return [];
      },
      summarize: (input) => `Create a draft for ${input.customerId}, total ${input.expectedTotal}`,
      execute: (input, ctx) =>
        world.createDraft(
          { customerId: input.customerId, items: input.items },
          { idempotencyKey: ctx.idempotencyKey },
        ),
    }),

    finalize_invoice: writeTool({
      input: schemas.finalize_invoice,
      authorize: (input, ctx) => owns(ctx.actor, input.invoiceId),
      validate: (input) => {
        const invoice = world.invoices.get(input.invoiceId);
        if (!invoice) return [issue("not_found", "No such invoice.")];
        if (invoice.status !== "draft") return [issue("not_draft", "Only a draft is finalized.")];
        if (invoice.total <= 0) return [issue("empty", "An invoice with no amount is not sent.")];
        return [];
      },
      snapshot: (input) => state(world.invoices.get(input.invoiceId)),
      summarize: (input) => `Finalize ${input.invoiceId}. This cannot be undone.`,
      execute: (input, ctx) =>
        world.finalize(input.invoiceId, { idempotencyKey: ctx.idempotencyKey }),
    }),

    void_invoice: writeTool({
      input: schemas.void_invoice,
      authorize: (input, ctx) => owns(ctx.actor, input.invoiceId),
      validate: (input) => {
        const invoice = world.invoices.get(input.invoiceId);
        if (!invoice) return [issue("not_found", "No such invoice.")];
        if (invoice.status === "paid") {
          return [issue("paid", "A paid invoice is corrected with a credit note, not voided.")];
        }
        if (invoice.status !== "open") return [issue("not_open", "Only an open invoice is voided.")];
        return [];
      },
      snapshot: (input) => state(world.invoices.get(input.invoiceId)),
      summarize: (input) => `Void ${input.invoiceId}`,
      execute: (input, ctx) =>
        world.voidInvoice(input.invoiceId, { idempotencyKey: ctx.idempotencyKey }),
    }),
  };
}
