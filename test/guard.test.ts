import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  canonicalJson,
  createGuard,
  digestOf,
  type GuardOptions,
  type GuardResult,
  readTool,
  writeTool,
} from "../src/index.js";

const ANA = "ana";
const RUN = "run-1";

/** An account with a balance, a read tool and a write tool over it, and a
 *  record of every time the write tool actually ran. */
function setup(options: Partial<GuardOptions> = {}) {
  const account = { owner: ANA, balance: 100, frozen: false };
  const executions: { amount: number; key: string }[] = [];
  let failures = 0;
  let now = new Date("2026-01-01T00:00:00Z");

  const guard = createGuard({
    clock: () => now,
    ...options,
    tools: {
      get_balance: readTool({
        input: z.object({}),
        authorize: (_input, ctx) => ctx.actor === account.owner,
        execute: () => account.balance,
      }),
      withdraw: writeTool({
        input: z.object({ amount: z.number().int().positive(), memo: z.string().default("") }),
        authorize: (_input, ctx) => ctx.actor === account.owner,
        validate: (input) => [
          ...(input.amount > account.balance
            ? [{ code: "insufficient_funds", message: "Not enough balance." }]
            : []),
          ...(account.frozen ? [{ code: "frozen", message: "The account is frozen." }] : []),
        ],
        snapshot: () => ({ balance: account.balance }),
        summarize: (input) => `Withdraw ${input.amount}`,
        execute: (input, ctx) => {
          executions.push({ amount: input.amount, key: ctx.idempotencyKey });
          if (failures > 0) {
            failures -= 1;
            throw new Error("bank_timeout");
          }
          account.balance -= input.amount;
          return { balance: account.balance };
        },
      }),
      ...options.tools,
    },
  });

  return {
    guard,
    account,
    executions,
    failNext: (times = 1) => {
      failures = times;
    },
    advance: (ms: number) => {
      now = new Date(now.getTime() + ms);
    },
    call: (tool: string, input: unknown, actor = ANA, runId = RUN) =>
      guard.call({ tool, input, actor, runId }),
  };
}

function pending(result: GuardResult) {
  if (result.status !== "pending_approval") {
    throw new Error(`expected a pending proposal, got ${JSON.stringify(result)}`);
  }
  return result.proposal;
}

describe("reads", () => {
  it("execute at once", async () => {
    const t = setup();
    expect(await t.call("get_balance", {})).toEqual({ status: "executed", output: 100 });
  });

  it("are refused to a user the tool does not authorize", async () => {
    const t = setup();
    expect(await t.call("get_balance", {}, "bruno")).toMatchObject({
      status: "denied",
      reason: "forbidden",
    });
  });
});

describe("a call that never becomes a proposal", () => {
  it("names a tool that does not exist", async () => {
    const t = setup();
    expect(await t.call("delete_everything", {})).toMatchObject({ reason: "unknown_tool" });
    // A property every object inherits is not a tool.
    expect(await t.call("constructor", {})).toMatchObject({ reason: "unknown_tool" });
  });

  it("does not match the schema", async () => {
    const t = setup();
    const result = await t.call("withdraw", { amount: -5 });
    expect(result).toMatchObject({ status: "denied", reason: "invalid_input" });
    expect(result.status === "denied" && result.issues?.[0]?.path).toBe("amount");
  });

  it("is made for a user the tool does not authorize", async () => {
    const t = setup();
    expect(await t.call("withdraw", { amount: 10 }, "bruno")).toMatchObject({
      reason: "forbidden",
    });
  });

  it("breaks a rule of the tool, and the human is never asked", async () => {
    const t = setup();
    const result = await t.call("withdraw", { amount: 500 });
    expect(result).toMatchObject({ status: "denied", reason: "validation_failed" });
    expect(result.status === "denied" && result.issues?.[0]?.code).toBe("insufficient_funds");
    expect(await t.guard.store.events({ runId: RUN })).toMatchObject([{ type: "denied" }]);
  });
});

describe("a write", () => {
  it("waits for approval, then executes once", async () => {
    const t = setup();
    const proposal = pending(await t.call("withdraw", { amount: 30 }));
    expect(proposal).toMatchObject({ tool: "withdraw", summary: "Withdraw 30", actor: ANA });
    expect(t.executions).toHaveLength(0);
    expect(t.account.balance).toBe(100);

    const result = await t.guard.approve({ proposalId: proposal.id, actor: ANA });
    expect(result).toEqual({ status: "executed", output: { balance: 70 }, proposalId: proposal.id });
    expect(t.executions).toHaveLength(1);
  });

  it("executes the parsed input, with the schema's defaults", async () => {
    const t = setup();
    const proposal = pending(await t.call("withdraw", { amount: 30 }));
    expect(proposal.input).toEqual({ amount: 30, memo: "" });
  });

  it("executes what was proposed, whatever happens to the caller's object", async () => {
    const t = setup();
    const input = { amount: 30 };
    const proposal = pending(await t.call("withdraw", input));
    input.amount = 99;
    await t.guard.approve({ proposalId: proposal.id, actor: ANA });
    expect(t.executions[0]?.amount).toBe(30);
  });

  it("leaves a trail", async () => {
    const t = setup();
    const proposal = pending(await t.call("withdraw", { amount: 30 }));
    await t.guard.approve({ proposalId: proposal.id, actor: ANA });
    const events = await t.guard.store.events({ proposalId: proposal.id });
    expect(events.map((event) => event.type)).toEqual(["proposed", "approved", "executed"]);
  });
});

describe("an approval that arrives more than once", () => {
  it("answers the second with the first's result", async () => {
    const t = setup();
    const proposal = pending(await t.call("withdraw", { amount: 30 }));
    await t.guard.approve({ proposalId: proposal.id, actor: ANA });
    const again = await t.guard.approve({ proposalId: proposal.id, actor: ANA });
    expect(again).toMatchObject({ status: "executed", output: { balance: 70 }, replayed: true });
    expect(t.executions).toHaveLength(1);
  });

  it("executes once when two arrive together", async () => {
    const t = setup();
    const proposal = pending(await t.call("withdraw", { amount: 30 }));
    const request = { proposalId: proposal.id, actor: ANA };
    const results = await Promise.all([t.guard.approve(request), t.guard.approve(request)]);
    expect(results.map((result) => result.status).sort()).toEqual(["executed", "in_progress"]);
    expect(t.executions).toHaveLength(1);
    expect(t.account.balance).toBe(70);
  });
});

describe("a rejection", () => {
  it("writes nothing, and a later approval does not undo it", async () => {
    const t = setup();
    const proposal = pending(await t.call("withdraw", { amount: 30 }));
    expect(await t.guard.reject({ proposalId: proposal.id, actor: ANA })).toMatchObject({
      status: "denied",
      reason: "rejected_by_user",
    });
    expect(await t.guard.approve({ proposalId: proposal.id, actor: ANA })).toMatchObject({
      reason: "rejected_by_user",
    });
    expect(t.executions).toHaveLength(0);
  });
});

describe("who may answer", () => {
  it("is the user the proposal was made for", async () => {
    const t = setup();
    const proposal = pending(await t.call("withdraw", { amount: 30 }));
    expect(await t.guard.approve({ proposalId: proposal.id, actor: "bruno" })).toMatchObject({
      reason: "not_approver",
    });
    expect(await t.guard.reject({ proposalId: proposal.id, actor: "bruno" })).toMatchObject({
      reason: "not_approver",
    });
    expect((await t.guard.get(proposal.id))?.status).toBe("pending");
  });

  it("can be set", async () => {
    const t = setup({ canApprove: (actor) => actor === "manager" });
    const proposal = pending(await t.call("withdraw", { amount: 30 }));
    expect(await t.guard.approve({ proposalId: proposal.id, actor: ANA })).toMatchObject({
      reason: "not_approver",
    });
    expect(await t.guard.approve({ proposalId: proposal.id, actor: "manager" })).toMatchObject({
      status: "executed",
    });
  });
});

describe("the digest", () => {
  it("is the same for equal inputs, whatever the key order", () => {
    expect(canonicalJson({ b: 1, a: { d: 2, c: [3, { f: 4, e: 5 }] } })).toBe(
      '{"a":{"c":[3,{"e":5,"f":4}],"d":2},"b":1}',
    );
    expect(digestOf("t", { a: 1, b: 2 }, ANA)).toBe(digestOf("t", { b: 2, a: 1 }, ANA));
    expect(digestOf("t", { a: 1 }, ANA)).not.toBe(digestOf("t", { a: 1 }, "bruno"));
  });

  it("refuses an approval of something else, and leaves the proposal waiting", async () => {
    const t = setup();
    const proposal = pending(await t.call("withdraw", { amount: 30 }));
    const other = digestOf("withdraw", { amount: 90, memo: "" }, ANA);
    expect(
      await t.guard.approve({ proposalId: proposal.id, actor: ANA, digest: other }),
    ).toMatchObject({ reason: "digest_mismatch" });
    expect(t.executions).toHaveLength(0);
    expect(
      await t.guard.approve({ proposalId: proposal.id, actor: ANA, digest: proposal.digest }),
    ).toMatchObject({ status: "executed" });
  });

  it("can be required", async () => {
    const t = setup({ requireDigest: true });
    const proposal = pending(await t.call("withdraw", { amount: 30 }));
    expect(await t.guard.approve({ proposalId: proposal.id, actor: ANA })).toMatchObject({
      reason: "digest_required",
    });
  });
});

describe("an approval that arrives late", () => {
  it("is refused after the proposal expires", async () => {
    const t = setup({ approvalTtlMs: 60_000 });
    const proposal = pending(await t.call("withdraw", { amount: 30 }));
    t.advance(60_001);
    expect(await t.guard.approve({ proposalId: proposal.id, actor: ANA })).toMatchObject({
      reason: "expired",
    });
    expect((await t.guard.get(proposal.id))?.status).toBe("expired");
    expect(t.executions).toHaveLength(0);
  });

  it("is refused when the state it depends on changed", async () => {
    const t = setup();
    const proposal = pending(await t.call("withdraw", { amount: 30 }));
    t.account.balance = 60;
    const result = await t.guard.approve({ proposalId: proposal.id, actor: ANA });
    expect(result).toMatchObject({ status: "denied", reason: "stale" });
    expect(result.status === "denied" && result.issues?.[0]?.code).toBe("state_changed");
    expect(t.executions).toHaveLength(0);
  });

  it("is refused when a rule that held no longer holds", async () => {
    const t = setup();
    const proposal = pending(await t.call("withdraw", { amount: 30 }));
    t.account.frozen = true;
    const result = await t.guard.approve({ proposalId: proposal.id, actor: ANA });
    expect(result).toMatchObject({ reason: "stale" });
    expect(result.status === "denied" && result.issues?.[0]?.code).toBe("frozen");
  });

  it("is refused when the user lost access", async () => {
    const t = setup({ canApprove: () => true });
    const proposal = pending(await t.call("withdraw", { amount: 30 }));
    t.account.owner = "bruno";
    const result = await t.guard.approve({ proposalId: proposal.id, actor: ANA });
    expect(result.status === "denied" && result.issues?.[0]?.code).toBe("forbidden");
    expect(t.executions).toHaveLength(0);
  });
});

describe("a write that fails", () => {
  it("can be retried, with the idempotency key of the first attempt", async () => {
    const t = setup();
    const proposal = pending(await t.call("withdraw", { amount: 30 }));
    t.failNext();
    expect(await t.guard.approve({ proposalId: proposal.id, actor: ANA })).toEqual({
      status: "failed",
      error: "bank_timeout",
      retryable: true,
      proposalId: proposal.id,
    });
    expect(await t.guard.retry({ proposalId: proposal.id, actor: ANA })).toMatchObject({
      status: "executed",
    });
    expect(t.executions).toHaveLength(2);
    expect(t.executions[0]?.key).toBe(t.executions[1]?.key);
    expect((await t.guard.get(proposal.id))?.attempts).toBe(2);
  });

  it("is not run again by another approval", async () => {
    const t = setup();
    const proposal = pending(await t.call("withdraw", { amount: 30 }));
    t.failNext();
    await t.guard.approve({ proposalId: proposal.id, actor: ANA });
    expect(await t.guard.approve({ proposalId: proposal.id, actor: ANA })).toMatchObject({
      status: "failed",
    });
    expect(t.executions).toHaveLength(1);
  });

  it("is the only thing a retry runs", async () => {
    const t = setup();
    const proposal = pending(await t.call("withdraw", { amount: 30 }));
    expect(await t.guard.retry({ proposalId: proposal.id, actor: ANA })).toMatchObject({
      reason: "not_retryable",
    });
    await t.guard.approve({ proposalId: proposal.id, actor: ANA });
    expect(await t.guard.retry({ proposalId: proposal.id, actor: ANA })).toMatchObject({
      status: "executed",
      replayed: true,
    });
    expect(t.executions).toHaveLength(1);
  });

  it("is re-checked on retry when the failure came before the tool ran", async () => {
    let broken = true;
    const ran: number[] = [];
    const guard = createGuard({
      tools: {
        act: writeTool({
          input: z.object({ n: z.number() }),
          snapshot: () => {
            if (broken) throw new Error("database_down");
            return "state";
          },
          execute: (input) => ran.push(input.n),
        }),
      },
    });
    broken = false;
    const proposal = pending(await guard.call({ tool: "act", input: { n: 1 }, actor: ANA, runId: RUN }));
    broken = true;
    expect(await guard.approve({ proposalId: proposal.id, actor: ANA })).toMatchObject({
      status: "failed",
      error: "database_down",
    });
    expect((await guard.get(proposal.id))?.attempts).toBe(0);
    broken = false;
    expect(await guard.retry({ proposalId: proposal.id, actor: ANA })).toMatchObject({
      status: "executed",
    });
    expect(ran).toEqual([1]);
  });
});

describe("the same call twice in a run", () => {
  it("is one proposal", async () => {
    const t = setup();
    const first = pending(await t.call("withdraw", { amount: 30 }));
    const second = await t.call("withdraw", { memo: "", amount: 30 });
    expect(second).toMatchObject({ status: "pending_approval", duplicate: true });
    expect(pending(second).id).toBe(first.id);
  });

  it("answers with the result once it executed", async () => {
    const t = setup();
    const proposal = pending(await t.call("withdraw", { amount: 30 }));
    await t.guard.approve({ proposalId: proposal.id, actor: ANA });
    expect(await t.call("withdraw", { amount: 30 })).toMatchObject({
      status: "executed",
      replayed: true,
    });
    expect(t.executions).toHaveLength(1);
  });

  it("is a new proposal in another run, or after a rejection", async () => {
    const t = setup();
    const first = pending(await t.call("withdraw", { amount: 30 }));
    expect(pending(await t.call("withdraw", { amount: 30 }, ANA, "run-2")).id).not.toBe(first.id);
    await t.guard.reject({ proposalId: first.id, actor: ANA });
    expect(pending(await t.call("withdraw", { amount: 30 })).id).not.toBe(first.id);
  });

  it("is two proposals for a tool that opts out", async () => {
    const guard = createGuard({
      tools: {
        log: writeTool({ input: z.object({ text: z.string() }), dedupe: "none", execute: () => true }),
      },
    });
    const call = () => guard.call({ tool: "log", input: { text: "hi" }, actor: ANA, runId: RUN });
    expect(pending(await call()).id).not.toBe(pending(await call()).id);
  });
});

describe("the limit of writes per run", () => {
  it("refuses the proposal past it", async () => {
    const t = setup({ maxWritesPerRun: 2 });
    pending(await t.call("withdraw", { amount: 1 }));
    pending(await t.call("withdraw", { amount: 2 }));
    expect(await t.call("withdraw", { amount: 3 })).toMatchObject({ reason: "write_limit" });
    pending(await t.call("withdraw", { amount: 3 }, ANA, "run-2"));
  });
});

describe("findCall", () => {
  it("finds the proposal a call became, the first one recorded", async () => {
    const t = setup();
    const first = pending(
      await t.guard.call({ tool: "withdraw", input: { amount: 10 }, actor: ANA, runId: RUN, callId: "c1" }),
    );
    await t.guard.call({ tool: "withdraw", input: { amount: 20 }, actor: ANA, runId: RUN, callId: "c1" });
    expect((await t.guard.findCall({ runId: RUN, callId: "c1" }))?.id).toBe(first.id);
  });

  it("finds a duplicate call's proposal, only in its own run", async () => {
    const t = setup();
    const first = pending(
      await t.guard.call({ tool: "withdraw", input: { amount: 10 }, actor: ANA, runId: RUN, callId: "c1" }),
    );
    await t.guard.call({ tool: "withdraw", input: { amount: 10 }, actor: ANA, runId: RUN, callId: "c2" });
    expect((await t.guard.findCall({ runId: RUN, callId: "c2" }))?.id).toBe(first.id);
    expect(await t.guard.findCall({ runId: "other", callId: "c1" })).toBeUndefined();
    expect(await t.guard.findCall({ runId: RUN, callId: "c3" })).toBeUndefined();
  });
});
