import { type ModelMessage, type Tool, tool, type ToolApprovalStatus } from "ai";
import { digestOf } from "../digest.js";
import type { Guard } from "../guard.js";
import type { AnyTool, GuardResult, ProposalView } from "../types.js";

export interface AiSdkToolsOptions {
  guard: Guard;
  /** The same tool definitions the guard was created with. */
  tools: Record<string, AnyTool>;
  /** The signed-in user. Never taken from the model or the message history. */
  actor: string;
  /** One conversation, the same on every request of it. The same write twice
   *  in a run is one proposal. */
  runId: string;
  /** "sdk" (default): writes go through the AI SDK's `toolApproval` flow, so
   *  `tool-approval-request` parts reach your UI as usual, and the call that
   *  runs afterwards must be the one the person was asked about.
   *  "external": a write answers the model that it is waiting, and you
   *  approve it with `guard.approve`. */
  approval?: "sdk" | "external";
  /** Called with each new proposal. */
  onProposal?: (proposal: ProposalView) => void;
}

export interface AiSdkTools {
  /** Pass as `tools` to `generateText`, `streamText` or an agent. */
  tools: Record<string, Tool>;
  /** Pass as `toolApproval` next to them. Empty in "external" mode. */
  toolApproval: Record<
    string,
    (
      input: unknown,
      options: { toolCallId: string; messages: ModelMessage[] },
    ) => Promise<ToolApprovalStatus>
  >;
}

/** What the model gets back: the tool's output, or why there is none. */
export type ModelAnswer =
  | unknown
  | { status: "pending_approval"; message: string; proposalId: string; summary?: string }
  | { status: "in_progress" | "failed" | "denied"; message: string };

function answer(result: GuardResult): ModelAnswer {
  switch (result.status) {
    case "executed":
      return result.output;
    case "pending_approval":
      return {
        status: "pending_approval",
        message: "Waiting for the user's approval. Nothing has run yet.",
        proposalId: result.proposal.id,
        ...(result.proposal.summary === undefined ? {} : { summary: result.proposal.summary }),
      };
    case "in_progress":
      return { status: "in_progress", message: "This action is running." };
    case "failed":
      return { status: "failed", message: result.error };
    case "denied":
      return { status: "denied", message: reasonOf(result) };
  }
}

function reasonOf(result: Extract<GuardResult, { status: "denied" }>): string {
  return [result.message, ...(result.issues ?? []).map((issue) => issue.message)].join(" ");
}

const refused = (message: string) => ({ status: "denied", message }) as const;

const NOT_ASKED = "No approval was asked for this call. Nothing was run.";

/** Whether the history holds an approval request for this tool call. */
function hasApprovalRequest(messages: ModelMessage[], toolCallId: string): boolean {
  return messages.some(
    (message) =>
      message.role === "assistant" &&
      typeof message.content !== "string" &&
      message.content.some(
        (part) => part.type === "tool-approval-request" && part.toolCallId === toolCallId,
      ),
  );
}

/**
 * Turns writegate tools into AI SDK tools.
 *
 * In the AI SDK's approval flow, what runs after an approval is the tool call
 * that the next request's message history carries. Here, asking for the
 * approval creates a writegate proposal bound to the tool call's id, and the
 * call that runs afterwards must match that proposal's digest. It runs once,
 * after the tool's checks pass again, however many times the approval is sent.
 *
 * The binding lives in the guard's store, so a new `aiSdkTools` per request
 * works, as long as the guard's store is shared between requests.
 */
export function aiSdkTools(options: AiSdkToolsOptions): AiSdkTools {
  const { guard, actor, runId, approval = "sdk", onProposal } = options;
  const tools: Record<string, Tool> = {};
  const toolApproval: AiSdkTools["toolApproval"] = {};

  for (const [name, definition] of Object.entries(options.tools)) {
    const call = async (input: unknown, callId?: string) => {
      const result = await guard.call({
        tool: name,
        input,
        actor,
        runId,
        ...(callId === undefined ? {} : { callId }),
      });
      if (result.status === "pending_approval" && !result.duplicate) onProposal?.(result.proposal);
      return result;
    };
    const description = definition.description;

    if (definition.kind === "read" || approval === "external") {
      tools[name] = tool({
        ...(description === undefined ? {} : { description }),
        inputSchema: definition.input,
        execute: async (input: unknown) => answer(await call(input)),
      });
      continue;
    }

    toolApproval[name] = async (input, { toolCallId, messages }) => {
      // Asked about before, in this request or an earlier one. The SDK calls
      // this again before it runs an approved call; the first answer stands.
      if (await guard.findCall({ runId, callId: toolCallId })) return "user-approval";
      // The history says this call was asked about, but not by this guard.
      if (hasApprovalRequest(messages, toolCallId)) return { type: "denied", reason: NOT_ASKED };
      const result = await call(input, toolCallId);
      if (result.status === "pending_approval") {
        const { summary, digest } = result.proposal;
        return { type: "user-approval", reason: `${summary ?? name} (digest ${digest.slice(0, 12)})` };
      }
      if (result.status === "denied") return { type: "denied", reason: reasonOf(result) };
      // The same write already ran, is running or failed in this run: there
      // is nothing new to approve, and `execute` answers with what happened.
      return "not-applicable";
    };

    tools[name] = tool({
      ...(description === undefined ? {} : { description }),
      inputSchema: definition.input,
      execute: async (input: unknown, { toolCallId }: { toolCallId: string }) => {
        const proposal = await guard.findCall({ runId, callId: toolCallId });
        if (!proposal) return refused(NOT_ASKED);
        if (proposal.tool !== name || proposal.digest !== digestOf(name, input, actor)) {
          return refused("These arguments are not the ones the user approved. Nothing was run.");
        }
        return answer(
          await guard.approve({ proposalId: proposal.id, actor, digest: proposal.digest }),
        );
      },
    });
  }

  return { tools, toolApproval };
}
