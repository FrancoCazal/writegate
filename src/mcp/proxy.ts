import { randomBytes, randomUUID } from "node:crypto";
import type { Client } from "@modelcontextprotocol/client";
import {
  type CallToolResult,
  createRequestStateCodec,
  inputRequired,
  inputResponse,
  Server,
  type ServerContext,
  type Tool,
} from "@modelcontextprotocol/server";
import { z } from "zod";
import { digestOf } from "../digest.js";
import { createGuard, type Guard, type GuardOptions } from "../guard.js";
import type { AnyTool, CallContext, GuardResult, Issue, ProposalView } from "../types.js";
import type { ReadCache } from "./cache.js";
import { argsDigest, type CallOutcome, type CallRecorder } from "./call-log.js";
import { describeRefusal, type RateLimiter } from "./limits.js";

/** An upstream tool's arguments: MCP sends a JSON object. */
export type ToolArgs = Record<string, unknown>;

/** What the proxy does with one upstream tool. */
export type ToolPolicy =
  | "read"
  | "write"
  | "hide"
  | {
      kind: "read";
      authorize?: (args: ToolArgs, ctx: CallContext) => boolean | Promise<boolean>;
    }
  | {
      kind: "write";
      authorize?: (args: ToolArgs, ctx: CallContext) => boolean | Promise<boolean>;
      validate?: (args: ToolArgs, ctx: CallContext) => Issue[] | Promise<Issue[]>;
      snapshot?: (args: ToolArgs, ctx: CallContext) => unknown;
      summarize?: (args: ToolArgs) => string;
      dedupe?: "run" | "none";
    };

export interface Upstream {
  /** Prefixes the upstream's tools: `name__tool`. Letters, digits, `_` and `-`. */
  name: string;
  /** A connected MCP client for the upstream server. */
  client: Client;
  /** Policies by the upstream's own tool name. */
  tools?: Record<string, ToolPolicy>;
  /** Treat tools the upstream marks `readOnlyHint: true` as reads. Off by
   *  default: an annotation is the upstream's claim, not a guarantee. */
  trustReadOnlyHints?: boolean;
}

export interface McpProxyOptions {
  upstreams: Upstream[];
  /** Who the proxy acts for. On stdio, one fixed user; over HTTP, read it from `ctx.http.authInfo`. */
  actor: string | ((ctx: ServerContext) => string);
  /** "elicit" (default): ask the person through the client when the client
   *  supports form elicitation and the caller may answer the proposal, and
   *  fall back to "external" otherwise.
   *  "external": return the proposal, and approve it elsewhere through `guard`. */
  approval?: "elicit" | "external";
  /** Where a person approves a waiting write, named in the answer the model
   *  gets: the gateway's approval page. Never a URL that carries a token. */
  approvalUrl?: string | (() => string | undefined);
  /** Options of the guard, except the tools, which come from the upstreams. */
  guard?: Omit<GuardOptions, "tools">;
  serverInfo?: { name: string; version: string };
  /** Called with each new proposal, for an approval page or a notification. */
  onProposal?: (proposal: ProposalView) => void;
  /** Which tools a user may list and call. Default: every tool, for everyone.
   *  A tool the user may not use is answered exactly as a missing one. */
  access?: (actor: string, tool: string) => boolean;
  /** Caps on upstream calls. A cached answer counts nothing. */
  limits?: RateLimiter;
  /** Answers to reads, for the tools its rules name. */
  cache?: ReadCache;
  /** Every call: who, which tool, what happened, how long the upstream took. */
  log?: CallRecorder;
  /** The run a call belongs to: duplicate writes and the write limit are per
   *  run. Default: the session, or one run per proxy on stdio. */
  runId?: (ctx: ServerContext, actor: string) => string;
}

export interface ProxiedTool {
  /** The name the client sees. */
  name: string;
  upstream: string;
  /** The name on the upstream. */
  upstreamName: string;
  kind: "read" | "write";
}

export interface McpProxy {
  /** Connect it to a transport. One server per connection. */
  server: Server;
  /** A new server over the same tools, guard, limits and cache: one per
   *  request when serving HTTP, where each request gets a fresh instance. */
  createServer(): Server;
  /** Approve, reject or retry proposals outside MCP, for "external" approval. */
  guard: Guard;
  tools: ProxiedTool[];
}

const SEPARATOR = "__";
const APPROVAL_KEY = "writegate_approval";
const ELICITATION_CAPABILITIES_KEY = "io.modelcontextprotocol/clientCapabilities";
const NAME = /^[A-Za-z0-9_-]+$/;

const argsSchema = z.record(z.string(), z.unknown());
const answerSchema = z.object({
  approve: z.boolean().describe("Run this action now"),
});

interface ApprovalState {
  proposalId: string;
  op: "approve" | "retry";
}

/** Raised when the upstream answers a write with `isError`, so the guard
 *  records the proposal as failed. The upstream's own result is kept. */
class UpstreamToolError extends Error {
  constructor(readonly result: CallToolResult) {
    super(textOf(result) || "The upstream tool returned an error.");
  }
}

/** Raised when a rate limit refuses an upstream call. Nothing was called. */
class LimitError extends Error {}

function textOf(result: CallToolResult): string {
  return result.content
    .flatMap((block) => (block.type === "text" ? [block.text] : []))
    .join("\n");
}

function text(message: string, isError = false): CallToolResult {
  return { content: [{ type: "text", text: message }], ...(isError ? { isError } : {}) };
}

async function listAll(client: Client): Promise<Tool[]> {
  const tools: Tool[] = [];
  let cursor: string | undefined;
  do {
    const page = await client.listTools(cursor === undefined ? {} : { cursor });
    tools.push(...page.tools);
    cursor = page.nextCursor;
  } while (cursor);
  return tools;
}

function classify(upstream: Upstream, tool: Tool): ToolPolicy {
  const policy = upstream.tools?.[tool.name];
  if (policy !== undefined) return policy;
  return upstream.trustReadOnlyHints && tool.annotations?.readOnlyHint === true ? "read" : "write";
}

function kindOf(policy: Exclude<ToolPolicy, "hide">): "read" | "write" {
  return typeof policy === "string" ? policy : policy.kind;
}

/** What the model reads. Never the guard's internal objects. */
function describe(result: GuardResult, approvalUrl?: string): CallToolResult {
  switch (result.status) {
    case "executed":
      return result.output as CallToolResult;
    case "pending_approval": {
      const { proposal } = result;
      const where = approvalUrl ? ` on the approval page, ${approvalUrl}` : "";
      return text(
        [
          `Waiting for approval. Nothing has run yet.`,
          `Proposal ${proposal.id}: ${proposal.summary ?? proposal.tool}.`,
          `It expires at ${proposal.expiresAt.toISOString()}.`,
          `Ask the user to approve it${where}. Calling this tool again with the same arguments returns its result once it ran.`,
        ].join("\n"),
      );
    }
    case "in_progress":
      return text(`Proposal ${result.proposalId} is running. Call the tool again for its result.`);
    case "failed": {
      const retry = approvalUrl && result.proposalId ? `\nA person can retry it on the approval page, ${approvalUrl}.` : "";
      return text(`The action failed: ${result.error}${retry}`, true);
    }
    case "denied": {
      const issues = (result.issues ?? []).map((issue) => `- ${issue.code}: ${issue.message}`);
      return text([`Refused (${result.reason}): ${result.message}`, ...issues].join("\n"), true);
    }
  }
}

/** Whether the client can show a form: the request's own capabilities on the
 *  2026-07-28 protocol, the ones it declared at initialization before that. */
function canElicit(server: Server, ctx: ServerContext): boolean {
  const envelope = ctx.mcpReq.envelope as Record<string, unknown> | undefined;
  const declared = (envelope?.[ELICITATION_CAPABILITIES_KEY] ??
    server.getClientCapabilities()) as { elicitation?: { form?: object } } | undefined;
  const elicitation = declared?.elicitation;
  // An empty `elicitation` object means form mode, for older clients.
  return elicitation !== undefined && (elicitation.form !== undefined || Object.keys(elicitation).length === 0);
}

/**
 * An MCP server that sits between a client and other MCP servers. Reads pass
 * through, within the limits and the cache. Writes become writegate
 * proposals: the person approves the exact arguments, and the upstream tool
 * runs once.
 */
export async function createMcpProxy(options: McpProxyOptions): Promise<McpProxy> {
  const { upstreams, approval = "elicit", onProposal, access, limits, cache, log } = options;
  const resolveActor =
    typeof options.actor === "string" ? () => options.actor as string : options.actor;
  const approvalUrl = () =>
    typeof options.approvalUrl === "function" ? options.approvalUrl() : options.approvalUrl;
  // One run per proxy on stdio: a call made twice on the same connection is one proposal.
  const connectionRun = `run:${randomUUID()}`;
  const resolveRun = options.runId ?? ((ctx: ServerContext) => ctx.sessionId ?? connectionRun);

  const guardTools: Record<string, AnyTool> = {};
  const listed: Tool[] = [];
  const proxied: ProxiedTool[] = [];
  const kinds = new Map<string, "read" | "write">();

  const record = (actor: string, tool: string, kind: "read" | "write", outcome: CallOutcome, args: ToolArgs, extra: { ms?: number; limit?: string } = {}) =>
    log?.record({
      at: new Date().toISOString(),
      user: actor,
      tool,
      kind,
      outcome,
      args: argsDigest(args),
      input: args,
      ...extra,
    });

  for (const upstream of upstreams) {
    if (!NAME.test(upstream.name)) {
      throw new Error(`Upstream name "${upstream.name}" may only have letters, digits, "_" and "-".`);
    }
    for (const tool of await listAll(upstream.client)) {
      const policy = classify(upstream, tool);
      if (policy === "hide") continue;
      const name = `${upstream.name}${SEPARATOR}${tool.name}`;
      const kind = kindOf(policy);
      const rules = typeof policy === "string" ? {} : policy;

      /** The one place an upstream is called: limits first, then the call, timed and logged. */
      const call = async (args: ToolArgs, actor: string, meta?: Record<string, unknown>): Promise<CallToolResult> => {
        const decision = limits?.take(actor, name);
        if (decision && !decision.ok) {
          await record(actor, name, kind, "limited", args, { limit: `${decision.rule.tools} ${decision.window}` });
          throw new LimitError(describeRefusal(decision, actor));
        }
        const started = performance.now();
        const elapsed = () => Math.round(performance.now() - started);
        try {
          const result = (await upstream.client.callTool({
            name: tool.name,
            arguments: args,
            ...(meta ? { _meta: meta } : {}),
          })) as CallToolResult;
          await record(actor, name, kind, result.isError ? "error" : "ok", args, { ms: elapsed() });
          return result;
        } catch (error) {
          await record(actor, name, kind, "error", args, { ms: elapsed() });
          throw error;
        }
      };

      if (kind === "read") {
        const read = rules as Partial<Extract<ToolPolicy, { kind: "read" }>>;
        guardTools[name] = {
          kind: "read",
          input: argsSchema,
          ...(read.authorize ? { authorize: read.authorize } : {}),
          execute: async (args: ToolArgs, ctx: CallContext) => {
            const cached = cache?.get(ctx.actor, name, args, ctx.now);
            if (cached) {
              await record(ctx.actor, name, "read", "cached", args);
              return cached;
            }
            try {
              const result = await call(args, ctx.actor);
              cache?.set(ctx.actor, name, args, result, ctx.now);
              return result;
            } catch (error) {
              // A refused read is an answer the model can act on, not a failure.
              if (error instanceof LimitError) return text(error.message, true);
              throw error;
            }
          },
        };
        listed.push({ ...tool, name });
      } else {
        const write = rules as Partial<Extract<ToolPolicy, { kind: "write" }>>;
        guardTools[name] = {
          kind: "write",
          input: argsSchema,
          ...(write.authorize ? { authorize: write.authorize } : {}),
          ...(write.validate ? { validate: write.validate } : {}),
          ...(write.snapshot ? { snapshot: write.snapshot } : {}),
          ...(write.dedupe ? { dedupe: write.dedupe } : {}),
          summarize: write.summarize ?? (() => name),
          execute: async (args: ToolArgs, ctx) => {
            // Passed on for upstreams that honor it. MCP has no standard key.
            const result = await call(args, ctx.actor, { "writegate/idempotencyKey": ctx.idempotencyKey });
            if (result.isError) throw new UpstreamToolError(result);
            return result;
          },
        };
        // A write's result is either the upstream's or a message from the
        // proxy, so the upstream's output schema no longer describes it.
        const { outputSchema: _dropped, ...rest } = tool;
        listed.push({
          ...rest,
          name,
          description: `${tool.description ?? ""}\n\nThis action runs only after a person approves it.`.trim(),
        });
      }
      kinds.set(name, kind);
      proxied.push({ name, upstream: upstream.name, upstreamName: tool.name, kind });
    }
  }

  const guard = createGuard({ ...options.guard, tools: guardTools });
  // Shared by every server instance: over HTTP, the request that carries the
  // person's answer is served by another instance than the one that asked.
  const codec = createRequestStateCodec<ApprovalState>({
    key: randomBytes(32),
    // The answer must come back for the same user and the same tool.
    bind: (ctx) => resolveActor(ctx),
  });

  const prompt = (proposal: ProposalView) =>
    [
      `${proposal.summary ?? proposal.tool}`,
      ``,
      `Arguments: ${JSON.stringify(proposal.input, null, 2)}`,
      `Digest: ${proposal.digest.slice(0, 12)}`,
    ].join("\n");

  const allowed = (actor: string, tool: string) => access === undefined || access(actor, tool);

  function createServer(): Server {
    const server = new Server(options.serverInfo ?? { name: "writegate-mcp", version: "0.5.0" }, {
      capabilities: { tools: {} },
      requestState: { verify: codec.verify },
    });

    const ask = async (ctx: ServerContext, state: ApprovalState, message: string) =>
      inputRequired({
        inputRequests: {
          [APPROVAL_KEY]: inputRequired.elicit({ message, requestedSchema: answerSchema }),
        },
        requestState: await codec.mint(state, ctx),
      });

    server.setRequestHandler("tools/list", (_request, ctx) => {
      const actor = resolveActor(ctx);
      return { tools: listed.filter((tool) => allowed(actor, tool.name)) };
    });

    server.setRequestHandler("tools/call", async (request, ctx) => {
      const name = request.params.name;
      const args = request.params.arguments ?? {};
      const actor = resolveActor(ctx);
      const runId = resolveRun(ctx, actor);
      const kind = kinds.get(name);

      if (kind !== undefined && !allowed(actor, name)) {
        await record(actor, name, kind, "denied", args);
        return describe({ status: "denied", reason: "unknown_tool", message: "No such tool." });
      }

      // A retried request that carries the person's answer.
      const answer = inputResponse(ctx.mcpReq.inputResponses, APPROVAL_KEY);
      const state = ctx.mcpReq.requestState<ApprovalState>();
      if (answer.kind === "elicit" && state) {
        const proposal = await guard.get(state.proposalId);
        // The answer is for this proposal only: same tool, same arguments, same user.
        if (!proposal || proposal.tool !== name || proposal.digest !== digestOf(name, args, actor)) {
          return text("The approval does not match this call. Nothing was run.", true);
        }
        const parsed = answerSchema.safeParse(answer.content);
        const approved = answer.action === "accept" && parsed.success && parsed.data.approve;
        if (!approved) return describe(await guard.reject({ proposalId: proposal.id, actor }));
        const result =
          state.op === "retry"
            ? await guard.retry({ proposalId: proposal.id, actor })
            : await guard.approve({ proposalId: proposal.id, actor, digest: proposal.digest });
        return describe(result);
      }

      // A write the limits would refuse is not put to the person: they would
      // approve something that cannot run. It is counted when it runs.
      if (kind === "write" && limits) {
        const decision = limits.check(actor, name);
        if (!decision.ok) {
          await record(actor, name, kind, "limited", args, { limit: `${decision.rule.tools} ${decision.window}` });
          return text(describeRefusal(decision, actor), true);
        }
      }

      const result = await guard.call({ tool: name, input: args, actor, runId });
      const elicit = approval === "elicit" && canElicit(server, ctx);
      // The client is asked only when its user may answer: an agent whose
      // writes a person approves gets "waiting", and the person the page.
      const answerable = async (proposalId: string) => {
        const proposal = await guard.get(proposalId);
        return proposal && (await guard.canApprove(actor, proposal)) ? proposal : undefined;
      };

      if (result.status === "pending_approval") {
        if (!result.duplicate) onProposal?.(result.proposal);
        if (elicit && (await answerable(result.proposal.id))) {
          return ask(ctx, { proposalId: result.proposal.id, op: "approve" }, prompt(result.proposal));
        }
      }
      if (result.status === "failed" && result.proposalId && elicit) {
        const proposal = await answerable(result.proposalId);
        if (proposal) {
          return ask(
            ctx,
            { proposalId: proposal.id, op: "retry" },
            `The last attempt failed: ${result.error}\nRetry it?\n\n${prompt(proposal)}`,
          );
        }
      }
      return describe(result, approvalUrl());
    });

    return server;
  }

  return { server: createServer(), createServer, guard, tools: proxied };
}
