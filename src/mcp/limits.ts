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
  /** Per calendar day, in `timeZone`. */
  perDay?: number | undefined;
  /** Per calendar month, in `timeZone`: the way providers count a monthly quota. */
  perMonth?: number | undefined;
  /** The IANA zone days and months are counted in, for a provider that counts
   *  them in its own: `America/Los_Angeles`. Default: `UTC`. */
  timeZone?: string | undefined;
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

/** No zone is further than this from UTC. */
const MAX_OFFSET_MS = 15 * 3_600_000;

/** Calendar dates in one time zone. */
class Calendar {
  private readonly format: Intl.DateTimeFormat | undefined;

  /** Throws a `RangeError` for a zone the runtime does not know. */
  constructor(readonly zone: string) {
    this.format =
      zone === "UTC"
        ? undefined
        : new Intl.DateTimeFormat("en-US", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit" });
  }

  /** The date at an instant, in this zone: `2026-11-27`. */
  date(at: number): string {
    if (!this.format) return new Date(at).toISOString().slice(0, 10);
    const parts = this.format.formatToParts(at);
    const part = (type: Intl.DateTimeFormatPartTypes) => parts.find((item) => item.type === type)?.value ?? "";
    return `${part("year")}-${part("month")}-${part("day")}`;
  }

  /** The calendar period an instant falls in: `2026-11-27`, `2026-11`. */
  period(window: "day" | "month", at: number): string {
    const date = this.date(at);
    return window === "day" ? date : date.slice(0, 7);
  }

  /** When the period after `at`'s begins. */
  nextPeriodStart(window: "day" | "month", at: number): number {
    const [year = 0, month = 1, day = 1] = this.date(at).split("-").map(Number);
    const midnight =
      window === "day" ? Date.UTC(year, month - 1, day + 1) : Date.UTC(year, month, 1);
    const target = new Date(midnight).toISOString().slice(0, 10);
    // The first instant whose local date is the target. Searched rather than
    // computed from an offset, because a zone that moves its clocks at
    // midnight starts that day at 01:00. Fifteen hours before the target's
    // UTC midnight every zone is on an earlier day, and fifteen hours after
    // it every zone has reached the target, so the answer lies between.
    let before = midnight - MAX_OFFSET_MS;
    let after = midnight + MAX_OFFSET_MS;
    while (after - before > 1) {
      const middle = Math.floor((before + after) / 2);
      if (this.date(middle) >= target) after = middle;
      else before = middle;
    }
    return after;
  }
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
  calendar: Calendar;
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
      return { rule, matches: toolPattern(rule.tools), caps: compiled, calendar: calendarOf(rule) };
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
    for (const { compiled, counter } of applying) this.count(compiled, counter, now);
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
   *  log at start, so a restart does not hand out a fresh day or month.
   *  Whether it still counts toward any window now. */
  record(user: string, tool: string, at: Date, now: Date = new Date()): boolean {
    let counted = false;
    for (const { compiled, counter } of this.applying(user, tool)) {
      if (this.count(compiled, counter, at, now)) counted = true;
    }
    return counted;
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
        const used = slot.period === compiled.calendar.period(window, t) ? slot.count : 0;
        if (used >= limit) {
          const retryAfterMs = compiled.calendar.nextPeriodStart(window, t) - t;
          return { ok: false, rule: compiled.rule, window, limit, retryAfterMs };
        }
      }
    }
    return undefined;
  }

  /** Counts a call; whether it still counts toward any window at `now`. */
  private count(compiled: CompiledRule, counter: Counter, at: Date, now: Date = at): boolean {
    const t = at.getTime();
    let counted = false;
    // Calls older than an hour leave the rolling windows for good.
    counter.recent = counter.recent.filter((stamp) => stamp > now.getTime() - ROLLING.hour);
    if (t > now.getTime() - ROLLING.hour) {
      counter.recent.push(t);
      counter.recent.sort((a, b) => a - b);
      counted = true;
    }
    for (const window of ["day", "month"] as const) {
      const p = compiled.calendar.period(window, t);
      // A past day or month counts for nothing now.
      if (p !== compiled.calendar.period(window, now.getTime())) continue;
      const slot = counter[window];
      if (slot.period !== p) {
        slot.period = p;
        slot.count = 0;
      }
      slot.count += 1;
      counted = true;
    }
    return counted;
  }
}

function calendarOf(rule: LimitRule): Calendar {
  const zone = rule.timeZone ?? "UTC";
  try {
    return new Calendar(zone);
  } catch {
    throw new Error(`The limit on "${rule.tools}" names a time zone this runtime does not know: "${zone}".`);
  }
}

/** Whether the runtime knows an IANA time zone, such as `America/Los_Angeles`. */
export function isTimeZone(zone: string): boolean {
  try {
    new Calendar(zone);
    return true;
  } catch {
    return false;
  }
}

/** "10 calls per minute", for the model and the person reading the refusal. */
export function describeRefusal(decision: Extract<LimitDecision, { ok: false }>, user: string): string {
  const who = decision.rule.scope === "all" ? "everyone together" : user;
  const zone = decision.rule.timeZone ?? "UTC";
  const per = { minute: "per minute", hour: "per hour", day: `per day (${zone})`, month: `per month (${zone})` }[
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
