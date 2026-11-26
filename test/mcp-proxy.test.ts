import { Client } from "@modelcontextprotocol/client";
import { type CallToolResult, InMemoryTransport, McpServer } from "@modelcontextprotocol/server";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { createMcpProxy, type McpProxyOptions, type Upstream } from "../src/mcp/index.js";

/** An upstream MCP server with a notes store, and a record of what ran. */
async function upstream() {
  const notes: string[] = [];
  const keys: unknown[] = [];
  let failNext = false;
  const server = new McpServer({ name: "notes", version: "1" });
  server.registerTool(
    "search",
    {
      description: "Search notes",
      inputSchema: z.object({ query: z.string() }),
      annotations: { readOnlyHint: true },
    },
    async ({ query }) => ({
      content: [{ type: "text", text: JSON.stringify(notes.filter((note) => note.includes(query))) }],
    }),
  );
  server.registerTool(
    "create_note",
    {
      description: "Create a note",
      inputSchema: z.object({ text: z.string() }),
      outputSchema: z.object({ count: z.number() }),
    },
    async ({ text }, ctx) => {
      keys.push(ctx.mcpReq._meta?.["writegate/idempotencyKey"]);
      if (failNext) {
        failNext = false;
        return { content: [{ type: "text", text: "storage unavailable" }], isError: true };
      }
      notes.push(text);
      return { content: [{ type: "text", text: `saved` }], structuredContent: { count: notes.length } };
    },
  );
  server.registerTool(
    "delete_all",
    { description: "Delete every note", inputSchema: z.object({}) },
    async () => {
      notes.length = 0;
      return { content: [{ type: "text", text: "deleted" }] };
    },
  );
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: "writegate", version: "1" });
  await client.connect(clientSide);
  return {
    notes,
    keys,
    client,
    failNextWrite: () => {
      failNext = true;
    },
  };
}

type Answer = { action: "accept" | "decline" | "cancel"; content?: { approve: boolean } };

/** A proxy in front of that upstream, and a host client in front of the proxy. */
async function setup(
  options: {
    upstream?: Partial<Upstream>;
    proxy?: Partial<McpProxyOptions>;
    /** The host can show forms, and answers them in this order. */
    answers?: Answer[];
  } = {},
) {
  const up = await upstream();
  const proposals: string[] = [];
  const proxy = await createMcpProxy({
    actor: "ana",
    upstreams: [
      {
        name: "notes",
        client: up.client,
        trustReadOnlyHints: true,
        tools: { delete_all: "hide" },
        ...options.upstream,
      },
    ],
    onProposal: (proposal) => proposals.push(proposal.id),
    ...options.proxy,
  });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await proxy.server.connect(serverSide);

  const prompts: string[] = [];
  const answers = options.answers;
  const host = new Client(
    { name: "host", version: "1" },
    answers ? { capabilities: { elicitation: { form: {} } } } : {},
  );
  if (answers) {
    host.setRequestHandler("elicitation/create", async (request) => {
      prompts.push(request.params.message);
      const answer = answers.shift();
      if (!answer) throw new Error("no answer left");
      return answer;
    });
  }
  await host.connect(clientSide);
  const call = async (name: string, args: Record<string, unknown>) =>
    (await host.callTool({ name, arguments: args })) as CallToolResult;
  return { up, proxy, host, call, prompts, proposals };
}

const textOf = (result: CallToolResult) =>
  result.content.map((block) => (block.type === "text" ? block.text : "")).join("\n");

const approve: Answer = { action: "accept", content: { approve: true } };

describe("the tool list", () => {
  it("namespaces the upstream's tools and leaves hidden ones out", async () => {
    const t = await setup();
    const { tools } = await t.host.listTools();
    expect(tools.map((tool) => tool.name).sort()).toEqual(["notes__create_note", "notes__search"]);
  });

  it("marks writes and drops their output schema", async () => {
    const t = await setup();
    const { tools } = await t.host.listTools();
    const write = tools.find((tool) => tool.name === "notes__create_note");
    expect(write?.description).toContain("only after a person approves it");
    expect(write?.outputSchema).toBeUndefined();
    expect(t.proxy.tools.find((tool) => tool.name === "notes__search")?.kind).toBe("read");
  });

  it("treats an annotated read as a write unless the upstream is trusted", async () => {
    const t = await setup({ upstream: { trustReadOnlyHints: false } });
    expect(t.proxy.tools.find((tool) => tool.name === "notes__search")?.kind).toBe("write");
    expect(textOf(await t.call("notes__search", { query: "x" }))).toContain("Waiting for approval");
  });

  it("refuses an upstream name that would break the namespace", async () => {
    const up = await upstream();
    await expect(
      createMcpProxy({ actor: "ana", upstreams: [{ name: "bad name", client: up.client }] }),
    ).rejects.toThrow(/letters, digits/);
  });
});

describe("a read", () => {
  it("passes through", async () => {
    const t = await setup();
    t.up.notes.push("buy milk");
    const result = await t.call("notes__search", { query: "milk" });
    expect(textOf(result)).toBe('["buy milk"]');
    expect(t.prompts).toEqual([]);
  });
});

describe("a write, with a client that can show a form", () => {
  it("asks, then runs once with the arguments shown", async () => {
    const t = await setup({ answers: [approve] });
    const result = await t.call("notes__create_note", { text: "hello" });
    expect(textOf(result)).toBe("saved");
    expect(result.structuredContent).toEqual({ count: 1 });
    expect(t.up.notes).toEqual(["hello"]);
    expect(t.prompts).toHaveLength(1);
    expect(t.prompts[0]).toContain('"text": "hello"');
  });

  it("runs nothing when the person says no", async () => {
    const t = await setup({ answers: [{ action: "accept", content: { approve: false } }] });
    const result = await t.call("notes__create_note", { text: "hello" });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("rejected_by_user");
    expect(t.up.notes).toEqual([]);
  });

  it("runs nothing when the person dismisses the form", async () => {
    const t = await setup({ answers: [{ action: "decline" }] });
    const result = await t.call("notes__create_note", { text: "hello" });
    expect(result.isError).toBe(true);
    expect(t.up.notes).toEqual([]);
  });

  it("returns the first result when the model repeats the call", async () => {
    const t = await setup({ answers: [approve] });
    await t.call("notes__create_note", { text: "hello" });
    const again = await t.call("notes__create_note", { text: "hello" });
    expect(textOf(again)).toBe("saved");
    expect(t.up.notes).toEqual(["hello"]);
    expect(t.prompts).toHaveLength(1);
  });

  it("asks again before retrying a write the upstream failed, with the same key", async () => {
    const t = await setup({ answers: [approve, approve] });
    t.up.failNextWrite();
    const first = await t.call("notes__create_note", { text: "hello" });
    expect(first.isError).toBe(true);
    expect(textOf(first)).toContain("storage unavailable");

    const second = await t.call("notes__create_note", { text: "hello" });
    expect(textOf(second)).toBe("saved");
    expect(t.prompts[1]).toContain("The last attempt failed");
    expect(t.up.notes).toEqual(["hello"]);
    expect(t.up.keys).toHaveLength(2);
    expect(t.up.keys[0]).toBe(t.up.keys[1]);
    expect(t.up.keys[0]).toMatch(/^writegate:/);
  });

  it("never asks about a call its rules refuse", async () => {
    const t = await setup({
      answers: [approve],
      upstream: {
        tools: {
          delete_all: "hide",
          create_note: {
            kind: "write",
            validate: (args) =>
              String(args.text).length > 5
                ? [{ code: "too_long", message: "Notes are at most 5 characters." }]
                : [],
          },
        },
      },
    });
    const result = await t.call("notes__create_note", { text: "far too long" });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("too_long");
    expect(t.prompts).toEqual([]);
    expect(t.up.notes).toEqual([]);
  });
});

describe("a write, approved outside MCP", () => {
  it("waits when the client cannot show a form", async () => {
    const t = await setup();
    const pending = await t.call("notes__create_note", { text: "hello" });
    expect(pending.isError).toBeUndefined();
    expect(textOf(pending)).toContain("Waiting for approval");
    expect(t.up.notes).toEqual([]);
    expect(t.proposals).toHaveLength(1);

    const [proposalId] = t.proposals;
    if (!proposalId) throw new Error("no proposal");
    expect(await t.proxy.guard.approve({ proposalId, actor: "ana" })).toMatchObject({
      status: "executed",
    });
    expect(t.up.notes).toEqual(["hello"]);

    const after = await t.call("notes__create_note", { text: "hello" });
    expect(textOf(after)).toBe("saved");
    expect(t.up.notes).toEqual(["hello"]);
  });

  it("waits when approval is set to external, even if the client can show a form", async () => {
    const t = await setup({ answers: [approve], proxy: { approval: "external" } });
    expect(textOf(await t.call("notes__create_note", { text: "hello" }))).toContain(
      "Waiting for approval",
    );
    expect(t.prompts).toEqual([]);
  });

  it("is one proposal when the model repeats the call", async () => {
    const t = await setup();
    await t.call("notes__create_note", { text: "hello" });
    await t.call("notes__create_note", { text: "hello" });
    expect(t.proposals).toHaveLength(1);
  });

  it("can be answered only by the user the proxy acts for", async () => {
    const t = await setup();
    await t.call("notes__create_note", { text: "hello" });
    const [proposalId] = t.proposals;
    if (!proposalId) throw new Error("no proposal");
    expect(await t.proxy.guard.approve({ proposalId, actor: "bruno" })).toMatchObject({
      reason: "not_approver",
    });
    expect(t.up.notes).toEqual([]);
  });
});
