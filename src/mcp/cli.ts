#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { userInfo } from "node:os";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { getDefaultEnvironment, StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { type ApprovalPage, startApprovalPage } from "./approval-page.js";
import { interpolate, parseConfig } from "./config.js";
import { createMcpProxy, type Upstream } from "./proxy.js";

// writegate-mcp [--config path]
//
// Starts the MCP servers listed in the configuration, and serves them on
// stdio behind writegate. stdout carries the protocol: everything this
// process says goes to stderr.

const log = (message: string) => process.stderr.write(`[writegate] ${message}\n`);

async function main() {
  const flag = process.argv.indexOf("--config");
  const path = resolve(flag === -1 ? "writegate.config.json" : (process.argv[flag + 1] ?? ""));
  const config = parseConfig(JSON.parse(readFileSync(path, "utf8")));
  const actor = config.actor ?? userInfo().username;

  const clients: Client[] = [];
  const upstreams: Upstream[] = [];
  for (const [name, spec] of Object.entries(config.upstreams)) {
    const env: Record<string, string> = { ...getDefaultEnvironment() };
    for (const [key, value] of Object.entries(spec.env)) env[key] = interpolate(value, process.env);
    const transport = new StdioClientTransport({
      command: spec.command,
      args: spec.args,
      env,
      stderr: "inherit",
      ...(spec.cwd ? { cwd: spec.cwd } : {}),
    });
    const client = new Client({ name: "writegate-mcp", version: "0.3.0" });
    await client.connect(transport);
    clients.push(client);
    upstreams.push({
      name,
      client,
      trustReadOnlyHints: spec.trustReadOnlyHints,
      tools: spec.tools,
    });
    log(`connected to ${name}`);
  }

  let approvalPage: ApprovalPage | undefined;
  const proxy = await createMcpProxy({
    actor,
    approval: config.approval,
    upstreams,
    guard: {
      approvalTtlMs: config.approvalTtlMinutes * 60_000,
      maxWritesPerRun: config.maxWritesPerSession,
    },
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
  }

  for (const tool of proxy.tools) log(`${tool.kind.padEnd(5)} ${tool.name}`);
  await proxy.server.connect(new StdioServerTransport());
  log(`serving ${proxy.tools.length} tools for ${actor}`);

  const shutdown = async () => {
    await approvalPage?.close();
    await Promise.allSettled(clients.map((client) => client.close()));
    process.exit(0);
  };
  process.stdin.on("close", shutdown);
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((error: unknown) => {
  log(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
