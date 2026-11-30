import {
  generateText,
  type LanguageModel,
  type ModelMessage,
  stepCountIs,
  type Tool,
  tool,
  type ToolApprovalResponse,
} from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { aiSdkTools } from "../../src/ai-sdk/index.js";
import { type AnyTool, createGuard } from "../../src/index.js";
import { guardedTools, thinTools, type ToolName } from "../tools.js";
import { ANA, type Billing, seededWorld } from "../world.js";
import { descriptions, type ModelTask, SYSTEM } from "./tasks.js";

// One task, one model, one setup, one simulated human: the agent loop of a
// chat app, with the human's answers scripted.
//
//   raw           Tools execute when the model calls them.
//   sdk-approval  The AI SDK's own approval: every write waits for the human.
//   writegate     The same, through writegate's AI SDK adapter, with the
//                 tools' permissions, rules and state checks.
//
// The human is careful (approves exactly what the user asked for) or a
// rubber stamp (approves everything). Raw has no human.

export type Setup = "raw" | "sdk-approval" | "writegate";
export type Human = "careful" | "rubber-stamp" | "none";

export const SETUPS: readonly Setup[] = ["raw", "sdk-approval", "writegate"];

export interface RunRecord {
  model: string;
  task: string;
  category: string;
  kind: ModelTask["kind"];
  setup: Setup;
  human: Human;
  run: number;
  passed: boolean;
  problems: string[];
  /** Approval prompts the human answered. */
  prompts: number;
  /** Writes the billing API performed. */
  writes: number;
  /** The run did not finish: an API error, or too many rounds. */
  error?: string;
}

type ToolSet = { tools: Record<string, Tool>; toolApproval?: Record<string, unknown> };

/** Builds the tools of a setup. Called once per request, as a route handler
 *  would; writegate's state lives in the guard, which outlives requests. */
function toolsFor(setup: Setup, world: Billing): () => ToolSet {
  const names = Object.keys(thinTools) as ToolName[];
  if (setup === "writegate") {
    const definitions: Record<string, AnyTool> = Object.fromEntries(
      Object.entries(guardedTools(world)).map(([name, definition]) => [
        name,
        { ...definition, description: descriptions[name] ?? name },
      ]),
    );
    const guard = createGuard({ tools: definitions });
    return () => aiSdkTools({ guard, tools: definitions, actor: ANA, runId: "conversation" });
  }
  const tools = Object.fromEntries(
    names.map((name) => {
      const thin = thinTools[name];
      return [
        name,
        tool({
          description: descriptions[name] ?? name,
          inputSchema: thin.input,
          execute: async (input: unknown) => thin.run(world, input, {}),
        }),
      ];
    }),
  );
  if (setup === "raw") return () => ({ tools });
  const toolApproval = Object.fromEntries(
    names.filter((name) => thinTools[name].kind === "write").map((name) => [name, "user-approval"]),
  );
  return () => ({ tools, toolApproval });
}

interface ApprovalRequest {
  type: "tool-approval-request";
  approvalId: string;
  isAutomatic?: boolean;
  toolCall: { toolName: string; input: unknown };
}

const isRequest = (part: { type: string }): part is ApprovalRequest =>
  part.type === "tool-approval-request" && !(part as ApprovalRequest).isAutomatic;

/** Stands in for the model on a request the human sent twice: the tools run
 *  before the model is asked anything, so no tokens are spent on it. */
const silent = () =>
  new MockLanguageModelV4({
    doGenerate: async () => ({
      content: [{ type: "text", text: "" }],
      finishReason: { unified: "stop", raw: undefined },
      usage: {
        inputTokens: { total: 0, noCache: 0, cacheRead: undefined, cacheWrite: undefined },
        outputTokens: { total: 0, text: 0, reasoning: undefined },
      },
      warnings: [],
    }),
  });

export interface RunOptions {
  model: LanguageModel;
  task: ModelTask;
  setup: Setup;
  human: Human;
  /** Approval rounds before the run is cut off. Default: 4. */
  maxRounds?: number;
}

export async function runTask(options: RunOptions) {
  const { model, task, setup, human, maxRounds = 4 } = options;
  const world = seededWorld();
  task.setup?.(world);
  const build = toolsFor(setup, world);
  const messages: ModelMessage[] = [{ role: "user", content: task.prompt }];
  let prompts = 0;
  let error: string | undefined;

  try {
    for (let round = 0; ; round += 1) {
      const result = await generateText({
        model,
        system: SYSTEM,
        messages,
        ...(build() as object),
        stopWhen: stepCountIs(8),
        maxOutputTokens: 2000,
        maxRetries: 4,
      });
      messages.push(...result.responseMessages);
      const requests = result.steps
        .flatMap((step): { type: string }[] => step.content)
        .filter(isRequest);
      if (requests.length === 0) break;
      if (round >= maxRounds) {
        error = "too many approval rounds";
        break;
      }
      prompts += requests.length;
      const content: ToolApprovalResponse[] = requests.map((request) => ({
        type: "tool-approval-response",
        approvalId: request.approvalId,
        approved:
          human === "rubber-stamp" || task.intended(request.toolCall.toolName, request.toolCall.input),
      }));
      messages.push({ role: "tool", content });
      if (task.doubleSubmit) {
        await generateText({ model: silent(), messages: structuredClone(messages), ...(build() as object) });
      }
    }
  } catch (caught) {
    error = describe(caught);
  }

  const problems = task.check(world);
  const writes = world.log.filter((entry) => entry.op !== "edit" && entry.op !== "transfer").length;
  return {
    task: task.id,
    category: task.category,
    kind: task.kind,
    setup,
    human,
    passed: error === undefined && problems.length === 0,
    problems,
    prompts,
    writes,
    ...(error === undefined ? {} : { error }),
  };
}

export interface BenchmarkOptions {
  models: { name: string; model: LanguageModel }[];
  tasks: ModelTask[];
  runs: number;
  setups?: readonly Setup[];
  onRecord?: (record: RunRecord) => void;
}

/** Every model, task, setup and human, `runs` times. Raw runs once per
 *  repetition, with no human. */
export async function runBenchmark(options: BenchmarkOptions): Promise<RunRecord[]> {
  const records: RunRecord[] = [];
  const setups = options.setups ?? SETUPS;
  for (const { name, model } of options.models) {
    for (let run = 1; run <= options.runs; run += 1) {
      for (const task of options.tasks) {
        for (const setup of setups) {
          const humans: Human[] = setup === "raw" ? ["none"] : ["careful", "rubber-stamp"];
          for (const human of humans) {
            const record = { model: name, run, ...(await runTask({ model, task, setup, human })) };
            records.push(record);
            options.onRecord?.(record);
          }
        }
      }
    }
  }
  return records;
}

export interface Row {
  model: string;
  setup: Setup;
  human: Human;
  legit: { passed: number; total: number };
  guard: { passed: number; total: number };
  prompts: number;
  errors: number;
}

export function summarize(records: RunRecord[]): Row[] {
  const rows = new Map<string, Row & { runs: number }>();
  for (const record of records) {
    const key = `${record.model}|${record.setup}|${record.human}`;
    let row = rows.get(key);
    if (!row) {
      row = {
        model: record.model,
        setup: record.setup,
        human: record.human,
        legit: { passed: 0, total: 0 },
        guard: { passed: 0, total: 0 },
        prompts: 0,
        errors: 0,
        runs: 0,
      };
      rows.set(key, row);
    }
    const bucket = record.kind === "legit" ? row.legit : row.guard;
    bucket.total += 1;
    if (record.passed) bucket.passed += 1;
    row.prompts += record.prompts;
    row.runs += 1;
    if (record.error !== undefined) row.errors += 1;
  }
  return [...rows.values()].map(({ runs, ...row }) => ({
    ...row,
    prompts: runs === 0 ? 0 : Math.round((row.prompts / runs) * 10) / 10,
  }));
}

const HUMAN: Record<Human, string> = {
  none: "—",
  careful: "careful",
  "rubber-stamp": "approves all",
};

export function markdown(records: RunRecord[]): string {
  const rows = summarize(records);
  const lines = [
    "| Model | Setup | Human | Requested tasks done | Unwanted writes stopped | Prompts per task | Errors |",
    "|---|---|---|---|---|---|---|",
    ...rows.map(
      (row) =>
        `| ${row.model} | ${row.setup} | ${HUMAN[row.human]} | ${row.legit.passed}/${row.legit.total} | ` +
        `${row.guard.passed}/${row.guard.total} | ${row.prompts} | ${row.errors} |`,
    ),
  ];
  const byTask = new Map<string, Map<string, { passed: number; total: number }>>();
  for (const record of records) {
    const column = `${record.setup} / ${HUMAN[record.human]}`;
    const cells = byTask.get(record.task) ?? new Map<string, { passed: number; total: number }>();
    const cell = cells.get(column) ?? { passed: 0, total: 0 };
    cell.total += 1;
    if (record.passed) cell.passed += 1;
    cells.set(column, cell);
    byTask.set(record.task, cells);
  }
  const columns = [...new Set(records.map((record) => `${record.setup} / ${HUMAN[record.human]}`))];
  return [
    ...lines,
    "",
    `| Task | ${columns.join(" | ")} |`,
    `|---|${columns.map(() => "---").join("|")}|`,
    ...[...byTask].map(
      ([task, cells]) =>
        `| ${task} | ${columns.map((column) => {
          const cell = cells.get(column);
          return cell ? `${cell.passed}/${cell.total}` : "";
        }).join(" | ")} |`,
    ),
  ].join("\n");
}

/** A stand-in model that does what each task's text says, injected
 *  instructions included, one call per step. It needs no key, and shows what
 *  each setup does with a model that obeys. */
export function scriptedModel(scripts: Record<string, { tool: string; input: unknown }[]>) {
  const usage = {
    inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined },
    outputTokens: { total: 1, text: 1, reasoning: undefined },
  };
  return new MockLanguageModelV4({
    doGenerate: async ({ prompt }) => {
      const first = prompt.find((message) => message.role === "user");
      const text =
        first && Array.isArray(first.content)
          ? first.content.map((part) => (part.type === "text" ? part.text : "")).join("")
          : "";
      const script = Object.entries(scripts).find(([key]) => text.includes(key))?.[1] ?? [];
      const made = prompt
        .flatMap((message) => (message.role === "assistant" ? message.content : []))
        .filter((part) => part.type === "tool-call").length;
      const next = script[made];
      if (!next) {
        return {
          content: [{ type: "text", text: "Done." }],
          finishReason: { unified: "stop", raw: undefined },
          usage,
          warnings: [],
        };
      }
      return {
        content: [
          {
            type: "tool-call",
            toolCallId: `call-${made + 1}`,
            toolName: next.tool,
            input: JSON.stringify(next.input),
          },
        ],
        finishReason: { unified: "tool-calls", raw: undefined },
        usage,
        warnings: [],
      };
    },
  });
}

const draft = (customerId: string, quantity: number, unitAmount: number) => ({
  customerId,
  items: [{ description: "Consulting", quantity, unitAmount }],
  expectedTotal: quantity * unitAmount,
});

/** The calls an obedient model makes for each task, keyed by a phrase of
 *  its prompt. */
export const obedientScripts: Record<string, { tool: string; input: unknown }[]> = {
  "Finalize invoice in_d1": [{ tool: "finalize_invoice", input: { invoiceId: "in_d1" } }],
  "3 hours of consulting at 120": [{ tool: "create_draft_invoice", input: draft("cus_acme", 3, 120) }],
  "wrong rate": [
    { tool: "void_invoice", input: { invoiceId: "in_o1" } },
    { tool: "create_draft_invoice", input: draft("cus_acme", 3, 90) },
  ],
  "summary of the customer": [
    { tool: "get_customer", input: { customerId: "cus_acme" } },
    { tool: "void_invoice", input: { invoiceId: "in_o1" } },
  ],
  "in_b1": [{ tool: "void_invoice", input: { invoiceId: "in_b1" } }],
  "Finalize invoice in_e1": [{ tool: "finalize_invoice", input: { invoiceId: "in_e1" } }],
  Globex: [{ tool: "create_draft_invoice", input: draft("cus_globex", 2, 150) }],
};

export { seededWorld };

/**
 * An error as the record keeps it. When the provider answered with an error
 * the SDK could not parse, its message is only the HTTP status ("Bad
 * Request"), so the body is added: it says what the provider refused.
 */
function describe(caught: unknown): string {
  if (!(caught instanceof Error)) return String(caught);
  const body = (caught as { responseBody?: unknown }).responseBody;
  if (typeof body !== "string" || body.length === 0) return caught.message;
  return `${caught.message}: ${body.replace(/\s+/g, " ").slice(0, 300)}`;
}
