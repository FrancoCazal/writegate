import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";
import {
  createMcpHandler,
  hostHeaderValidationResponse,
  localhostAllowedHostnames,
  type OAuthTokenVerifier,
  originValidationResponse,
  requireBearerAuth,
  type ServerContext,
} from "@modelcontextprotocol/server";
import type { ApprovalHandler } from "./approval-http.js";
import type { McpProxy } from "./proxy.js";

/**
 * Serves a proxy over Streamable HTTP, as a gateway several people and tools
 * share. Every request carries an API key; the key names the user, and the
 * user is the actor of every call: their tool list, their limits, their lines
 * in the call log.
 */

export interface GatewayHttpOptions {
  proxy: McpProxy;
  /** Checks the bearer token. `keyVerifier(users)` for API keys. */
  verifier: OAuthTokenVerifier;
  /** `127.0.0.1` by default. */
  host?: string;
  /** 4330 by default; 0 picks a free one. */
  port?: number;
  /** `/mcp` by default. */
  path?: string;
  /** Hostnames the `Host` header may name, against DNS rebinding. Default:
   *  the localhost names, which is right while the gateway listens on
   *  loopback. Behind a proxy or on a public name, list that name. */
  allowedHosts?: string[];
  /** Origins a browser may call from. None by default: MCP clients outside a
   *  browser send no `Origin`, and a page on another site must not reach the
   *  gateway with someone's key. */
  allowedOrigins?: string[];
  /** The approval page, from `createApprovalHandler`, served on its own path
   *  after the `Host` check. It accepts forms only from itself. */
  approvals?: ApprovalHandler;
}

export interface GatewayHttp {
  /** The MCP endpoint, for the client's configuration. */
  url: string;
  close(): Promise<void>;
}

/** The actor of a call served by the gateway: the user its key belongs to. */
export function actorFromKey(ctx: ServerContext): string {
  const user = ctx.http?.authInfo?.clientId;
  if (!user) throw new Error("A request reached the proxy without a verified key.");
  return user;
}

/** A Node request as a web `Request`, its body streamed. */
function toWebRequest(req: IncomingMessage, base: string, signal: AbortSignal): Request {
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (Array.isArray(value)) for (const item of value) headers.append(name, item);
    else if (value !== undefined) headers.set(name, value);
  }
  const method = req.method ?? "GET";
  const body = method === "GET" || method === "HEAD" ? undefined : (Readable.toWeb(req) as ReadableStream<Uint8Array>);
  return new Request(new URL(req.url ?? "/", base), {
    method,
    headers,
    signal,
    ...(body ? { body, duplex: "half" } : {}),
  } as RequestInit);
}

/** Writes a web `Response` out, streaming it: an SSE answer arrives event by event. */
async function sendWebResponse(res: ServerResponse, response: Response): Promise<void> {
  res.statusCode = response.status;
  response.headers.forEach((value, name) => {
    if (name !== "set-cookie") res.setHeader(name, value);
  });
  // Each cookie is its own header line; joined, a browser would read one.
  const cookies = response.headers.getSetCookie();
  if (cookies.length > 0) res.setHeader("set-cookie", cookies);
  if (!response.body) {
    res.end();
    return;
  }
  res.flushHeaders();
  const reader = response.body.getReader();
  res.on("close", () => void reader.cancel().catch(() => {}));
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    res.write(value);
  }
  res.end();
}

export async function serveHttp(options: GatewayHttpOptions): Promise<GatewayHttp> {
  const { proxy, verifier, approvals } = options;
  const host = options.host ?? "127.0.0.1";
  const path = options.path ?? "/mcp";
  const allowedHosts = options.allowedHosts ?? localhostAllowedHostnames();
  const allowedOrigins = options.allowedOrigins ?? [];
  if (approvals?.handles(new URL(path, "http://localhost"))) {
    throw new Error(`The approval page's path ${approvals.path} covers the MCP endpoint's, ${path}.`);
  }
  const gate = requireBearerAuth({ verifier });
  // A fresh server instance per request, over the proxy's shared tools,
  // guard, limits and cache.
  const handler = createMcpHandler(() => proxy.createServer(), {
    onerror: (error: Error) => process.stderr.write(`[writegate] ${error.message}\n`),
  });

  async function serve(request: Request): Promise<Response> {
    const url = new URL(request.url);
    // Checked before anything else: a rebinding attack must not even learn
    // whether a key is valid.
    const badHost = hostHeaderValidationResponse(request, allowedHosts);
    if (badHost) return badHost;
    if (url.pathname === "/healthz" && request.method === "GET") return new Response("ok\n");
    // The page signs people in with their key itself, and checks that its
    // forms come from its own origin rather than from `allowedOrigins`.
    if (approvals?.handles(url)) return approvals.handle(request);
    if (url.pathname !== path) return new Response("Not found\n", { status: 404 });
    const badOrigin = originValidationResponse(request, allowedOrigins);
    if (badOrigin) return badOrigin;
    const auth = await gate(request);
    if (auth instanceof Response) return auth;
    return handler.fetch(request, { authInfo: auth });
  }

  const server = createServer((req, res) => {
    const abort = new AbortController();
    res.on("close", () => abort.abort());
    const base = `http://${req.headers.host ?? `${host}`}`;
    serve(toWebRequest(req, base, abort.signal))
      .then((response) => sendWebResponse(res, response))
      .catch((error: unknown) => {
        process.stderr.write(`[writegate] ${error instanceof Error ? error.message : String(error)}\n`);
        if (!res.headersSent) res.writeHead(500, { "content-type": "text/plain" });
        res.end();
      });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? 4330, host, () => {
      server.off("error", reject);
      resolve();
    });
  });
  const { port } = server.address() as AddressInfo;
  const shown = host.includes(":") ? `[${host}]` : host;

  return {
    url: `http://${shown}:${port}${path}`,
    close: async () => {
      await handler.close();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
