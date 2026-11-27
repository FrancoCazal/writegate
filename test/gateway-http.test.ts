import { mkdtemp } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { type CallToolResult, InMemoryTransport, McpServer } from "@modelcontextprotocol/server";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  actorFromKey,
  CallLog,
  createMcpProxy,
  type GatewayHttp,
  generateKey,
  hashKey,
  keyVerifier,
  type LimitRule,
  matchesAny,
  RateLimiter,
  ReadCache,
  readCallLog,
  serveHttp,
} from "../src/mcp/index.js";

/** An upstream with two reads, one that fails, and a write; it counts what reached it. */
async function upstream() {
  const calls: Record<string, number> = {};
  const notes: string[] = [];
  const count = (tool: string) => {
    calls[tool] = (calls[tool] ?? 0) + 1;
  };
  const server = new McpServer({ name: "places", version: "1" });
  const read = { annotations: { readOnlyHint: true } };
  server.registerTool("search", { description: "Search places", inputSchema: z.object({ query: z.string() }), ...read }, async ({ query }) => {
    count("search");
    return { content: [{ type: "text", text: `results for ${query}` }] };
  });
  server.registerTool("forecast", { description: "Weather", inputSchema: z.object({ city: z.string() }), ...read }, async ({ city }) => {
    count("forecast");
    return { content: [{ type: "text", text: `sunny in ${city}` }] };
  });
  server.registerTool("broken", { description: "Always fails", inputSchema: z.object({}), ...read }, async () => {
    count("broken");
    return { content: [{ type: "text", text: "upstream down" }], isError: true };
  });
  server.registerTool("save_place", { description: "Save a place", inputSchema: z.object({ name: z.string() }) }, async ({ name }) => {
    count("save_place");
    notes.push(name);
    return { content: [{ type: "text", text: `saved ${name}` }] };
  });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: "writegate", version: "1" });
  await client.connect(clientSide);
  return { client, calls, notes };
}

const open: { close: () => Promise<unknown> }[] = [];
afterEach(async () => {
  await Promise.allSettled(open.splice(0).map((item) => item.close()));
});

async function gateway(extraLimits: LimitRule[] = []) {
  const up = await upstream();
  const keys = { ana: generateKey(), bob: generateKey() };
  const users: Record<string, string[]> = {
    ana: ["places__*"],
    // bob may search and see the weather; he may not save.
    bob: ["places__search", "places__forecast"],
  };
  const logPath = join(await mkdtemp(join(tmpdir(), "writegate-gw-")), "calls.jsonl");
  const log = new CallLog(logPath);
  const proxy = await createMcpProxy({
    actor: actorFromKey,
    upstreams: [{ name: "places", client: up.client, trustReadOnlyHints: true }],
    access: (actor, tool) => matchesAny(users[actor] ?? [], tool),
    limits: new RateLimiter([{ tools: "places__search", perMinute: 2 }, ...extraLimits]),
    cache: new ReadCache([{ tools: "places__forecast", ttlSeconds: 60 }]),
    log,
    runId: (_ctx, actor) => `http:${actor}`,
  });
  const http: GatewayHttp = await serveHttp({
    proxy,
    verifier: keyVerifier(Object.entries(keys).map(([name, key]) => ({ name, keyHash: hashKey(key) }))),
    port: 0,
  });
  open.push(http);

  const connect = async (key: string, answer?: (message: string) => boolean) => {
    const client = new Client(
      { name: "host", version: "1" },
      answer
        ? {
            capabilities: { elicitation: { form: {} } },
            // The 2026-07-28 protocol, where a request can come back with a question.
            versionNegotiation: { mode: "auto" },
          }
        : {},
    );
    if (answer) {
      client.setRequestHandler("elicitation/create", (request) => {
        const message = String((request.params as { message?: unknown }).message ?? "");
        return Promise.resolve({ action: "accept" as const, content: { approve: answer(message) } });
      });
    }
    await client.connect(
      new StreamableHTTPClientTransport(new URL(http.url), {
        requestInit: { headers: { Authorization: `Bearer ${key}` } },
      }),
    );
    open.push(client);
    return client;
  };
  const textOf = (result: unknown) =>
    ((result as CallToolResult).content[0] as { text: string } | undefined)?.text ?? "";
  return { ...up, keys, http, connect, log, logPath, textOf };
}

/** A raw request, to set headers fetch would not let through, such as Host. */
function raw(url: string, headers: Record<string, string>, body: string): Promise<{ status: number; headers: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const req = httpRequest(
      { host: target.hostname, port: target.port, path: target.pathname, method: "POST", headers },
      (res) => {
        res.resume();
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers }));
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

const listTools = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
const jsonHeaders = { "content-type": "application/json", accept: "application/json, text/event-stream" };

describe("the gateway over HTTP", () => {
  it("lets in only a known key, and says how to authenticate", async () => {
    const gw = await gateway();
    const none = await fetch(gw.http.url, { method: "POST", headers: jsonHeaders, body: listTools });
    expect(none.status).toBe(401);
    expect(none.headers.get("www-authenticate")).toMatch(/^Bearer/);
    const wrong = await fetch(gw.http.url, {
      method: "POST",
      headers: { ...jsonHeaders, authorization: `Bearer ${generateKey()}` },
      body: listTools,
    });
    expect(wrong.status).toBe(401);
    expect((await fetch(new URL("/healthz", gw.http.url))).status).toBe(200);
    expect((await fetch(new URL("/other", gw.http.url))).status).toBe(404);
  });

  it("refuses a request for another host or from a web page, key or not", async () => {
    const gw = await gateway();
    const auth = { ...jsonHeaders, authorization: `Bearer ${gw.keys.ana}` };
    const rebound = await raw(gw.http.url, { ...auth, host: "attacker.example" }, listTools);
    expect(rebound.status).toBe(403);
    const page = await fetch(gw.http.url, {
      method: "POST",
      headers: { ...auth, origin: "https://attacker.example" },
      body: listTools,
    });
    expect(page.status).toBe(403);
  });

  it("shows each user only the tools they may use, and hides the others completely", async () => {
    const gw = await gateway();
    const ana = await gw.connect(gw.keys.ana);
    const bob = await gw.connect(gw.keys.bob);
    const names = async (client: Client) => (await client.listTools()).tools.map((tool) => tool.name).sort();
    expect(await names(ana)).toEqual(["places__broken", "places__forecast", "places__save_place", "places__search"]);
    expect(await names(bob)).toEqual(["places__forecast", "places__search"]);

    const forbidden = await bob.callTool({ name: "places__save_place", arguments: { name: "x" } });
    const missing = await bob.callTool({ name: "places__nothing", arguments: {} });
    // A tool bob may not use reads exactly like one that does not exist.
    expect(gw.textOf(forbidden)).toBe(gw.textOf(missing));
    expect(forbidden.isError).toBe(true);
    expect(gw.calls.save_place).toBeUndefined();
    await gw.log.flush();
    expect((await readCallLog(gw.logPath)).map((record) => [record.user, record.tool, record.outcome])).toEqual([
      ["bob", "places__save_place", "denied"],
    ]);
  });

  it("caps each user's calls, and a refused call reaches nothing", async () => {
    const gw = await gateway();
    const ana = await gw.connect(gw.keys.ana);
    const bob = await gw.connect(gw.keys.bob);
    const search = (client: Client, query: string) => client.callTool({ name: "places__search", arguments: { query } });
    expect(gw.textOf(await search(ana, "a"))).toBe("results for a");
    expect(gw.textOf(await search(ana, "b"))).toBe("results for b");
    const refused = await search(ana, "c");
    expect(refused.isError).toBe(true);
    expect(gw.textOf(refused)).toMatch(/^Rate limit: places__search allows 2 calls per minute for ana\. Nothing was called\./);
    // bob has his own count.
    expect(gw.textOf(await search(bob, "d"))).toBe("results for d");
    expect(gw.calls.search).toBe(3);
    await gw.log.flush();
    const outcomes = (await readCallLog(gw.logPath)).map((record) => `${record.user}:${record.outcome}`);
    expect(outcomes).toEqual(["ana:ok", "ana:ok", "ana:limited", "bob:ok"]);
  });

  it("answers a cached read without calling the upstream, for everyone", async () => {
    const gw = await gateway();
    const ana = await gw.connect(gw.keys.ana);
    const bob = await gw.connect(gw.keys.bob);
    const forecast = (client: Client, city: string) => client.callTool({ name: "places__forecast", arguments: { city } });
    expect(gw.textOf(await forecast(ana, "Asunción"))).toBe("sunny in Asunción");
    expect(gw.textOf(await forecast(bob, "Asunción"))).toBe("sunny in Asunción");
    expect(gw.textOf(await forecast(bob, "Encarnación"))).toBe("sunny in Encarnación");
    expect(gw.calls.forecast).toBe(2);
    await gw.log.flush();
    const records = await readCallLog(gw.logPath);
    expect(records.map((record) => record.outcome)).toEqual(["ok", "cached", "ok"]);
    expect(records[0]?.ms).toBeTypeOf("number");
    // The log keeps a digest of what was asked, not the place.
    expect(JSON.stringify(records)).not.toContain("Asunción");
  });

  it("passes an upstream error through, uncached and logged as an error", async () => {
    const gw = await gateway();
    const ana = await gw.connect(gw.keys.ana);
    const first = await ana.callTool({ name: "places__broken", arguments: {} });
    expect(first.isError).toBe(true);
    expect(gw.textOf(first)).toBe("upstream down");
    await gw.log.flush();
    expect((await readCallLog(gw.logPath)).map((record) => record.outcome)).toEqual(["error"]);
  });

  it("puts a write to the person through the client, and runs it once", async () => {
    const gw = await gateway();
    const asked: string[] = [];
    const ana = await gw.connect(gw.keys.ana, (message) => {
      asked.push(message);
      return true;
    });
    const result = await ana.callTool({ name: "places__save_place", arguments: { name: "Café Consulado" } });
    expect(gw.textOf(result)).toBe("saved Café Consulado");
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatch(/Café Consulado/);
    expect(gw.notes).toEqual(["Café Consulado"]);
  });

  it("leaves a write waiting for a client on the 2025 protocol, which cannot be asked", async () => {
    const gw = await gateway();
    const ana = await gw.connect(gw.keys.ana);
    const result = await ana.callTool({ name: "places__save_place", arguments: { name: "Lido Bar" } });
    expect(gw.textOf(result)).toMatch(/^Waiting for approval\. Nothing has run yet\./);
    expect(gw.notes).toEqual([]);
  });

  it("does not ask the person about a write the limits would refuse", async () => {
    const gw = await gateway([{ tools: "places__save_place", perDay: 0 }]);
    const asked: string[] = [];
    const ana = await gw.connect(gw.keys.ana, (message) => {
      asked.push(message);
      return true;
    });
    const result = await ana.callTool({ name: "places__save_place", arguments: { name: "Lido Bar" } });
    expect(result.isError).toBe(true);
    expect(gw.textOf(result)).toMatch(/^Rate limit: places__save_place allows 0 calls per day \(UTC\)/);
    expect(asked).toEqual([]);
    expect(gw.notes).toEqual([]);
  });
});
