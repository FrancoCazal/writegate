import { z } from "zod";
import { isTimeZone } from "./limits.js";

const policy = z.enum(["read", "write", "hide"]);
const NAME = /^[A-Za-z0-9_-]+$/;

/** A server to start (`command`) or to reach over Streamable HTTP (`url`). */
const upstream = z
  .object({
    command: z.string().min(1).optional(),
    args: z.array(z.string()).default([]),
    /** Values may name variables of the proxy's environment: "${BRAVE_API_KEY}". */
    env: z.record(z.string(), z.string()).default({}),
    cwd: z.string().optional(),
    url: z.string().url().optional(),
    /** Sent with every request to a `url` upstream, such as an API key header. */
    headers: z.record(z.string(), z.string()).default({}),
    trustReadOnlyHints: z.boolean().default(false),
    tools: z.record(z.string(), policy).default({}),
  })
  .superRefine((value, ctx) => {
    if ((value.command === undefined) === (value.url === undefined)) {
      ctx.addIssue({ code: "custom", message: "set either command or url" });
    }
  });

const limit = z
  .object({
    tools: z.string().min(1),
    scope: z.enum(["user", "all"]).default("user"),
    perMinute: z.number().int().min(0).optional(),
    perHour: z.number().int().min(0).optional(),
    perDay: z.number().int().min(0).optional(),
    perMonth: z.number().int().min(0).optional(),
    /** The zone days and months are counted in: `America/Los_Angeles`. Default: UTC. */
    timeZone: z.string().min(1).optional(),
  })
  .superRefine((value, ctx) => {
    if ([value.perMinute, value.perHour, value.perDay, value.perMonth].every((cap) => cap === undefined)) {
      ctx.addIssue({ code: "custom", message: "set perMinute, perHour, perDay or perMonth" });
    }
    if (value.timeZone !== undefined && !isTimeZone(value.timeZone)) {
      ctx.addIssue({ code: "custom", path: ["timeZone"], message: "an IANA time zone, such as America/Los_Angeles" });
    }
  });

const cache = z.object({
  tools: z.string().min(1),
  ttlSeconds: z.number().positive(),
  scope: z.enum(["shared", "user"]).default("shared"),
});

const user = z.object({
  /** `sha256:` and 64 hex digits, from `writegate-mcp key <name>`. */
  keyHash: z.string().regex(/^sha256:[0-9a-f]{64}$/, "a keyHash from `writegate-mcp key <name>`"),
  /** Tool patterns the user may list and call. Default: all. */
  tools: z.array(z.string().min(1)).default(["*"]),
  /** Who may approve this user's writes, by name. Default: the user. A list
   *  without the user, as for an agent, leaves its writes to those people,
   *  on the approval page. */
  approvers: z.array(z.string().min(1)).min(1).optional(),
});

export const configSchema = z
  .object({
    /** The user the proxy acts for on stdio. Default: the operating system user. */
    actor: z.string().min(1).optional(),
    approval: z.enum(["elicit", "external"]).default("elicit"),
    /** The approval page, for clients that cannot show a form: on stdio a
     *  local page on `port`, over HTTP `/approvals` on the gateway itself. */
    approvalPage: z
      .union([z.literal(false), z.object({ port: z.number().int().min(0).max(65535).default(4319) })])
      .default({ port: 4319 }),
    approvalTtlMinutes: z.number().positive().default(15),
    maxWritesPerSession: z.number().int().positive().default(20),
    upstreams: z.record(z.string(), upstream).superRefine((value, ctx) => {
      const names = Object.keys(value);
      if (names.length === 0) ctx.addIssue({ code: "custom", message: "at least one upstream" });
      for (const name of names) {
        if (!NAME.test(name)) {
          ctx.addIssue({
            code: "custom",
            path: [name],
            message: "an upstream name may only have letters, digits, _ and -",
          });
        }
      }
    }),
    /** Serve over Streamable HTTP, as a gateway, instead of stdio. */
    http: z
      .object({
        host: z.string().default("127.0.0.1"),
        port: z.number().int().min(0).max(65535).default(4330),
        path: z.string().startsWith("/").default("/mcp"),
        allowedHosts: z.array(z.string()).optional(),
        allowedOrigins: z.array(z.string()).default([]),
        /** The address people reach the gateway at, behind TLS:
         *  `https://writegate.example.com`. The approval page is named from it. */
        publicUrl: z.string().url().optional(),
      })
      .optional(),
    /** Who may use the gateway, by name. Each has an API key. */
    users: z.record(z.string(), user).default({}),
    limits: z.array(limit).default([]),
    /** Off for every tool a rule does not name. Check the provider's terms first. */
    cache: z.array(cache).default([]),
    /** A JSON Lines file with one line per call. Off by default. */
    callLog: z
      .union([
        z.literal(false),
        z.object({
          file: z.string().min(1).default("writegate-calls.jsonl"),
          args: z.enum(["digest", "full", "none"]).default("digest"),
        }),
      ])
      .default(false),
    /** USD per upstream call, by tool pattern, for `writegate-mcp usage`. */
    prices: z.record(z.string(), z.number().min(0)).default({}),
  })
  .superRefine((value, ctx) => {
    if (value.http && Object.keys(value.users).length === 0) {
      ctx.addIssue({
        code: "custom",
        path: ["users"],
        message: "serving over http needs at least one user; make a key with `writegate-mcp key <name>`",
      });
    }
    for (const [name, user] of Object.entries(value.users)) {
      if (!NAME.test(name)) {
        ctx.addIssue({ code: "custom", path: ["users", name], message: "a user name may only have letters, digits, _ and -" });
      }
      for (const approver of user.approvers ?? []) {
        if (!Object.hasOwn(value.users, approver)) {
          ctx.addIssue({ code: "custom", path: ["users", name, "approvers"], message: `"${approver}" is not a user` });
        }
      }
    }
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
