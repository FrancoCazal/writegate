import { createHash } from "node:crypto";

/** JSON with object keys sorted at every depth, so two equal values always
 *  serialize to the same text. `undefined` properties are left out. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortKeys(value));
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value instanceof Date) return value.toISOString();
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) {
      const item = record[key];
      if (item !== undefined) sorted[key] = sortKeys(item);
    }
    return sorted;
  }
  return value;
}

export function sha256(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value)).digest("hex");
}

/** The digest of a write: what an approval is bound to. The same tool, input
 *  and actor always give the same digest. */
export function digestOf(tool: string, input: unknown, actor: string): string {
  return sha256({ tool, input, actor });
}
