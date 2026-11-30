import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CallToolResult } from "@modelcontextprotocol/server";
import { describe, expect, it } from "vitest";
import {
  CallLog,
  describeRefusal,
  generateKey,
  hashKey,
  keyVerifier,
  matchesAny,
  RateLimiter,
  ReadCache,
  reachedUpstream,
  readCallLog,
  summarizeUsage,
  toolPattern,
} from "../src/mcp/index.js";
import { parseConfig } from "../src/mcp/config.js";

const at = (iso: string) => new Date(iso);
const ok = (text: string): CallToolResult => ({ content: [{ type: "text", text }] });

describe("tool patterns", () => {
  it("matches a prefix, a suffix, an exact name, and nothing else", () => {
    expect(toolPattern("brave__*")("brave__brave_web_search")).toBe(true);
    expect(toolPattern("brave__*")("maps__search_places")).toBe(false);
    expect(toolPattern("*__search")("notes__search")).toBe(true);
    expect(toolPattern("maps__search_places")("maps__search_places_x")).toBe(false);
    // Characters a regex would read as syntax match themselves.
    expect(toolPattern("a.b__*")("aXb__t")).toBe(false);
    expect(matchesAny(["weather__*", "brave__brave_web_search"], "weather__forecast")).toBe(true);
    expect(matchesAny([], "weather__forecast")).toBe(false);
  });
});

describe("API keys", () => {
  it("are random, prefixed, and stored as a hash", () => {
    const one = generateKey();
    expect(one).toMatch(/^wg_[A-Za-z0-9_-]{43}$/);
    expect(generateKey()).not.toBe(one);
    expect(hashKey(one)).toMatch(/^sha256:[0-9a-f]{64}$/);
  });

  it("name the user they belong to, and refuse anything else", async () => {
    const ana = generateKey();
    const verifier = keyVerifier([{ name: "ana", keyHash: hashKey(ana) }]);
    await expect(verifier.verifyAccessToken(ana)).resolves.toMatchObject({ clientId: "ana" });
    await expect(verifier.verifyAccessToken(generateKey())).rejects.toThrow(/Unknown API key/);
    await expect(verifier.verifyAccessToken(hashKey(ana))).rejects.toThrow(/Unknown API key/);
    await expect(verifier.verifyAccessToken("")).rejects.toThrow(/Unknown API key/);
  });

  it("refuse a configuration where two users share one", () => {
    const hash = hashKey(generateKey());
    expect(() =>
      keyVerifier([
        { name: "ana", keyHash: hash },
        { name: "bob", keyHash: hash },
      ]),
    ).toThrow(/share one key/);
  });
});

describe("rate limits", () => {
  it("cap a rolling minute, and say when the next call fits", () => {
    const limits = new RateLimiter([{ tools: "brave__*", perMinute: 2 }]);
    expect(limits.take("ana", "brave__search", at("2026-11-27T10:00:00Z")).ok).toBe(true);
    expect(limits.take("ana", "brave__search", at("2026-11-27T10:00:20Z")).ok).toBe(true);
    const refused = limits.take("ana", "brave__search", at("2026-11-27T10:00:30Z"));
    expect(refused).toMatchObject({ ok: false, window: "minute", limit: 2, retryAfterMs: 30_000 });
    // A refused call is not counted: it reached nothing.
    expect(limits.take("ana", "brave__search", at("2026-11-27T10:01:00.001Z")).ok).toBe(true);
    // Other tools are not under this rule.
    expect(limits.take("ana", "maps__search", at("2026-11-27T10:00:30Z")).ok).toBe(true);
  });

  it("count each user apart, unless the rule is on everyone", () => {
    const now = at("2026-11-27T10:00:00Z");
    const perUser = new RateLimiter([{ tools: "*", perMinute: 1 }]);
    expect(perUser.take("ana", "t", now).ok).toBe(true);
    expect(perUser.take("bob", "t", now).ok).toBe(true);
    expect(perUser.take("ana", "t", now).ok).toBe(false);

    const shared = new RateLimiter([{ tools: "*", scope: "all", perMinute: 1 }]);
    expect(shared.take("ana", "t", now).ok).toBe(true);
    const refused = shared.take("bob", "t", now);
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(describeRefusal(refused, "bob")).toMatch(/for everyone together/);
  });

  it("count days and months on the UTC calendar, the way providers bill", () => {
    const limits = new RateLimiter([{ tools: "*", perDay: 1, perMonth: 2 }]);
    expect(limits.take("ana", "t", at("2026-11-28T23:00:00Z")).ok).toBe(true);
    const sameDay = limits.take("ana", "t", at("2026-11-28T23:30:00Z"));
    expect(sameDay).toMatchObject({ ok: false, window: "day", retryAfterMs: 30 * 60_000 });
    // Midnight UTC starts a new day, not 24 hours after the first call.
    expect(limits.take("ana", "t", at("2026-11-29T00:00:00Z")).ok).toBe(true);
    // A new day, but the month's two are spent until December.
    const month = limits.take("ana", "t", at("2026-11-30T12:00:00Z"));
    expect(month).toMatchObject({ ok: false, window: "month", retryAfterMs: 12 * 3_600_000 });
    expect(limits.take("ana", "t", at("2026-12-01T00:00:00Z")).ok).toBe(true);
  });

  it("count days and months in the rule's zone, for a provider that counts in its own", () => {
    const pacific = new RateLimiter([{ tools: "maps__*", perDay: 1, timeZone: "America/Los_Angeles" }]);
    // 23:30 on the 27th in Los Angeles, already the 28th in UTC.
    expect(pacific.take("ana", "maps__a", at("2026-11-28T07:30:00Z")).ok).toBe(true);
    const refused = pacific.take("ana", "maps__a", at("2026-11-28T07:45:00Z"));
    // The day ends at midnight in Los Angeles: 08:00 UTC in November.
    expect(refused).toMatchObject({ ok: false, window: "day", retryAfterMs: 15 * 60_000 });
    if (!refused.ok) {
      expect(describeRefusal(refused, "ana")).toBe(
        "Rate limit: maps__* allows 1 calls per day (America/Los_Angeles) for ana. Nothing was called. The next call fits in 15 min.",
      );
    }
    expect(pacific.take("ana", "maps__a", at("2026-11-28T08:00:00Z")).ok).toBe(true);

    const tokyo = new RateLimiter([{ tools: "*", perMonth: 1, timeZone: "Asia/Tokyo" }]);
    // 01:00 on December 1 in Tokyo, still November in UTC.
    expect(tokyo.take("ana", "t", at("2026-11-30T16:00:00Z")).ok).toBe(true);
    expect(tokyo.take("ana", "t", at("2026-12-01T10:00:00Z"))).toMatchObject({
      ok: false,
      window: "month",
      // January 1 in Tokyo starts at 15:00 UTC on December 31.
      retryAfterMs: Date.parse("2026-12-31T15:00:00Z") - Date.parse("2026-12-01T10:00:00Z"),
    });
  });

  it("end a zone's day when its clock says so, on a day with a clock change", () => {
    // Los Angeles moved its clocks forward on 2026-03-08: that day had 23 hours.
    const pacific = new RateLimiter([{ tools: "*", perDay: 1, timeZone: "America/Los_Angeles" }]);
    expect(pacific.take("ana", "t", at("2026-03-08T20:00:00Z")).ok).toBe(true);
    expect(pacific.take("ana", "t", at("2026-03-09T06:30:00Z"))).toMatchObject({ ok: false, retryAfterMs: 30 * 60_000 });
    expect(pacific.take("ana", "t", at("2026-03-09T07:00:00Z")).ok).toBe(true);

    // Asunción moved its clocks from 00:00 to 01:00 on 2023-10-01: that day began at 01:00.
    const asuncion = new RateLimiter([{ tools: "*", perDay: 1, timeZone: "America/Asuncion" }]);
    expect(asuncion.take("ana", "t", at("2023-09-30T20:00:00Z")).ok).toBe(true);
    expect(asuncion.take("ana", "t", at("2023-10-01T03:00:00Z"))).toMatchObject({ ok: false, retryAfterMs: 60 * 60_000 });
    expect(asuncion.take("ana", "t", at("2023-10-01T04:00:00Z")).ok).toBe(true);
  });

  it("rebuild a zone's month from the call log, past the UTC month's start", () => {
    const now = at("2026-12-01T10:00:00Z");
    const tokyo = new RateLimiter([{ tools: "*", perMonth: 2, timeZone: "Asia/Tokyo" }]);
    // December 1 in Tokyo began at 15:00 UTC on November 30.
    expect(tokyo.record("ana", "t", at("2026-11-30T14:00:00Z"), now)).toBe(false);
    expect(tokyo.record("ana", "t", at("2026-11-30T16:00:00Z"), now)).toBe(true);
    expect(tokyo.take("ana", "t", now).ok).toBe(true);
    expect(tokyo.take("ana", "t", now)).toMatchObject({ ok: false, window: "month" });
  });

  it("refuse on one rule without counting on the others", () => {
    const limits = new RateLimiter([
      { tools: "*", perMinute: 10 },
      { tools: "brave__*", perMinute: 1 },
    ]);
    const now = at("2026-11-27T10:00:00Z");
    expect(limits.take("ana", "brave__a", now).ok).toBe(true);
    for (let i = 0; i < 5; i++) expect(limits.take("ana", "brave__a", now).ok).toBe(false);
    // Only the one allowed call counted against the wider rule: nine are left.
    for (let i = 0; i < 9; i++) expect(limits.take("ana", "maps__a", now).ok).toBe(true);
    expect(limits.take("ana", "maps__a", now).ok).toBe(false);
  });

  it("check without counting, and read zero as never", () => {
    const limits = new RateLimiter([
      { tools: "a", perMinute: 1 },
      { tools: "off", perDay: 0 },
    ]);
    const now = at("2026-11-27T10:00:00Z");
    expect(limits.check("ana", "a", now).ok).toBe(true);
    expect(limits.check("ana", "a", now).ok).toBe(true);
    expect(limits.take("ana", "a", now).ok).toBe(true);
    expect(limits.check("ana", "a", now).ok).toBe(false);
    expect(limits.take("ana", "off", now).ok).toBe(false);
  });

  it("rebuild the month from past calls, ignoring other months", () => {
    const now = at("2026-11-27T10:00:00Z");
    const limits = new RateLimiter([{ tools: "brave__*", scope: "all", perMonth: 3, perMinute: 100 }]);
    limits.record("ana", "brave__a", at("2026-10-31T23:59:00Z"), now);
    limits.record("ana", "brave__a", at("2026-11-02T09:00:00Z"), now);
    limits.record("bob", "brave__a", at("2026-11-20T09:00:00Z"), now);
    expect(limits.take("ana", "brave__a", now).ok).toBe(true);
    expect(limits.take("ana", "brave__a", now)).toMatchObject({ ok: false, window: "month" });
  });

  it("reject a rule with no window, a cap that is not a count, or an unknown zone", () => {
    expect(() => new RateLimiter([{ tools: "*" }])).toThrow(/sets no window/);
    expect(() => new RateLimiter([{ tools: "*", perDay: 1.5 }])).toThrow(/whole number/);
    expect(() => new RateLimiter([{ tools: "*", perDay: 1, timeZone: "Mars/Olympus_Mons" }])).toThrow(
      /time zone this runtime does not know: "Mars\/Olympus_Mons"/,
    );
  });
});

describe("the read cache", () => {
  it("is off for a tool no rule names", () => {
    const cache = new ReadCache([{ tools: "weather__*", ttlSeconds: 60 }]);
    cache.set("ana", "brave__search", { q: "x" }, ok("result"));
    expect(cache.get("ana", "brave__search", { q: "x" })).toBeUndefined();
    expect(cache.size).toBe(0);
  });

  it("answers the same arguments, in any key order, until the entry expires", () => {
    const cache = new ReadCache([{ tools: "weather__*", ttlSeconds: 60 }]);
    const t0 = at("2026-11-27T10:00:00Z");
    cache.set("ana", "weather__forecast", { lat: 1, lon: 2 }, ok("sunny"), t0);
    expect(cache.get("bob", "weather__forecast", { lon: 2, lat: 1 }, at("2026-11-27T10:00:59Z"))).toEqual(ok("sunny"));
    expect(cache.get("ana", "weather__forecast", { lat: 1, lon: 3 }, t0)).toBeUndefined();
    expect(cache.get("ana", "weather__forecast", { lat: 1, lon: 2 }, at("2026-11-27T10:01:00Z"))).toBeUndefined();
  });

  it("keeps each user's answers apart when the rule says so", () => {
    const cache = new ReadCache([{ tools: "notes__*", ttlSeconds: 60, scope: "user" }]);
    cache.set("ana", "notes__list", {}, ok("ana's notes"));
    expect(cache.get("bob", "notes__list", {})).toBeUndefined();
    expect(cache.get("ana", "notes__list", {})).toEqual(ok("ana's notes"));
  });

  it("never keeps an error, and hands out copies", () => {
    const cache = new ReadCache([{ tools: "*", ttlSeconds: 60 }]);
    cache.set("ana", "t", {}, { ...ok("down"), isError: true });
    expect(cache.get("ana", "t", {})).toBeUndefined();
    cache.set("ana", "t", {}, ok("up"));
    const copy = cache.get("ana", "t", {});
    (copy?.content[0] as { text: string }).text = "changed";
    expect(cache.get("ana", "t", {})).toEqual(ok("up"));
  });

  it("drops the least recently used entry when full", () => {
    const cache = new ReadCache([{ tools: "*", ttlSeconds: 60 }], 2);
    cache.set("ana", "t", { n: 1 }, ok("1"));
    cache.set("ana", "t", { n: 2 }, ok("2"));
    cache.get("ana", "t", { n: 1 });
    cache.set("ana", "t", { n: 3 }, ok("3"));
    expect(cache.get("ana", "t", { n: 2 })).toBeUndefined();
    expect(cache.get("ana", "t", { n: 1 })).toEqual(ok("1"));
    expect(cache.get("ana", "t", { n: 3 })).toEqual(ok("3"));
  });
});

describe("the call log", () => {
  const entry = {
    at: "2026-11-27T10:00:00.000Z",
    user: "ana",
    tool: "brave__search",
    kind: "read" as const,
    outcome: "ok" as const,
    ms: 120,
    args: "abc",
    input: { query: "where to eat in Asunción" },
  };

  it("keeps a digest of the arguments, not the arguments, unless told to", async () => {
    const dir = await mkdtemp(join(tmpdir(), "writegate-log-"));
    const digest = new CallLog(join(dir, "digest.jsonl"));
    const full = new CallLog(join(dir, "full.jsonl"), { args: "full" });
    const none = new CallLog(join(dir, "none.jsonl"), { args: "none" });
    await Promise.all([digest.record(entry), full.record(entry), none.record(entry)]);
    const [d, f, n] = await Promise.all(
      ["digest", "full", "none"].map(async (name) => JSON.parse(await readFile(join(dir, `${name}.jsonl`), "utf8"))),
    );
    expect(d).toMatchObject({ args: "abc" });
    expect(d).not.toHaveProperty("input");
    expect(f).toMatchObject({ input: { query: "where to eat in Asunción" } });
    expect(n).not.toHaveProperty("args");
    expect(n).not.toHaveProperty("input");
  });

  it("writes lines in order and reads past a damaged one", async () => {
    const dir = await mkdtemp(join(tmpdir(), "writegate-log-"));
    const path = join(dir, "calls.jsonl");
    const log = new CallLog(path);
    await Promise.all(Array.from({ length: 50 }, (_, i) => log.record({ ...entry, ms: i })));
    const text = await readFile(path, "utf8");
    await writeFile(path, `${text}{"at":"2026-11-27T10:0`);
    const records = await readCallLog(path);
    expect(records.map((record) => record.ms)).toEqual(Array.from({ length: 50 }, (_, i) => i));
    expect(await readCallLog(join(dir, "missing.jsonl"))).toEqual([]);
  });

  it("summarizes calls, cache hits and refusals per user and tool, with a cost", () => {
    const rows = summarizeUsage(
      [
        { ...entry, ms: 100 },
        { ...entry, ms: 300 },
        { ...entry, outcome: "error", ms: 900 },
        { ...entry, outcome: "cached" },
        { ...entry, outcome: "limited" },
        { ...entry, user: "bob", outcome: "denied" },
        { ...entry, at: "2026-10-01T00:00:00.000Z" },
      ],
      { since: at("2026-11-01T00:00:00Z"), prices: { "brave__*": 0.005 } },
    );
    expect(rows).toEqual([
      {
        user: "ana",
        tool: "brave__search",
        calls: 3,
        errors: 1,
        cached: 1,
        limited: 1,
        denied: 0,
        p50Ms: 300,
        p95Ms: 900,
        costUsd: 0.015,
      },
      { user: "bob", tool: "brave__search", calls: 0, errors: 0, cached: 0, limited: 0, denied: 1, costUsd: 0 },
    ]);
    expect(reachedUpstream({ ...entry, outcome: "cached" })).toBe(false);
  });
});

describe("the gateway configuration", () => {
  const keyHash = hashKey(generateKey());

  it("takes upstreams over HTTP, users, limits and a cache", () => {
    const config = parseConfig({
      upstreams: {
        maps: { url: "https://mapstools.googleapis.com/mcp", headers: { "X-Goog-Api-Key": "${MAPS_KEY}" } },
        weather: { command: "node", args: ["weather.mjs"] },
      },
      http: {},
      users: { ana: { keyHash } },
      limits: [{ tools: "maps__*", scope: "all", perMonth: 5000 }],
      cache: [{ tools: "weather__*", ttlSeconds: 600 }],
      callLog: {},
    });
    expect(config).toMatchObject({
      http: { host: "127.0.0.1", port: 4330, path: "/mcp", allowedOrigins: [] },
      users: { ana: { keyHash, tools: ["*"] } },
      limits: [{ tools: "maps__*", scope: "all", perMonth: 5000 }],
      cache: [{ tools: "weather__*", ttlSeconds: 600, scope: "shared" }],
      callLog: { file: "writegate-calls.jsonl", args: "digest" },
    });
  });

  it("names what is wrong", () => {
    expect(() => parseConfig({ upstreams: { a: {} } })).toThrow(/either command or url/);
    expect(() => parseConfig({ upstreams: { a: { command: "x", url: "https://x.test" } } })).toThrow(
      /either command or url/,
    );
    expect(() => parseConfig({ upstreams: { a: { command: "x" } }, http: {} })).toThrow(/at least one user/);
    expect(() => parseConfig({ upstreams: { a: { command: "x" } }, users: { ana: { keyHash: "plain-key" } } })).toThrow(
      /writegate-mcp key/,
    );
    expect(() => parseConfig({ upstreams: { a: { command: "x" } }, limits: [{ tools: "*" }] })).toThrow(/perMinute/);
    expect(() =>
      parseConfig({ upstreams: { a: { command: "x" } }, limits: [{ tools: "*", perDay: 1, timeZone: "Pacific" }] }),
    ).toThrow(/limits\.0\.timeZone: an IANA time zone/);
  });

  it("takes who approves a user's writes, and the gateway's public address", () => {
    const config = parseConfig({
      upstreams: { a: { command: "x" } },
      http: { publicUrl: "https://writegate.example.com" },
      users: { ana: { keyHash }, agent: { keyHash: hashKey(generateKey()), approvers: ["ana"] } },
    });
    expect(config.http?.publicUrl).toBe("https://writegate.example.com");
    expect(config.users.agent?.approvers).toEqual(["ana"]);
    expect(config.users.ana?.approvers).toBeUndefined();
    expect(() =>
      parseConfig({ upstreams: { a: { command: "x" } }, users: { agent: { keyHash, approvers: ["nobody"] } } }),
    ).toThrow(/users\.agent\.approvers: "nobody" is not a user/);
  });

  it("takes a zone per limit rule", () => {
    const config = parseConfig({
      upstreams: { a: { command: "x" } },
      limits: [{ tools: "a__*", perDay: 100, timeZone: "America/Los_Angeles" }],
    });
    expect(config.limits).toEqual([{ tools: "a__*", scope: "user", perDay: 100, timeZone: "America/Los_Angeles" }]);
  });
});
