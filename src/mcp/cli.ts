#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { userInfo } from "node:os";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { getDefaultEnvironment, StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { MemoryStore } from "../memory-store.js";
import { type ApprovalHandler, createApprovalHandler } from "./approval-http.js";
import { type ApprovalPage, startApprovalPage } from "./approval-page.js";
import { ReadCache } from "./cache.js";
import { CallLog, readCallLog, reachedUpstream, summarizeUsage, type UsageRow } from "./call-log.js";
import { type Config, interpolate, parseConfig } from "./config.js";
import { actorFromKey, serveHttp } from "./http.js";
import { generateKey, hashKey, keyVerifier } from "./keys.js";
import { RateLimiter } from "./limits.js";
import { matchesAny } from "./patterns.js";
import { createMcpProxy, type Upstream } from "./proxy.js";

// writegate-mcp [--config path]          serve: stdio, or HTTP when the config has "http"
// writegate-mcp key <name>               make an API key for a gateway user
// writegate-mcp usage [--config path] [--since YYYY-MM-DD | --month]
//
// On stdio, stdout carries the protocol: everything this process says goes
// to stderr.

const VERSION = "0.5.0";
const log = (message: string) => process.stderr.write(`[writegate] ${message}\n`);

function flag(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index === -1 ? undefined : process.argv[index + 1];
}

function loadConfig(): { config: Config; path: string } {
  const path = resolve(flag("--config") ?? "writegate.config.json");
  return { config: parseConfig(JSON.parse(readFileSync(path, "utf8"))), path };
}

async function connectUpstreams(config: Config): Promise<{ clients: Client[]; upstreams: Upstream[] }> {
  const clients: Client[] = [];
  const upstreams: Upstream[] = [];
  for (const [name, spec] of Object.entries(config.upstreams)) {
    const client = new Client({ name: "writegate-mcp", version: VERSION });
    if (spec.url !== undefined) {
      const headers: Record<string, string> = {};
      for (const [key, value] of Object.entries(spec.headers)) headers[key] = interpolate(value, process.env);
      await client.connect(new StreamableHTTPClientTransport(new URL(spec.url), { requestInit: { headers } }));
    } else {
      const env: Record<string, string> = { ...getDefaultEnvironment() };
      for (const [key, value] of Object.entries(spec.env)) env[key] = interpolate(value, process.env);
      const args = spec.args.map((arg) => interpolate(arg, process.env));
      await client.connect(
        new StdioClientTransport({
          command: spec.command as string,
          args,
          env,
          stderr: "inherit",
          ...(spec.cwd ? { cwd: spec.cwd } : {}),
        }),
      );
    }
    clients.push(client);
    upstreams.push({ name, client, trustReadOnlyHints: spec.trustReadOnlyHints, tools: spec.tools });
    log(`connected to ${name}`);
  }
  return { clients, upstreams };
}

/** Limits, cache and call log from the configuration. The day's and the
 *  month's counts are rebuilt from the call log, so a restart starts none over. */
async function policies(config: Config) {
  const callLog = config.callLog === false ? undefined : new CallLog(resolve(config.callLog.file), { args: config.callLog.args });
  const limits = config.limits.length > 0 ? new RateLimiter(config.limits) : undefined;
  if (limits && callLog) {
    const now = new Date();
    let seeded = 0;
    // Each rule keeps what falls in its own current day and month, in its own
    // zone; the rest of the log counts for nothing.
    for (const record of await readCallLog(callLog.path)) {
      if (reachedUpstream(record) && limits.record(record.user, record.tool, new Date(record.at), now)) seeded += 1;
    }
    if (seeded > 0) log(`counted ${seeded} calls from the call log toward the limits`);
  } else if (config.limits.some((rule) => rule.perDay !== undefined || rule.perMonth !== undefined)) {
    log("warning: without a callLog, daily and monthly limits start from zero on every restart");
  }
  const cache = config.cache.length > 0 ? new ReadCache(config.cache) : undefined;
  return { callLog, limits, cache };
}

async function serve() {
  const { config } = loadConfig();
  const { clients, upstreams } = await connectUpstreams(config);
  const { callLog, limits, cache } = await policies(config);
  const guardOptions = {
    approvalTtlMs: config.approvalTtlMinutes * 60_000,
    maxWritesPerRun: config.maxWritesPerSession,
    // Every read adds an audit event; a long-running process keeps the newest.
    store: new MemoryStore({ maxEvents: 10_000 }),
  };
  const shared = {
    approval: config.approval,
    upstreams,
    guard: guardOptions,
    serverInfo: { name: "writegate-mcp", version: VERSION },
    ...(limits ? { limits } : {}),
    ...(cache ? { cache } : {}),
    ...(callLog ? { log: callLog } : {}),
  };
  const closers: (() => Promise<unknown>)[] = [];

  if (config.http) {
    const users = config.users;
    const verifier = keyVerifier(Object.entries(users).map(([name, user]) => ({ name, keyHash: user.keyHash })));
    // A user's writes are approved by the user, unless the configuration names others.
    const approversOf = (user: string) => users[user]?.approvers ?? [user];
    let approvals: ApprovalHandler | undefined;
    let pageUrl: string | undefined;
    const proxy = await createMcpProxy({
      ...shared,
      guard: { ...guardOptions, canApprove: (actor, proposal) => approversOf(proposal.actor).includes(actor) },
      actor: actorFromKey,
      access: (actor, tool) => matchesAny(users[actor]?.tools ?? [], tool),
      // Writes are deduplicated and capped per user and UTC day.
      runId: (_ctx, actor) => `http:${actor}:${new Date().toISOString().slice(0, 10)}`,
      approvalUrl: () => pageUrl,
      onProposal: (proposal) => {
        approvals?.track(proposal);
        if (approvals) log(`waiting for approval: ${proposal.summary ?? proposal.tool}, for ${proposal.actor}`);
      },
    });
    if (config.approvalPage !== false) approvals = createApprovalHandler({ guard: proxy.guard, verifier });
    const http = await serveHttp({
      proxy,
      verifier,
      host: config.http.host,
      port: config.http.port,
      path: config.http.path,
      allowedOrigins: config.http.allowedOrigins,
      ...(config.http.allowedHosts ? { allowedHosts: config.http.allowedHosts } : {}),
      ...(approvals ? { approvals } : {}),
    });
    closers.push(http.close);
    const loopback = ["127.0.0.1", "localhost", "::1"].includes(config.http.host);
    if (!loopback && !config.http.allowedHosts) {
      log(`warning: listening on ${config.http.host}, but only localhost names pass the Host check; list this gateway's names in http.allowedHosts`);
    }
    for (const tool of proxy.tools) log(`${tool.kind.padEnd(5)} ${tool.name}`);
    for (const [name, user] of Object.entries(users)) {
      const approvers = user.approvers ? ` (writes approved by ${user.approvers.join(", ")})` : "";
      log(`user ${name}: ${user.tools.join(", ")}${approvers}`);
    }
    if (approvals) {
      pageUrl = new URL(approvals.path, config.http.publicUrl ?? http.url).href;
      log(`approval page: ${pageUrl}`);
    }
    if (proxy.tools.some((tool) => tool.kind === "write")) {
      log(
        approvals
          ? "writes over HTTP are approved in the client, with form elicitation, or on the approval page"
          : "writes over HTTP are approved in the client, which must support form elicitation",
      );
    }
    log(`serving ${proxy.tools.length} tools at ${http.url}`);
  } else {
    const actor = config.actor ?? userInfo().username;
    let approvalPage: ApprovalPage | undefined;
    const proxy = await createMcpProxy({
      ...shared,
      actor,
      onProposal: (proposal) => {
        approvalPage?.track(proposal);
        if (approvalPage) log(`waiting for approval: ${proposal.summary ?? proposal.tool}`);
      },
    });
    if (config.approvalPage !== false) {
      const { port } = config.approvalPage;
      const start = (on: number) => startApprovalPage({ guard: proxy.guard, actor, port: on });
      approvalPage = await start(port).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "EADDRINUSE") throw error;
        log(`port ${port} is taken; using a free one`);
        return start(0);
      });
      log(`approval page: ${approvalPage.url}`);
      const page = approvalPage;
      closers.push(() => page.close());
    }
    for (const tool of proxy.tools) log(`${tool.kind.padEnd(5)} ${tool.name}`);
    await proxy.server.connect(new StdioServerTransport());
    log(`serving ${proxy.tools.length} tools for ${actor}`);
    process.stdin.on("close", () => void shutdown());
  }

  let closing = false;
  async function shutdown() {
    if (closing) return;
    closing = true;
    await Promise.allSettled(closers.map((close) => close()));
    await callLog?.flush();
    await Promise.allSettled(clients.map((client) => client.close()));
    process.exit(0);
  }
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
}

function key() {
  const name = process.argv[3];
  if (!name || !/^[A-Za-z0-9_-]+$/.test(name)) {
    throw new Error("Usage: writegate-mcp key <name>, where the name has letters, digits, _ and -.");
  }
  const value = generateKey();
  // The key on stdout, alone, so it can be piped; the rest on stderr.
  process.stdout.write(`${value}\n`);
  log(`the key for ${name} is above. It is not stored anywhere: give it to ${name} now.`);
  log(`add this to "users" in the configuration:`);
  process.stderr.write(`${JSON.stringify({ [name]: { keyHash: hashKey(value), tools: ["*"] } }, null, 2)}\n`);
}

function table(rows: UsageRow[]): string {
  const head = ["user", "tool", "calls", "errors", "cached", "limited", "denied", "p50 ms", "p95 ms", "cost USD"];
  const cells = rows.map((row) => [
    row.user,
    row.tool,
    String(row.calls),
    String(row.errors),
    String(row.cached),
    String(row.limited),
    String(row.denied),
    row.p50Ms === undefined ? "" : String(row.p50Ms),
    row.p95Ms === undefined ? "" : String(row.p95Ms),
    row.costUsd === undefined ? "" : row.costUsd.toFixed(4),
  ]);
  const widths = head.map((title, column) => Math.max(title.length, ...cells.map((cell) => cell[column]?.length ?? 0)));
  const line = (cell: string[]) =>
    cell.map((value, column) => (column < 2 ? value.padEnd(widths[column] ?? 0) : value.padStart(widths[column] ?? 0))).join("  ");
  return [line(head), ...cells.map(line)].join("\n");
}

async function usage() {
  const logPath = flag("--log");
  let file = logPath;
  let prices: Record<string, number> = {};
  if (!file) {
    const { config } = loadConfig();
    if (config.callLog === false) throw new Error("The configuration has no callLog. Pass --log <file>.");
    file = config.callLog.file;
    prices = config.prices;
  }
  const now = new Date();
  const since = process.argv.includes("--month")
    ? new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1))
    : flag("--since")
      ? new Date(`${flag("--since")}T00:00:00Z`)
      : undefined;
  if (since && Number.isNaN(since.getTime())) throw new Error("--since takes a date: 2026-11-01.");
  const rows = summarizeUsage(await readCallLog(resolve(file)), { ...(since ? { since } : {}), prices });
  if (rows.length === 0) {
    process.stdout.write("No calls in the log for that period.\n");
    return;
  }
  process.stdout.write(`${table(rows)}\n`);
  const cost = rows.reduce((sum, row) => sum + (row.costUsd ?? 0), 0);
  if (rows.some((row) => row.costUsd !== undefined)) {
    process.stdout.write(`\nEstimated cost: ${cost.toFixed(4)} USD, at the configured prices.\n`);
  }
}

const command = process.argv[2];
const run = command === "key" ? async () => key() : command === "usage" ? usage : serve;

run().catch((error: unknown) => {
  log(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
