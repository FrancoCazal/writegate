import { toolPattern } from "./patterns.js";

/**
 * Rate limits on upstream calls. Each rule names tools by pattern and caps
 * calls in up to four windows. A call counts when it reaches the upstream,
 * whatever the upstream answers: a provider bills a failed request too. An
 * answer from the cache reaches nothing and counts nothing.
 */

export type Window = "minute" | "hour" | "day" | "month";

export interface LimitRule {
  /** Tool pattern: `brave__*`, `maps__search_places`. */
  tools: string;
  /** `user` (default): each user has their own count. `all`: one count for
   *  everyone, for a quota the gateway pays for once, such as an API's month. */
  scope?: "user" | "all";
  perMinute?: number | undefined;
  perHour?: number | undefined;
  /** Per calendar day, UTC. */
  perDay?: number | undefined;
  /** Per calendar month, UTC: the way providers count a monthly quota. */
  perMonth?: number | undefined;
}

export type LimitDecision =
  | { ok: true }
  | {
      ok: false;
      rule: LimitRule;
      window: Window;
      limit: number;
      /** When the next call fits, in milliseconds from the check. */
      retryAfterMs: number;
    };

const ROLLING: Record<"minute" | "hour", number> = { minute: 60_000, hour: 3_600_000 };

/** The calendar period a date falls in: `2026-11-27`, `2026-11`. */
function period(window: "day" | "month", at: Date): string {
  const iso = at.toISOString();
  return window === "day" ? iso.slice(0, 10) : iso.slice(0, 7);
}

/** When the period after `at`'s begins. */
function nextPeriodStart(window: "day" | "month", at: Date): number {
  return window === "day"
    ? Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate() + 1)
    : Date.UTC(at.getUTCFullYear(), at.getUTCMonth() + 1, 1);
}

interface Counter {
  /** Timestamps in the last hour, oldest first, for the rolling windows. */
  recent: number[];
  day: { period: string; count: number };
  month: { period: string; count: number };
}

interface CompiledRule {
  rule: LimitRule;
  matches: (tool: string) => boolean;
  caps: [Window, number][];
}

function caps(rule: LimitRule): [Window, number][] {
  const out: [Window, number][] = [];
  if (rule.perMinute !== undefined) out.push(["minute", rule.perMinute]);
  if (rule.perHour !== undefined) out.push(["hour", rule.perHour]);
  if (rule.perDay !== undefined) out.push(["day", rule.perDay]);
  if (rule.perMonth !== undefined) out.push(["month", rule.perMonth]);
  return out;
}

export class RateLimiter {
  private readonly rules: CompiledRule[];
  /** By rule index and scope key: the user, or `*` for a rule on everyone. */
  private readonly counters = new Map<string, Counter>();

  constructor(rules: readonly LimitRule[]) {
    this.rules = rules.map((rule) => {
      const compiled = caps(rule);
      if (compiled.length === 0) throw new Error(`The limit on "${rule.tools}" sets no window.`);
      for (const [window, limit] of compiled) {
        if (!Number.isInteger(limit) || limit < 0) {
          throw new Error(`The ${window} limit on "${rule.tools}" must be a whole number, 0 or more.`);
        }
      }
      return { rule, matches: toolPattern(rule.tools), caps: compiled };
    });
  }

  /** Checks every rule on the tool and, when all allow it, counts the call.
   *  Synchronous, so two calls arriving together cannot both take the last slot. */
  take(user: string, tool: string, now: Date = new Date()): LimitDecision {
    const applying = this.applying(user, tool);
    for (const { compiled, counter } of applying) {
      const refusal = this.refusal(compiled, counter, now);
      if (refusal) return refusal;
    }
    for (const { counter } of applying) this.count(counter, now);
    return { ok: true };
  }

  /** Whether a call would fit now, without counting it. */
  check(user: string, tool: string, now: Date = new Date()): LimitDecision {
    for (const { compiled, counter } of this.applying(user, tool)) {
      const refusal = this.refusal(compiled, counter, now);
      if (refusal) return refusal;
    }
    return { ok: true };
  }

  /** Counts a call that already happened, such as one read back from the call
   *  log at start, so a restart does not hand out a fresh day or month. */
  record(user: string, tool: string, at: Date, now: Date = new Date()): void {
    for (const { counter } of this.applying(user, tool)) this.count(counter, at, now);
  }

  private applying(user: string, tool: string) {
    const out: { compiled: CompiledRule; counter: Counter }[] = [];
    this.rules.forEach((compiled, index) => {
      if (!compiled.matches(tool)) return;
      const key = `${index}\u0000${compiled.rule.scope === "all" ? "*" : user}`;
      let counter = this.counters.get(key);
      if (!counter) {
        counter = { recent: [], day: { period: "", count: 0 }, month: { period: "", count: 0 } };
        this.counters.set(key, counter);
      }
      out.push({ compiled, counter });
    });
    return out;
  }

  private refusal(compiled: CompiledRule, counter: Counter, now: Date): LimitDecision | undefined {
    const t = now.getTime();
    for (const [window, limit] of compiled.caps) {
      if (window === "minute" || window === "hour") {
        const span = ROLLING[window];
        const inWindow = counter.recent.filter((at) => at > t - span);
        if (inWindow.length >= limit) {
          // The slot frees when the oldest call in the window leaves it.
          const oldest = inWindow[inWindow.length - limit] ?? t;
          return { ok: false, rule: compiled.rule, window, limit, retryAfterMs: limit === 0 ? span : oldest + span - t };
        }
      } else {
        const slot = counter[window];
        const used = slot.period === period(window, now) ? slot.count : 0;
        if (used >= limit) {
          return { ok: false, rule: compiled.rule, window, limit, retryAfterMs: nextPeriodStart(window, now) - t };
        }
      }
    }
    return undefined;
  }

  private count(counter: Counter, at: Date, now: Date = at): void {
    const t = at.getTime();
    // Calls older than an hour leave the rolling windows for good.
    counter.recent = counter.recent.filter((stamp) => stamp > now.getTime() - ROLLING.hour);
    if (t > now.getTime() - ROLLING.hour) {
      counter.recent.push(t);
      counter.recent.sort((a, b) => a - b);
    }
    for (const window of ["day", "month"] as const) {
      const p = period(window, at);
      if (p !== period(window, now)) continue; // a past day or month counts for nothing now
      const slot = counter[window];
      if (slot.period !== p) {
        slot.period = p;
        slot.count = 0;
      }
      slot.count += 1;
    }
  }
}

/** "10 calls per minute", for the model and the person reading the refusal. */
export function describeRefusal(decision: Extract<LimitDecision, { ok: false }>, user: string): string {
  const who = decision.rule.scope === "all" ? "everyone together" : user;
  const per = { minute: "per minute", hour: "per hour", day: "per day (UTC)", month: "per month (UTC)" }[
    decision.window
  ];
  const seconds = Math.max(1, Math.ceil(decision.retryAfterMs / 1000));
  const wait =
    seconds < 120
      ? `${seconds} s`
      : seconds < 7200
        ? `${Math.ceil(seconds / 60)} min`
        : seconds < 172_800
          ? `${Math.ceil(seconds / 3600)} h`
          : `${Math.ceil(seconds / 86_400)} days`;
  return `Rate limit: ${decision.rule.tools} allows ${decision.limit} calls ${per} for ${who}. Nothing was called. The next call fits in ${wait}.`;
}
