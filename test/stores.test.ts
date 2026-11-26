import { PGlite } from "@electric-sql/pglite";
import pg from "pg";
import { afterAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { createGuard, MemoryStore, type Proposal, type Store, writeTool } from "../src/index.js";
import { fromPgPool, PostgresStore } from "../src/postgres/index.js";

// One contract, every store. Postgres runs on PGlite always, and on a real
// server when WRITEGATE_TEST_DATABASE_URL names one: there, the concurrent
// cases go through separate connections.

const LIVE = ["pending", "executing", "executed", "failed"] as const;
const INSERT = { dedupe: LIVE, live: LIVE, maxLive: 20 };

let sequence = 0;
function proposal(overrides: Partial<Proposal> = {}): Proposal {
  sequence += 1;
  return {
    id: `p${sequence}`,
    runId: "run",
    actor: "ana",
    tool: "publish",
    input: { text: `post ${sequence}` },
    digest: `digest-${sequence}`,
    idempotencyKey: `writegate:p${sequence}`,
    status: "pending",
    createdAt: new Date("2026-01-01T00:00:00Z"),
    expiresAt: new Date("2026-01-01T00:15:00Z"),
    attempts: 0,
    ...overrides,
  };
}

function contract(name: string, makeStore: () => Promise<Store>) {
  describe(name, () => {
    it("gives back what it was given, dates as dates", async () => {
      const store = await makeStore();
      const p = proposal({ summary: "Publish", stateDigest: "s" });
      expect(await store.insert(p, INSERT)).toEqual({ kind: "inserted", proposal: p });
      expect(await store.get(p.id)).toEqual(p);
      expect((await store.get(p.id))?.createdAt).toBeInstanceOf(Date);
      expect(await store.get("missing")).toBeUndefined();
    });

    it("answers a second proposal with the same digest in a run with the first", async () => {
      const store = await makeStore();
      const first = proposal({ runId: "r", digest: "same" });
      await store.insert(first, INSERT);
      expect(await store.insert(proposal({ runId: "r", digest: "same" }), INSERT)).toEqual({
        kind: "duplicate",
        proposal: first,
      });
      expect(
        (await store.insert(proposal({ runId: "other", digest: "same" }), INSERT)).kind,
      ).toBe("inserted");
      expect(
        (await store.insert(proposal({ runId: "r", digest: "same" }), { ...INSERT, dedupe: false }))
          .kind,
      ).toBe("inserted");
    });

    it("dedupes only against the statuses it is given", async () => {
      const store = await makeStore();
      const first = proposal({ runId: "r", digest: "same" });
      await store.insert(first, INSERT);
      await store.transition(first.id, ["pending"], "rejected");
      expect((await store.insert(proposal({ runId: "r", digest: "same" }), INSERT)).kind).toBe(
        "inserted",
      );
    });

    it("counts a run's live proposals against its limit", async () => {
      const store = await makeStore();
      const options = { ...INSERT, maxLive: 2 };
      const a = proposal({ runId: "r" });
      await store.insert(a, options);
      await store.insert(proposal({ runId: "r" }), options);
      await store.insert(proposal({ runId: "elsewhere" }), options);
      expect(await store.insert(proposal({ runId: "r" }), options)).toEqual({ kind: "limit" });
      await store.transition(a.id, ["pending"], "expired");
      expect((await store.insert(proposal({ runId: "r" }), options)).kind).toBe("inserted");
    });

    it("moves a proposal only from the statuses named", async () => {
      const store = await makeStore();
      const p = proposal();
      await store.insert(p, INSERT);
      expect(await store.transition(p.id, ["executing"], "executed")).toBeUndefined();
      expect((await store.get(p.id))?.status).toBe("pending");

      const decidedAt = new Date("2026-01-01T00:05:00Z");
      const moved = await store.transition(p.id, ["pending"], "executing", {
        id: "not this",
        decidedBy: "ana",
        decidedAt,
        attempts: 1,
      });
      expect(moved).toEqual({
        ...p,
        status: "executing",
        decidedBy: "ana",
        decidedAt,
        attempts: 1,
      });
      expect(await store.get(p.id)).toEqual(moved);
      expect(await store.transition("missing", ["pending"], "executing")).toBeUndefined();
    });

    it("keeps the audit log in order, by run and by proposal", async () => {
      const store = await makeStore();
      const at = new Date("2026-01-01T00:00:00Z");
      const base = { at, actor: "ana", tool: "publish" };
      await store.append({ ...base, type: "proposed", runId: "r1", proposalId: "x", callId: "c" });
      await store.append({ ...base, type: "read", runId: "r2" });
      await store.append({ ...base, type: "approved", runId: "r1", proposalId: "x", detail: "ana" });
      expect((await store.events({ runId: "r1" })).map((event) => event.type)).toEqual([
        "proposed",
        "approved",
      ]);
      expect(await store.events({ proposalId: "x" })).toEqual([
        { ...base, type: "proposed", runId: "r1", proposalId: "x", callId: "c" },
        { ...base, type: "approved", runId: "r1", proposalId: "x", detail: "ana" },
      ]);
      expect((await store.events()).length).toBeGreaterThanOrEqual(3);
    });

    it("inserts one of many concurrent proposals with the same digest", async () => {
      const store = await makeStore();
      // Several rounds: the first one also opens the pool's connections.
      for (const runId of ["race-1", "race-2", "race-3"]) {
        const outcomes = await Promise.all(
          Array.from({ length: 20 }, () =>
            store.insert(proposal({ runId, digest: "same" }), INSERT),
          ),
        );
        expect(outcomes.filter((outcome) => outcome.kind === "inserted")).toHaveLength(1);
        expect(outcomes.filter((outcome) => outcome.kind === "duplicate")).toHaveLength(19);
      }
    });

    it("holds the limit under concurrent inserts", async () => {
      const store = await makeStore();
      const outcomes = await Promise.all(
        Array.from({ length: 20 }, () =>
          store.insert(proposal({ runId: "race" }), { ...INSERT, maxLive: 5 }),
        ),
      );
      expect(outcomes.filter((outcome) => outcome.kind === "inserted")).toHaveLength(5);
    });

    it("lets one of many concurrent transitions win", async () => {
      const store = await makeStore();
      const p = proposal();
      await store.insert(p, INSERT);
      const moved = await Promise.all(
        Array.from({ length: 20 }, () => store.transition(p.id, ["pending"], "executing")),
      );
      expect(moved.filter(Boolean)).toHaveLength(1);
    });

    it("executes a proposal approved ten times at once, once", async () => {
      const store = await makeStore();
      let runs = 0;
      const guard = createGuard({
        store,
        tools: {
          publish: writeTool({
            input: z.object({ text: z.string() }),
            execute: async () => {
              runs += 1;
              await new Promise((resolve) => setTimeout(resolve, 20));
              return { ok: true };
            },
          }),
        },
      });
      const result = await guard.call({ tool: "publish", input: { text: "hi" }, actor: "ana", runId: "r" });
      if (result.status !== "pending_approval") throw new Error(result.status);
      const answers = await Promise.all(
        Array.from({ length: 10 }, () => guard.approve({ proposalId: result.proposal.id, actor: "ana" })),
      );
      expect(runs).toBe(1);
      for (const answer of answers) expect(["executed", "in_progress"]).toContain(answer.status);
      expect((await guard.get(result.proposal.id))?.status).toBe("executed");
    });
  });
}

contract("MemoryStore", async () => new MemoryStore());

let prefixes = 0;
const nextPrefix = () => `t${process.pid}_${++prefixes}_`;

const pglite = new PGlite();
contract("PostgresStore on PGlite", async () => {
  const store = new PostgresStore(pglite, { tablePrefix: nextPrefix() });
  await store.migrate();
  return store;
});

const url = process.env.WRITEGATE_TEST_DATABASE_URL;
const pool = url ? new pg.Pool({ connectionString: url, max: 10 }) : undefined;
const created: string[] = [];
if (pool) {
  contract("PostgresStore on a Postgres server", async () => {
    const tablePrefix = nextPrefix();
    created.push(tablePrefix);
    const store = new PostgresStore(fromPgPool(pool), { tablePrefix });
    await store.migrate();
    return store;
  });
} else {
  describe.skip("PostgresStore on a Postgres server (set WRITEGATE_TEST_DATABASE_URL)", () => {
    it("is skipped", () => {});
  });
}

describe("PostgresStore", () => {
  it("refuses a table prefix that is not a plain name", () => {
    expect(() => new PostgresStore(pglite, { tablePrefix: "x; DROP TABLE y; --" })).toThrow(
      /tablePrefix/,
    );
  });
});

afterAll(async () => {
  if (pool) {
    for (const prefix of created) {
      await pool.query(`DROP TABLE IF EXISTS ${prefix}proposals, ${prefix}events`);
    }
    await pool.end();
  }
  await pglite.close();
});
