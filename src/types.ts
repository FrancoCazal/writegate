import type { z } from "zod";

/** A read returns data and changes nothing. A write changes the world. */
export type ToolKind = "read" | "write";

export interface CallContext {
  /** The user the agent acts for. Never the model. */
  actor: string;
  /** One conversation turn or agent run. Duplicate writes are detected inside a run. */
  runId: string;
  now: Date;
}

export interface WriteContext extends CallContext {
  /** The same value on every attempt of one approved proposal. Send it
   *  downstream, so a retry after a lost response does not write twice. */
  idempotencyKey: string;
}

export interface Issue {
  code: string;
  message: string;
  path?: string;
}

interface ToolBase<I> {
  description?: string;
  /** Parsed before anything else runs. The parsed value is what the tool gets. */
  input: z.ZodType<I>;
  /** May this actor make this call? Runs before `validate` and again before a write executes. */
  authorize?: (input: I, ctx: CallContext) => boolean | Promise<boolean>;
}

export interface ReadTool<I = unknown, O = unknown> extends ToolBase<I> {
  kind: "read";
  execute: (input: I, ctx: CallContext) => O | Promise<O>;
}

export interface WriteTool<I = unknown, O = unknown> extends ToolBase<I> {
  kind: "write";
  /** Business rules the schema cannot express. A call with issues never
   *  reaches the human. Runs again just before the write executes. */
  validate?: (input: I, ctx: CallContext) => Issue[] | Promise<Issue[]>;
  /** The state this write depends on. If it differs between the proposal
   *  and the approval, the write is refused as stale. */
  snapshot?: (input: I, ctx: CallContext) => unknown | Promise<unknown>;
  /** One line for the approval prompt. */
  summarize?: (input: I) => string;
  /** "run" (default): the same call twice in one run is one proposal.
   *  "none": every call is its own proposal. */
  dedupe?: "run" | "none";
  execute: (input: I, ctx: WriteContext) => O | Promise<O>;
}

/** A registry holds tools of any input and output, hence `any`. */
export type AnyTool = ReadTool<any, any> | WriteTool<any, any>;

export type ProposalStatus =
  | "pending"
  | "executing"
  | "executed"
  | "failed"
  | "rejected"
  | "expired"
  | "stale";

/** A write waiting for, or past, a human's decision. */
export interface Proposal {
  id: string;
  runId: string;
  actor: string;
  tool: string;
  /** The parsed input. This, and nothing sent later, is what executes. */
  input: unknown;
  /** sha256 over tool, input and actor. */
  digest: string;
  /** sha256 of the tool's snapshot at proposal time, when it has one. */
  stateDigest?: string;
  summary?: string;
  idempotencyKey: string;
  status: ProposalStatus;
  createdAt: Date;
  expiresAt: Date;
  decidedBy?: string;
  decidedAt?: Date;
  /** Times `execute` was invoked. */
  attempts: number;
  output?: unknown;
  error?: string;
  issues?: Issue[];
}

/** What an approval prompt shows. */
export interface ProposalView {
  id: string;
  tool: string;
  input: unknown;
  digest: string;
  summary?: string;
  actor: string;
  runId: string;
  createdAt: Date;
  expiresAt: Date;
}

export type DenyReason =
  | "unknown_tool"
  | "invalid_input"
  | "forbidden"
  | "validation_failed"
  | "write_limit"
  | "not_found"
  | "not_approver"
  | "digest_required"
  | "digest_mismatch"
  | "expired"
  | "rejected_by_user"
  | "stale"
  | "not_retryable";

/** Every method of the guard answers with one of these. Each is safe to hand
 *  back to the model as the tool's result. */
export type GuardResult<O = unknown> =
  | { status: "executed"; output: O; proposalId?: string; replayed?: boolean }
  | { status: "pending_approval"; proposal: ProposalView; duplicate?: boolean }
  | { status: "in_progress"; proposalId: string }
  | { status: "failed"; error: string; retryable: boolean; proposalId?: string }
  | {
      status: "denied";
      reason: DenyReason;
      message: string;
      issues?: Issue[];
      proposalId?: string;
    };

export type AuditEventType =
  | "read"
  | "denied"
  | "proposed"
  | "duplicate"
  | "approved"
  | "rejected"
  | "expired"
  | "stale"
  | "executed"
  | "failed"
  | "retried"
  | "replayed";

export interface AuditEvent {
  at: Date;
  type: AuditEventType;
  runId: string;
  actor: string;
  tool: string;
  proposalId?: string;
  /** The framework's id for the tool call that led here, when it gave one. */
  callId?: string;
  detail?: string;
}

export type InsertOutcome =
  | { kind: "inserted"; proposal: Proposal }
  | { kind: "duplicate"; proposal: Proposal }
  | { kind: "limit" };

/** Where proposals and the audit log live. Every method is one atomic step:
 *  a database-backed store does each in one statement or transaction. */
export interface Store {
  /** Inserts `proposal`, unless the run already has one with the same digest
   *  in `dedupe`, or already has `maxLive` proposals in `live`. */
  insert(
    proposal: Proposal,
    options: {
      dedupe: readonly ProposalStatus[] | false;
      live: readonly ProposalStatus[];
      maxLive: number;
    },
  ): Promise<InsertOutcome>;
  get(id: string): Promise<Proposal | undefined>;
  /** Compare-and-set on the status. Resolves to the updated proposal, or
   *  `undefined` when the status was not one of `from`. */
  transition(
    id: string,
    from: readonly ProposalStatus[],
    to: ProposalStatus,
    patch?: Partial<Proposal>,
  ): Promise<Proposal | undefined>;
  append(event: AuditEvent): Promise<void>;
  events(filter?: { runId?: string; proposalId?: string }): Promise<AuditEvent[]>;
}
