import { appendFile, mkdir, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { sha256 } from "../digest.js";
import { toolPattern } from "./patterns.js";

/**
 * One line per tool call that went through the gateway, reads included: who
 * called what, and what happened. The guard keeps its own audit of writes
 * (proposed, approved, executed); this log answers who used which API, how
 * often and how fast, and it is what rebuilds the day's and the month's
 * counts when the gateway restarts.
 */

export type CallOutcome =
  /** The upstream answered. */
  | "ok"
  /** The upstream answered with an error, or could not be reached. */
  | "error"
  /** Answered from the cache: no upstream call. */
  | "cached"
  /** Refused by a rate limit: no upstream call. */
  | "limited"
  /** The user may not use the tool: no upstream call. */
  | "denied";

export interface CallRecord {
  /** ISO 8601. */
  at: string;
  user: string;
  tool: string;
  kind: "read" | "write";
  outcome: CallOutcome;
  /** Upstream time, for `ok` and `error`. */
  ms?: number;
  /** sha256 of the canonical arguments: enough to tell calls apart, not to read them. */
  args?: string;
  /** The arguments themselves, only with `args: "full"`. */
  input?: unknown;
  /** For `limited`: the rule's pattern and window. */
  limit?: string;
}

export interface CallRecorder {
  record(entry: CallRecord): void | Promise<void>;
}

/** Whether a record reached the upstream, and so counts against limits and cost. */
export const reachedUpstream = (record: CallRecord) => record.outcome === "ok" || record.outcome === "error";

export interface CallLogOptions {
  /** `digest` (default) keeps a hash of the arguments; `full` keeps them, for
   *  debugging; `none` keeps neither. Search queries are often personal. */
  args?: "digest" | "full" | "none";
}

/** A JSON Lines file. Appends are queued, so lines never interleave. */
export class CallLog implements CallRecorder {
  private queue: Promise<void> = Promise.resolve();
  private readonly args: "digest" | "full" | "none";

  constructor(
    readonly path: string,
    options: CallLogOptions = {},
  ) {
    this.args = options.args ?? "digest";
  }

  record(entry: CallRecord): Promise<void> {
    const line: CallRecord = { ...entry };
    if (this.args !== "full") delete line.input;
    if (this.args === "none") delete line.args;
    this.queue = this.queue
      .then(async () => {
        await mkdir(dirname(this.path), { recursive: true });
        await appendFile(this.path, `${JSON.stringify(line)}\n`, "utf8");
      })
      .catch((error: unknown) => {
        process.stderr.write(`[writegate] could not write the call log: ${String(error)}\n`);
      });
    return this.queue;
  }

  /** Resolves when every queued line is written. */
  flush(): Promise<void> {
    return this.queue;
  }
}

/** The arguments' digest, as the log keeps it. */
export const argsDigest = (args: unknown) => sha256(args);

/** Reads a call log. A missing file is an empty log; a damaged line is skipped. */
export async function readCallLog(path: string): Promise<CallRecord[]> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const records: CallRecord[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const value = JSON.parse(line) as CallRecord;
      if (typeof value.at === "string" && typeof value.user === "string" && typeof value.tool === "string") {
        records.push(value);
      }
    } catch {
      // A line cut by a crash mid-write. The rest of the log still counts.
    }
  }
  return records;
}

export interface UsageRow {
  user: string;
  tool: string;
  /** Calls that reached the upstream. */
  calls: number;
  errors: number;
  cached: number;
  limited: number;
  denied: number;
  /** Median and 95th percentile upstream time. */
  p50Ms?: number;
  p95Ms?: number;
  /** calls × the tool's price, when one is configured. */
  costUsd?: number;
}

export interface UsageOptions {
  since?: Date;
  until?: Date;
  /** USD per upstream call, by tool pattern: `{ "brave__*": 0.005 }`. First match wins. */
  prices?: Record<string, number>;
}

function percentile(sorted: number[], p: number): number | undefined {
  if (sorted.length === 0) return undefined;
  const index = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, index)];
}

/** Calls per user and tool, for `writegate-mcp usage`. */
export function summarizeUsage(records: readonly CallRecord[], options: UsageOptions = {}): UsageRow[] {
  const prices = Object.entries(options.prices ?? {}).map(([pattern, usd]) => ({ matches: toolPattern(pattern), usd }));
  const rows = new Map<string, UsageRow & { times: number[] }>();
  for (const record of records) {
    const at = Date.parse(record.at);
    if (options.since && at < options.since.getTime()) continue;
    if (options.until && at >= options.until.getTime()) continue;
    const key = `${record.user}\u0000${record.tool}`;
    let row = rows.get(key);
    if (!row) {
      row = { user: record.user, tool: record.tool, calls: 0, errors: 0, cached: 0, limited: 0, denied: 0, times: [] };
      rows.set(key, row);
    }
    const outcome = record.outcome;
    if (outcome === "ok" || outcome === "error") {
      row.calls += 1;
      if (outcome === "error") row.errors += 1;
      if (typeof record.ms === "number") row.times.push(record.ms);
    } else {
      row[outcome] += 1;
    }
  }
  return [...rows.values()]
    .map(({ times, ...row }) => {
      const sorted = times.sort((a, b) => a - b);
      const price = prices.find((entry) => entry.matches(row.tool))?.usd;
      const p50 = percentile(sorted, 50);
      const p95 = percentile(sorted, 95);
      return {
        ...row,
        ...(p50 === undefined ? {} : { p50Ms: p50 }),
        ...(p95 === undefined ? {} : { p95Ms: p95 }),
        ...(price === undefined ? {} : { costUsd: Math.round(row.calls * price * 10_000) / 10_000 }),
      };
    })
    .sort((a, b) => a.user.localeCompare(b.user) || a.tool.localeCompare(b.tool));
}
