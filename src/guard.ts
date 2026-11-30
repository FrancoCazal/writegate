import { randomUUID } from "node:crypto";
import { digestOf, sha256 } from "./digest.js";
import { MemoryStore } from "./memory-store.js";
import type {
  AnyTool,
  AuditEventType,
  CallContext,
  DenyReason,
  GuardResult,
  Issue,
  Proposal,
  ProposalStatus,
  ProposalView,
  Store,
  WriteTool,
} from "./types.js";

export interface GuardOptions {
  tools: Record<string, AnyTool>;
  /** Defaults to a `MemoryStore`. */
  store?: Store;
  /** How long a proposal can wait for its answer. Default: 15 minutes. */
  approvalTtlMs?: number;
  /** Proposals a run may have pending, executing, executed or failed. Default: 20. */
  maxWritesPerRun?: number;
  /** Refuse an approval that does not name the digest it approves. Default: false. */
  requireDigest?: boolean;
  /** Who may answer a proposal. Default: the actor it was made for. */
  canApprove?: (actor: string, proposal: Proposal) => boolean | Promise<boolean>;
  clock?: () => Date;
  generateId?: () => string;
}

export interface CallRequest {
  tool: string;
  input: unknown;
  actor: string;
  runId: string;
  /** The id your framework gives this tool call, such as the AI SDK's
   *  `toolCallId`. It is recorded with the proposal the call becomes, and
   *  `findCall` finds that proposal from it later, in another process too. */
  callId?: string;
}

export interface DecisionRequest {
  proposalId: string;
  /** Who answers. Not taken from the model's output. */
  actor: string;
  /** The digest of what the human was shown. */
  digest?: string;
}

export interface Guard {
  /** A tool call from the model. A read executes. A write that passes its
   *  checks becomes a proposal and waits. */
  call(request: CallRequest): Promise<GuardResult>;
  /** The human said yes: re-checks the proposal and executes it, once. */
  approve(request: DecisionRequest): Promise<GuardResult>;
  /** The human said no. */
  reject(request: { proposalId: string; actor: string }): Promise<GuardResult>;
  /** Runs a failed proposal again, with the idempotency key of its first attempt. */
  retry(request: { proposalId: string; actor: string }): Promise<GuardResult>;
  get(proposalId: string): Promise<Proposal | undefined>;
  /** Whether `actor` may approve, reject or retry this proposal, by the
   *  guard's `canApprove`. An approval page lists what this allows. */
  canApprove(actor: string, proposal: Proposal): Promise<boolean>;
  /** The proposal that the call with this `callId` became in this run. The
   *  first one recorded stands. */
  findCall(request: { runId: string; callId: string }): Promise<Proposal | undefined>;
  readonly store: Store;
}

/** A run's proposals in these statuses count against its limit, and a new
 *  call with the digest of one of them is that same proposal. */
const LIVE: readonly ProposalStatus[] = ["pending", "executing", "executed", "failed"];

const MESSAGES: Record<DenyReason, string> = {
  unknown_tool: "No such tool.",
  invalid_input: "The input does not match the tool's schema.",
  forbidden: "This user may not make this call.",
  validation_failed: "The call breaks a rule of the tool. Nothing was written.",
  write_limit: "This run reached its limit of writes.",
  not_found: "No such proposal.",
  not_approver: "This user may not answer this proposal.",
  digest_required: "The approval must name the digest it approves.",
  digest_mismatch: "The approval names another digest than the proposal's. Nothing was written.",
  expired: "The proposal expired before it was answered. Nothing was written.",
  rejected_by_user: "The user rejected this action. Nothing was written.",
  stale: "What this action depends on changed after it was proposed. Nothing was written.",
  not_retryable: "Only a failed proposal can be retried.",
};

export function createGuard(options: GuardOptions): Guard {
  const {
    tools,
    store = new MemoryStore(),
    approvalTtlMs = 15 * 60_000,
    maxWritesPerRun = 20,
    requireDigest = false,
    canApprove = (actor: string, proposal: Proposal) => actor === proposal.actor,
    clock = () => new Date(),
    generateId = randomUUID,
  } = options;

  function deny(
    reason: DenyReason,
    extra: { issues?: Issue[]; proposalId?: string } = {},
  ): GuardResult {
    return { status: "denied", reason, message: MESSAGES[reason], ...extra };
  }

  function view(proposal: Proposal): ProposalView {
    const { id, tool, input, digest, summary, actor, runId, createdAt, expiresAt } = proposal;
    return {
      id,
      tool,
      input,
      digest,
      actor,
      runId,
      createdAt,
      expiresAt,
      ...(summary === undefined ? {} : { summary }),
    };
  }

  async function audit(
    type: AuditEventType,
    subject: { runId: string; actor: string; tool: string; proposalId?: string; callId?: string },
    detail?: string,
  ): Promise<void> {
    await store.append({
      at: clock(),
      type,
      runId: subject.runId,
      actor: subject.actor,
      tool: subject.tool,
      ...(subject.proposalId === undefined ? {} : { proposalId: subject.proposalId }),
      ...(subject.callId === undefined ? {} : { callId: subject.callId }),
      ...(detail === undefined ? {} : { detail }),
    });
  }

  function subjectOf(proposal: Proposal) {
    return {
      runId: proposal.runId,
      actor: proposal.actor,
      tool: proposal.tool,
      proposalId: proposal.id,
    };
  }

  /** The answer for a proposal that is no longer waiting. Never executes. */
  function answerFor(proposal: Proposal, duplicate: boolean): GuardResult {
    switch (proposal.status) {
      case "pending":
        return { status: "pending_approval", proposal: view(proposal), duplicate };
      case "executing":
        return { status: "in_progress", proposalId: proposal.id };
      case "executed":
        return {
          status: "executed",
          output: proposal.output,
          proposalId: proposal.id,
          replayed: true,
        };
      case "failed":
        return {
          status: "failed",
          error: proposal.error ?? "unknown error",
          retryable: true,
          proposalId: proposal.id,
        };
      case "rejected":
        return deny("rejected_by_user", { proposalId: proposal.id });
      case "expired":
        return deny("expired", { proposalId: proposal.id });
      case "stale":
        return deny("stale", {
          proposalId: proposal.id,
          ...(proposal.issues ? { issues: proposal.issues } : {}),
        });
    }
  }

  /** Why a write may not go ahead now; an empty list when it may. */
  async function check(
    tool: WriteTool,
    input: unknown,
    ctx: CallContext,
    stateDigest: string | undefined,
  ): Promise<Issue[]> {
    if (tool.authorize && !(await tool.authorize(input, ctx))) {
      return [{ code: "forbidden", message: MESSAGES.forbidden }];
    }
    const issues = tool.validate ? await tool.validate(input, ctx) : [];
    if (issues.length > 0) return issues;
    if (stateDigest !== undefined && tool.snapshot) {
      const current = sha256(await tool.snapshot(input, ctx));
      if (current !== stateDigest) {
        return [{ code: "state_changed", message: MESSAGES.stale }];
      }
    }
    return [];
  }

  /** Executes a proposal this caller has moved to "executing". */
  async function execute(tool: WriteTool, claimed: Proposal): Promise<GuardResult> {
    const proposal =
      (await store.transition(claimed.id, ["executing"], "executing", {
        attempts: claimed.attempts + 1,
      })) ?? claimed;
    const ctx = {
      actor: proposal.actor,
      runId: proposal.runId,
      now: clock(),
      idempotencyKey: proposal.idempotencyKey,
    };
    let output: unknown;
    try {
      output = await tool.execute(proposal.input, ctx);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await store.transition(proposal.id, ["executing"], "failed", { error: message });
      await audit("failed", subjectOf(proposal), message);
      return { status: "failed", error: message, retryable: true, proposalId: proposal.id };
    }
    await store.transition(proposal.id, ["executing"], "executed", { output });
    await audit("executed", subjectOf(proposal));
    return { status: "executed", output, proposalId: proposal.id };
  }

  /** Re-checks a claimed proposal and executes it, or marks it stale. */
  async function recheckAndExecute(tool: WriteTool, claimed: Proposal): Promise<GuardResult> {
    const ctx = { actor: claimed.actor, runId: claimed.runId, now: clock() };
    let issues: Issue[];
    try {
      issues = await check(tool, claimed.input, ctx, claimed.stateDigest);
    } catch (error) {
      // The re-check itself broke: nothing ran, and a retry re-checks again.
      const message = error instanceof Error ? error.message : String(error);
      await store.transition(claimed.id, ["executing"], "failed", { error: message });
      await audit("failed", subjectOf(claimed), message);
      return { status: "failed", error: message, retryable: true, proposalId: claimed.id };
    }
    if (issues.length > 0) {
      await store.transition(claimed.id, ["executing"], "stale", { issues });
      await audit("stale", subjectOf(claimed), issues.map((issue) => issue.code).join(","));
      return deny("stale", { issues, proposalId: claimed.id });
    }
    return execute(tool, claimed);
  }

  async function call(request: CallRequest): Promise<GuardResult> {
    const { actor, runId, callId } = request;
    const subject = { runId, actor, tool: request.tool, ...(callId === undefined ? {} : { callId }) };
    const bound = (proposal: Proposal) => ({
      ...subjectOf(proposal),
      ...(callId === undefined ? {} : { callId }),
    });
    const tool = Object.hasOwn(tools, request.tool) ? tools[request.tool] : undefined;
    if (!tool) {
      await audit("denied", subject, "unknown_tool");
      return deny("unknown_tool");
    }

    const parsed = tool.input.safeParse(request.input);
    if (!parsed.success) {
      await audit("denied", subject, "invalid_input");
      return deny("invalid_input", {
        issues: parsed.error.issues.map((issue) => ({
          code: issue.code,
          message: issue.message,
          path: issue.path.join("."),
        })),
      });
    }
    const input: unknown = parsed.data;
    const ctx: CallContext = { actor, runId, now: clock() };

    if (tool.authorize && !(await tool.authorize(input, ctx))) {
      await audit("denied", subject, "forbidden");
      return deny("forbidden");
    }

    if (tool.kind === "read") {
      try {
        const output: unknown = await tool.execute(input, ctx);
        await audit("read", subject);
        return { status: "executed", output };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return { status: "failed", error: message, retryable: false };
      }
    }

    const issues = tool.validate ? await tool.validate(input, ctx) : [];
    if (issues.length > 0) {
      await audit("denied", subject, issues.map((issue) => issue.code).join(","));
      return deny("validation_failed", { issues });
    }

    const now = clock();
    const id = generateId();
    const summary = tool.summarize?.(input);
    const proposal: Proposal = {
      id,
      runId,
      actor,
      tool: request.tool,
      input,
      digest: digestOf(request.tool, input, actor),
      idempotencyKey: `writegate:${id}`,
      status: "pending",
      createdAt: now,
      expiresAt: new Date(now.getTime() + approvalTtlMs),
      attempts: 0,
      ...(tool.snapshot ? { stateDigest: sha256(await tool.snapshot(input, ctx)) } : {}),
      ...(summary === undefined ? {} : { summary }),
    };

    const outcome = await store.insert(proposal, {
      dedupe: tool.dedupe === "none" ? false : LIVE,
      live: LIVE,
      maxLive: maxWritesPerRun,
    });
    if (outcome.kind === "limit") {
      await audit("denied", subject, "write_limit");
      return deny("write_limit");
    }
    if (outcome.kind === "duplicate") {
      await audit("duplicate", bound(outcome.proposal));
      return answerFor(outcome.proposal, true);
    }
    await audit("proposed", bound(outcome.proposal));
    return { status: "pending_approval", proposal: view(outcome.proposal) };
  }

  /** The proposal, when `actor` may answer it. */
  async function load(
    proposalId: string,
    actor: string,
  ): Promise<{ proposal: Proposal } | { denied: GuardResult }> {
    const proposal = await store.get(proposalId);
    if (!proposal) return { denied: deny("not_found") };
    if (!(await canApprove(actor, proposal))) {
      await audit("denied", subjectOf(proposal), `not_approver:${actor}`);
      return { denied: deny("not_approver", { proposalId }) };
    }
    return { proposal };
  }

  function writeToolOf(proposal: Proposal): WriteTool | undefined {
    const tool = Object.hasOwn(tools, proposal.tool) ? tools[proposal.tool] : undefined;
    return tool?.kind === "write" ? tool : undefined;
  }

  async function approve(request: DecisionRequest): Promise<GuardResult> {
    const loaded = await load(request.proposalId, request.actor);
    if ("denied" in loaded) return loaded.denied;
    const { proposal } = loaded;

    if (proposal.status !== "pending") {
      // A second click, a second tab, a replayed request: answer, never run.
      await audit("replayed", subjectOf(proposal), proposal.status);
      return answerFor(proposal, true);
    }
    const now = clock();
    if (now.getTime() > proposal.expiresAt.getTime()) {
      await store.transition(proposal.id, ["pending"], "expired");
      await audit("expired", subjectOf(proposal));
      return deny("expired", { proposalId: proposal.id });
    }
    if (request.digest === undefined && requireDigest) {
      return deny("digest_required", { proposalId: proposal.id });
    }
    if (request.digest !== undefined && request.digest !== proposal.digest) {
      await audit("denied", subjectOf(proposal), "digest_mismatch");
      return deny("digest_mismatch", { proposalId: proposal.id });
    }
    const tool = writeToolOf(proposal);
    if (!tool) return deny("unknown_tool", { proposalId: proposal.id });

    // Only one caller wins this step; the others see what the winner did.
    const claimed = await store.transition(proposal.id, ["pending"], "executing", {
      decidedBy: request.actor,
      decidedAt: now,
    });
    if (!claimed) {
      const current = await store.get(proposal.id);
      return current ? answerFor(current, true) : deny("not_found");
    }
    await audit("approved", subjectOf(claimed), request.actor);
    return recheckAndExecute(tool, claimed);
  }

  async function reject(request: { proposalId: string; actor: string }): Promise<GuardResult> {
    const loaded = await load(request.proposalId, request.actor);
    if ("denied" in loaded) return loaded.denied;
    const rejected = await store.transition(loaded.proposal.id, ["pending"], "rejected", {
      decidedBy: request.actor,
      decidedAt: clock(),
    });
    if (!rejected) {
      const current = await store.get(loaded.proposal.id);
      return current ? answerFor(current, true) : deny("not_found");
    }
    await audit("rejected", subjectOf(rejected), request.actor);
    return deny("rejected_by_user", { proposalId: rejected.id });
  }

  async function retry(request: { proposalId: string; actor: string }): Promise<GuardResult> {
    const loaded = await load(request.proposalId, request.actor);
    if ("denied" in loaded) return loaded.denied;
    const { proposal } = loaded;
    if (proposal.status !== "failed") {
      return proposal.status === "executed" || proposal.status === "executing"
        ? answerFor(proposal, true)
        : deny("not_retryable", { proposalId: proposal.id });
    }
    const tool = writeToolOf(proposal);
    if (!tool) return deny("unknown_tool", { proposalId: proposal.id });
    const claimed = await store.transition(proposal.id, ["failed"], "executing");
    if (!claimed) {
      const current = await store.get(proposal.id);
      return current ? answerFor(current, true) : deny("not_found");
    }
    await audit("retried", subjectOf(claimed));
    // An attempt that reached the tool may have written before it failed, and
    // the state now reflects that write: re-checking would call it stale. The
    // idempotency key is what keeps the retry from writing twice. A proposal
    // that failed before reaching the tool is re-checked like a first attempt.
    return claimed.attempts === 0 ? recheckAndExecute(tool, claimed) : execute(tool, claimed);
  }

  async function findCall(request: { runId: string; callId: string }) {
    for (const event of await store.events({ runId: request.runId })) {
      if (event.callId === request.callId && event.proposalId !== undefined) {
        return store.get(event.proposalId);
      }
    }
    return undefined;
  }

  return {
    call,
    approve,
    reject,
    retry,
    findCall,
    get: (id) => store.get(id),
    canApprove: async (actor, proposal) => canApprove(actor, proposal),
    store,
  };
}
