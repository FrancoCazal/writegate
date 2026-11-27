import type { CallToolResult } from "@modelcontextprotocol/server";
import { canonicalJson } from "../digest.js";
import { toolPattern } from "./patterns.js";

/**
 * A cache for reads, off unless a rule names the tool. Off by default on
 * purpose: many providers forbid keeping their results (Brave Search and
 * Google Maps among them), so caching is something a tool's terms allow,
 * not something the gateway assumes. Errors are never cached, and writes
 * never reach it.
 */

export interface CacheRule {
  /** Tool pattern. */
  tools: string;
  ttlSeconds: number;
  /** `shared` (default): one answer for everyone who asks the same thing.
   *  `user`: each user's own, for a tool whose answer depends on who asks. */
  scope?: "shared" | "user";
}

interface Entry {
  result: CallToolResult;
  expires: number;
}

export class ReadCache {
  private readonly rules: { rule: CacheRule; matches: (tool: string) => boolean }[];
  /** In insertion order, so the first key is the least recently used. */
  private readonly entries = new Map<string, Entry>();

  constructor(
    rules: readonly CacheRule[],
    private readonly maxEntries = 1000,
  ) {
    this.rules = rules.map((rule) => {
      if (!(rule.ttlSeconds > 0)) throw new Error(`The cache on "${rule.tools}" needs a ttlSeconds above 0.`);
      return { rule, matches: toolPattern(rule.tools) };
    });
  }

  /** The first rule naming the tool, or undefined when the tool is not cached. */
  ruleFor(tool: string): CacheRule | undefined {
    return this.rules.find((entry) => entry.matches(tool))?.rule;
  }

  get(user: string, tool: string, args: unknown, now: Date = new Date()): CallToolResult | undefined {
    const key = this.key(user, tool, args);
    if (key === undefined) return undefined;
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (entry.expires <= now.getTime()) {
      this.entries.delete(key);
      return undefined;
    }
    this.entries.delete(key);
    this.entries.set(key, entry);
    return structuredClone(entry.result);
  }

  set(user: string, tool: string, args: unknown, result: CallToolResult, now: Date = new Date()): void {
    if (result.isError) return;
    const rule = this.ruleFor(tool);
    const key = this.key(user, tool, args);
    if (!rule || key === undefined) return;
    this.entries.delete(key);
    this.entries.set(key, { result: structuredClone(result), expires: now.getTime() + rule.ttlSeconds * 1000 });
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  get size(): number {
    return this.entries.size;
  }

  private key(user: string, tool: string, args: unknown): string | undefined {
    const rule = this.ruleFor(tool);
    if (!rule) return undefined;
    const who = rule.scope === "user" ? user : "";
    return `${tool}\u0000${who}\u0000${canonicalJson(args)}`;
  }
}
