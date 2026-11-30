import { type ChildProcess, spawn } from "node:child_process";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client, type CallToolResult, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { afterEach, describe, expect, it } from "vitest";
import { hashKey } from "../src/mcp/index.js";

// The CLI as a user runs it: `key` makes a key, the server serves the
// configuration over HTTP, and `usage` reads the call log back.

const CLI = resolve("src/mcp/cli.ts");
const NOTES = resolve("examples/notes-server.mjs");
const running: ChildProcess[] = [];

afterEach(() => {
  for (const child of running.splice(0)) child.kill("SIGKILL");
});

function run(args: string[]): Promise<{ stdout: string; stderr: string; code: number | null }> {
  return new Promise((done) => {
    const child = spawn(process.execPath, ["--import", "tsx", CLI, ...args]);
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    child.on("close", (code) => done({ stdout, stderr, code }));
  });
}

/** Starts the gateway and resolves with its URL once it serves. */
function start(config: string): Promise<{ url: string; child: ChildProcess; stderr: () => string }> {
  return new Promise((done, fail) => {
    const child = spawn(process.execPath, ["--import", "tsx", CLI, "--config", config]);
    running.push(child);
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
      const match = /serving \d+ tools at (\S+)/.exec(stderr);
      if (match?.[1]) done({ url: match[1], child, stderr: () => stderr });
    });
    child.on("exit", (code) => fail(new Error(`the gateway exited with ${code}:\n${stderr}`)));
  });
}

function stop(child: ChildProcess): Promise<void> {
  return new Promise((done) => {
    child.once("exit", () => done());
    child.kill("SIGTERM");
  });
}

async function connect(url: string, key: string) {
  const client = new Client({ name: "test", version: "1" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { Authorization: `Bearer ${key}` } } }),
  );
  return client;
}

const textOf = (result: unknown) => ((result as CallToolResult).content[0] as { text: string }).text;

describe("writegate-mcp as a gateway", () => {
  it("makes a key, serves over HTTP within the limits, keeps them across a restart, and reports usage", async () => {
    const made = await run(["key", "ana"]);
    expect(made.code).toBe(0);
    const key = made.stdout.trim();
    expect(key).toMatch(/^wg_/);
    expect(made.stderr).toContain(hashKey(key));

    const dir = await mkdtemp(join(tmpdir(), "writegate-cli-"));
    const config = join(dir, "writegate.config.json");
    await writeFile(
      config,
      JSON.stringify({
        upstreams: { notes: { command: process.execPath, args: [NOTES], trustReadOnlyHints: true } },
        http: { port: 0 },
        users: { ana: { keyHash: hashKey(key), tools: ["notes__list_notes"] } },
        limits: [{ tools: "notes__list_notes", perHour: 1 }],
        callLog: { file: join(dir, "calls.jsonl") },
        prices: { "notes__*": 0.005 },
      }),
    );

    const first = await start(config);
    expect(first.stderr()).toContain("user ana: notes__list_notes");
    const client = await connect(first.url, key);
    expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual(["notes__list_notes"]);
    expect(textOf(await client.callTool({ name: "notes__list_notes", arguments: {} }))).toBe("[]");
    expect(textOf(await client.callTool({ name: "notes__list_notes", arguments: {} }))).toMatch(/^Rate limit/);
    await client.close();
    await stop(first.child);

    // A restart rebuilds the counts from the call log: the hour is still spent.
    const second = await start(config);
    expect(second.stderr()).toContain("counted 1 calls from the call log toward the limits");
    const again = await connect(second.url, key);
    expect(textOf(await again.callTool({ name: "notes__list_notes", arguments: {} }))).toMatch(/^Rate limit/);
    await again.close();
    await stop(second.child);

    const usage = await run(["usage", "--config", config, "--month"]);
    expect(usage.code).toBe(0);
    const row = usage.stdout.split("\n").find((line) => line.startsWith("ana"));
    // user, tool, calls, errors, cached, limited, denied, p50, p95, cost
    expect(row?.split(/\s+/).slice(0, 7)).toEqual(["ana", "notes__list_notes", "1", "0", "0", "2", "0"]);
    expect(usage.stdout).toContain("Estimated cost: 0.0050 USD");
  }, 60_000);

  it("serves the approval page, where a person approves an agent's write", async () => {
    const ana = (await run(["key", "ana"])).stdout.trim();
    const agent = (await run(["key", "agent"])).stdout.trim();
    const dir = await mkdtemp(join(tmpdir(), "writegate-cli-"));
    const config = join(dir, "writegate.config.json");
    await writeFile(
      config,
      JSON.stringify({
        upstreams: { notes: { command: process.execPath, args: [NOTES], trustReadOnlyHints: true, tools: { clear_notes: "hide" } } },
        http: { port: 0 },
        users: {
          ana: { keyHash: hashKey(ana) },
          agent: { keyHash: hashKey(agent), tools: ["notes__*"], approvers: ["ana"] },
        },
      }),
    );

    const gateway = await start(config);
    const page = /approval page: (\S+)/.exec(gateway.stderr())?.[1] ?? "";
    expect(page).toBe(new URL("/approvals", gateway.url).href);
    expect(gateway.stderr()).toContain("user agent: notes__* (writes approved by ana)");

    const client = await connect(gateway.url, agent);
    const add = () => client.callTool({ name: "notes__add_note", arguments: { text: "from the agent" } });
    expect(textOf(await add())).toContain(`Ask the user to approve it on the approval page, ${page}.`);

    // ana, in a browser: sign in with her key, then approve the one waiting write.
    const jar = new Map<string, string>();
    const keep = (response: Response) => {
      for (const line of response.headers.getSetCookie()) {
        const pair = line.split(";")[0] ?? "";
        jar.set(pair.slice(0, pair.indexOf("=")), pair.slice(pair.indexOf("=") + 1));
      }
      return response;
    };
    const headers = () => ({ cookie: [...jar].map(([name, value]) => `${name}=${value}`).join("; ") });
    const get = async () => keep(await fetch(page, { headers: headers() })).text();
    const post = async (path: string, fields: Record<string, string>) =>
      keep(
        await fetch(new URL(path, page), {
          method: "POST",
          redirect: "manual",
          body: new URLSearchParams(fields),
          headers: { ...headers(), origin: new URL(page).origin },
        }),
      );
    const field = (html: string, name: string) => new RegExp(`name="${name}" value="([^"]+)"`).exec(html)?.[1] ?? "";
    const signIn = await get();
    expect((await post("/approvals/sign-in", { sign_in: field(signIn, "sign_in"), key: ana })).status).toBe(303);
    const list = await get();
    expect(list).toContain("proposed by agent");
    const action = /action="([^"]+\/approve)"/.exec(list)?.[1] ?? "";
    expect((await post(action, { csrf: field(list, "csrf"), digest: field(list, "digest") })).status).toBe(303);

    expect(textOf(await add())).toBe("Added note 1.");
    await client.close();
    await stop(gateway.child);
  }, 60_000);

  it("refuses to serve over HTTP without a user", async () => {
    const dir = await mkdtemp(join(tmpdir(), "writegate-cli-"));
    const config = join(dir, "writegate.config.json");
    await writeFile(config, JSON.stringify({ upstreams: { notes: { command: process.execPath, args: [NOTES] } }, http: {} }));
    const result = await run(["--config", config]);
    expect(result.code).toBe(1);
    expect(result.stderr).toMatch(/needs at least one user/);
  });
});
