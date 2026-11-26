import type { ReadTool, WriteTool } from "./types.js";

export { createGuard } from "./guard.js";
export type { CallRequest, DecisionRequest, Guard, GuardOptions } from "./guard.js";
export { canonicalJson, digestOf, sha256 } from "./digest.js";
export { MemoryStore } from "./memory-store.js";
export type * from "./types.js";

/** Declares a read tool, with the input type taken from its schema. */
export function readTool<I, O>(definition: Omit<ReadTool<I, O>, "kind">): ReadTool<I, O> {
  return { kind: "read", ...definition };
}

/** Declares a write tool, with the input type taken from its schema. */
export function writeTool<I, O>(definition: Omit<WriteTool<I, O>, "kind">): WriteTool<I, O> {
  return { kind: "write", ...definition };
}
