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
   *  supports form elicitation, and fall back to "external" when it does not.
   *  "external": return the proposal, and approve it elsewhere through `guard`. */
  approval?: "elicit" | "external";
  /** Options of the guard, except the tools, which come from the upstreams. */
  guard?: Omit<GuardOptions, "tools">;
  serverInfo?: { name: string; version: string };
  /** Called with each new proposal, for an approval page or a notification. */
  onProposal?: (proposal: ProposalView) => void;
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
function describe(result: GuardResult): CallToolResult {
  switch (result.status) {
    case "executed":
      return result.output as CallToolResult;
    case "pending_approval": {
      const { proposal } = result;
      return text(
        [
          `Waiting for approval. Nothing has run yet.`,
          `Proposal ${proposal.id}: ${proposal.summary ?? proposal.tool}.`,
          `It expires at ${proposal.expiresAt.toISOString()}.`,
          `Ask the user to approve it. Calling this tool again with the same arguments returns its result once it ran.`,
        ].join("\n"),
      );
    }
    case "in_progress":
      return text(`Proposal ${result.proposalId} is running. Call the tool again for its result.`);
    case "failed":
      return text(`The action failed: ${result.error}`, true);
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
 * through. Writes become writegate proposals: the person approves the exact
 * arguments, and the upstream tool runs once.
 */
export async function createMcpProxy(options: McpProxyOptions): Promise<McpProxy> {
  const { upstreams, approval = "elicit", onProposal } = options;
  const resolveActor =
    typeof options.actor === "string" ? () => options.actor as string : options.actor;
  // One run per connection: a call made twice on the same connection is one proposal.
  const connectionRun = `run:${randomUUID()}`;

  const guardTools: Record<string, AnyTool> = {};
  const listed: Tool[] = [];
  const proxied: ProxiedTool[] = [];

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
      const call = (args: ToolArgs, meta?: Record<string, unknown>) =>
        upstream.client.callTool({
          name: tool.name,
          arguments: args,
          ...(meta ? { _meta: meta } : {}),
        }) as Promise<CallToolResult>;

      if (kind === "read") {
        const read = rules as Partial<Extract<ToolPolicy, { kind: "read" }>>;
        guardTools[name] = {
          kind: "read",
          input: argsSchema,
          ...(read.authorize ? { authorize: read.authorize } : {}),
          execute: (args: ToolArgs) => call(args),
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
            const result = await call(args, { "writegate/idempotencyKey": ctx.idempotencyKey });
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
      proxied.push({ name, upstream: upstream.name, upstreamName: tool.name, kind });
    }
  }

  const guard = createGuard({ ...options.guard, tools: guardTools });
  const codec = createRequestStateCodec<ApprovalState>({
    key: randomBytes(32),
    // The answer must come back for the same user and the same tool.
    bind: (ctx) => resolveActor(ctx),
  });
  const server = new Server(options.serverInfo ?? { name: "writegate-mcp", version: "0.3.0" }, {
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

  const prompt = (proposal: ProposalView) =>
    [
      `${proposal.summary ?? proposal.tool}`,
      ``,
      `Arguments: ${JSON.stringify(proposal.input, null, 2)}`,
      `Digest: ${proposal.digest.slice(0, 12)}`,
    ].join("\n");

  server.setRequestHandler("tools/list", () => ({ tools: listed }));

  server.setRequestHandler("tools/call", async (request, ctx) => {
    const name = request.params.name;
    const args = request.params.arguments ?? {};
    const actor = resolveActor(ctx);
    const runId = ctx.sessionId ?? connectionRun;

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

    const result = await guard.call({ tool: name, input: args, actor, runId });
    const elicit = approval === "elicit" && canElicit(server, ctx);

    if (result.status === "pending_approval") {
      if (!result.duplicate) onProposal?.(result.proposal);
      if (elicit) {
        return ask(ctx, { proposalId: result.proposal.id, op: "approve" }, prompt(result.proposal));
      }
    }
    if (result.status === "failed" && result.proposalId && elicit) {
      const proposal = await guard.get(result.proposalId);
      if (proposal) {
        return ask(
          ctx,
          { proposalId: proposal.id, op: "retry" },
          `The last attempt failed: ${result.error}\nRetry it?\n\n${prompt(proposal)}`,
        );
      }
    }
    return describe(result);
  });

  return { server, guard, tools: proxied };
}
