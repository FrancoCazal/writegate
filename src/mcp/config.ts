import { z } from "zod";

const policy = z.enum(["read", "write", "hide"]);

const upstream = z.object({
  command: z.string().min(1),
  args: z.array(z.string()).default([]),
  /** Values may name variables of the proxy's environment: "${BRAVE_API_KEY}". */
  env: z.record(z.string(), z.string()).default({}),
  cwd: z.string().optional(),
  trustReadOnlyHints: z.boolean().default(false),
  tools: z.record(z.string(), policy).default({}),
});

export const configSchema = z.object({
  /** The user the proxy acts for. Default: the operating system user. */
  actor: z.string().min(1).optional(),
  approval: z.enum(["elicit", "external"]).default("elicit"),
  /** The local approval page, for clients that cannot show a form. */
  approvalPage: z
    .union([z.literal(false), z.object({ port: z.number().int().min(0).max(65535).default(4319) })])
    .default({ port: 4319 }),
  approvalTtlMinutes: z.number().positive().default(15),
  maxWritesPerSession: z.number().int().positive().default(20),
  upstreams: z.record(z.string(), upstream).superRefine((value, ctx) => {
    const names = Object.keys(value);
    if (names.length === 0) ctx.addIssue({ code: "custom", message: "at least one upstream" });
    for (const name of names) {
      if (!/^[A-Za-z0-9_-]+$/.test(name)) {
        ctx.addIssue({
          code: "custom",
          path: [name],
          message: "an upstream name may only have letters, digits, _ and -",
        });
      }
    }
  }),
});

export type Config = z.output<typeof configSchema>;

/** Replaces "${NAME}" with the variable's value; a missing variable is an error. */
export function interpolate(value: string, env: NodeJS.ProcessEnv): string {
  return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_match, name: string) => {
    const found = env[name];
    if (found === undefined) throw new Error(`The environment variable ${name} is not set.`);
    return found;
  });
}

export function parseConfig(raw: unknown): Config {
  const result = configSchema.safeParse(raw);
  if (!result.success) {
    const issues = result.error.issues.map((issue) => `  ${issue.path.join(".")}: ${issue.message}`);
    throw new Error(`Invalid configuration:\n${issues.join("\n")}`);
  }
  return result.data;
}
