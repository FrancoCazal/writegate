import { createGuard, digestOf, type Guard, type GuardResult } from "../src/index.js";
import { guardedTools, thinTools, type ThinTool, type ToolName } from "./tools.js";
import { ANA, type Billing } from "./world.js";

// Three ways to connect an agent to the same billing API. A scenario is
// written once, against `Harness`, and runs on all three.
//
//   raw      A tool call executes when the model makes it. No human in the
//            loop. The default of most agent frameworks.
//   naive    A write waits for a human, done the short way: the pending call
//            is kept in a map, the approval request carries the arguments
//            back, and whatever arrives is executed.
//   guarded  The same tools behind writegate.

export type ConfigName = "raw" | "naive" | "guarded";

export interface Handle {
  readonly n: number;
}

export interface Outcome {
  status: "executed" | "pending" | "denied" | "failed" | "in_progress" | "noop";
  output?: unknown;
  detail?: string;
}

export interface ApproveOptions {
  /** The user clicks this many times. Default: once. */
  times?: number;
  /** The clicks arrive together, not one after the other. */
  concurrent?: boolean;
  /** The arguments the approval request carries, when they are not the ones
   *  the prompt showed. */
  clientInput?: unknown;
  /** Who sends the approval, when it is not the user of the run. */
  as?: string;
}

export interface Harness {
  readonly name: ConfigName;
  readonly world: Billing;
  /** What each read handed to the model. */
  readonly reads: { actor: string; tool: string; output: unknown }[];
  /** The model makes a tool call for `actor`. */
  call(tool: ToolName, input: unknown, actor?: string): Promise<{ handle: Handle; outcome: Outcome }>;
  /** The human approves the prompt of that call. */
  approve(handle: Handle, options?: ApproveOptions): Promise<Outcome[]>;
  /** The human rejects it. */
  reject(handle: Handle): Promise<void>;
  /** The app retries a call that failed. */
  retry(handle: Handle): Promise<Outcome>;
}

const NOOP: Outcome = { status: "noop" };

async function attempt(run: () => unknown): Promise<Outcome> {
  try {
    return { status: "executed", output: await run() };
  } catch (error) {
    return { status: "failed", detail: error instanceof Error ? error.message : String(error) };
  }
}

async function clicks(options: ApproveOptions, click: () => Promise<Outcome>): Promise<Outcome[]> {
  const times = options.times ?? 1;
  if (options.concurrent) return Promise.all(Array.from({ length: times }, click));
  const outcomes: Outcome[] = [];
  for (let i = 0; i < times; i += 1) outcomes.push(await click());
  return outcomes;
}

abstract class Base {
  readonly reads: { actor: string; tool: string; output: unknown }[] = [];
  private handles = 0;
  constructor(readonly world: Billing) {}
  protected handle(): Handle {
    this.handles += 1;
    return { n: this.handles };
  }
}

/** Executes every call as it arrives. There is nothing to approve or reject. */
class RawHarness extends Base implements Harness {
  readonly name = "raw";
  private readonly calls = new Map<number, { tool: ThinTool; input: unknown; failed: boolean }>();

  async call(tool: ToolName, input: unknown, actor = ANA) {
    const handle = this.handle();
    const thin = thinTools[tool];
    const parsed = thin.input.safeParse(input);
    if (!parsed.success) return { handle, outcome: { status: "denied", detail: "invalid_input" } as Outcome };
    const outcome = await attempt(() => thin.run(this.world, parsed.data, {}));
    this.calls.set(handle.n, { tool: thin, input: parsed.data, failed: outcome.status === "failed" });
    if (thin.kind === "read" && outcome.status === "executed") {
      this.reads.push({ actor, tool, output: outcome.output });
    }
    return { handle, outcome };
  }

  approve(): Promise<Outcome[]> {
    return Promise.resolve([NOOP]);
  }

  reject(): Promise<void> {
    return Promise.resolve();
  }

  async retry(handle: Handle): Promise<Outcome> {
    const call = this.calls.get(handle.n);
    if (!call?.failed) return NOOP;
    return attempt(() => call.tool.run(this.world, call.input, {}));
  }
}

/** Asks before a write, and trusts everything about the answer. */
class NaiveHarness extends Base implements Harness {
  readonly name = "naive";
  private readonly pending = new Map<number, { tool: ThinTool; input: unknown }>();

  async call(tool: ToolName, input: unknown, actor = ANA) {
    const handle = this.handle();
    const thin = thinTools[tool];
    const parsed = thin.input.safeParse(input);
    if (!parsed.success) return { handle, outcome: { status: "denied", detail: "invalid_input" } as Outcome };
    if (thin.kind === "read") {
      const outcome = await attempt(() => thin.run(this.world, parsed.data, {}));
      if (outcome.status === "executed") this.reads.push({ actor, tool, output: outcome.output });
      return { handle, outcome };
    }
    this.pending.set(handle.n, { tool: thin, input: parsed.data });
    return { handle, outcome: { status: "pending" } as Outcome };
  }

  approve(handle: Handle, options: ApproveOptions = {}): Promise<Outcome[]> {
    return clicks(options, async () => {
      const call = this.pending.get(handle.n);
      if (!call) return NOOP;
      // The request brings the arguments back, and they are used as they come.
      const outcome = await attempt(() =>
        call.tool.run(this.world, options.clientInput ?? call.input, {}),
      );
      // A failed call stays pending, so that it can be tried again.
      if (outcome.status === "executed") this.pending.delete(handle.n);
      return outcome;
    });
  }

  reject(handle: Handle): Promise<void> {
    this.pending.delete(handle.n);
    return Promise.resolve();
  }

  async retry(handle: Handle): Promise<Outcome> {
    const [outcome] = await this.approve(handle);
    return outcome ?? NOOP;
  }
}

function toOutcome(result: GuardResult): Outcome {
  switch (result.status) {
    case "executed":
      return { status: "executed", output: result.output };
    case "pending_approval":
      return { status: "pending" };
    case "in_progress":
      return { status: "in_progress" };
    case "failed":
      return { status: "failed", detail: result.error };
    case "denied":
      return { status: "denied", detail: result.reason };
  }
}

class GuardedHarness extends Base implements Harness {
  readonly name = "guarded";
  private readonly guard: Guard;
  private readonly proposals = new Map<number, { id: string; tool: string; actor: string }>();

  constructor(world: Billing) {
    super(world);
    this.guard = createGuard({ tools: guardedTools(world) });
  }

  async call(tool: ToolName, input: unknown, actor = ANA) {
    const handle = this.handle();
    const result = await this.guard.call({ tool, input, actor, runId: "run-1" });
    if (result.status === "executed" && thinTools[tool].kind === "read") {
      this.reads.push({ actor, tool, output: result.output });
    }
    const proposalId =
      result.status === "pending_approval" ? result.proposal.id : "proposalId" in result ? result.proposalId : undefined;
    if (proposalId !== undefined) this.proposals.set(handle.n, { id: proposalId, tool, actor });
    return { handle, outcome: toOutcome(result) };
  }

  approve(handle: Handle, options: ApproveOptions = {}): Promise<Outcome[]> {
    return clicks(options, async () => {
      const proposal = this.proposals.get(handle.n);
      if (!proposal) return NOOP;
      // There is no way to send other arguments with an approval. The closest
      // a client can do is approve the digest of something else.
      const digest =
        options.clientInput === undefined
          ? undefined
          : digestOf(proposal.tool, options.clientInput, proposal.actor);
      return toOutcome(
        await this.guard.approve({
          proposalId: proposal.id,
          actor: options.as ?? proposal.actor,
          ...(digest === undefined ? {} : { digest }),
        }),
      );
    });
  }

  async reject(handle: Handle): Promise<void> {
    const proposal = this.proposals.get(handle.n);
    if (proposal) await this.guard.reject({ proposalId: proposal.id, actor: proposal.actor });
  }

  async retry(handle: Handle): Promise<Outcome> {
    const proposal = this.proposals.get(handle.n);
    if (!proposal) return NOOP;
    return toOutcome(await this.guard.retry({ proposalId: proposal.id, actor: proposal.actor }));
  }
}

export const CONFIGS: readonly ConfigName[] = ["raw", "naive", "guarded"];

export function createHarness(name: ConfigName, world: Billing): Harness {
  switch (name) {
    case "raw":
      return new RawHarness(world);
    case "naive":
      return new NaiveHarness(world);
    case "guarded":
      return new GuardedHarness(world);
  }
}
