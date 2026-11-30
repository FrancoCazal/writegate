import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Guard } from "../guard.js";
import type { Proposal, ProposalView } from "../types.js";
import { escapeHtml, layout, PAGE_HEADERS, proposalList } from "./approval-html.js";

export interface ApprovalPageOptions {
  guard: Guard;
  /** The user who answers. The proxy's own actor on stdio. */
  actor: string;
  port?: number;
  /** Only 127.0.0.1 by default: the page approves writes. */
  host?: string;
}

export interface ApprovalPage {
  /** Opens the page; the URL carries the access token. */
  url: string;
  /** Hand it each new proposal. */
  track(proposal: ProposalView): void;
  close(): Promise<void>;
}

function page(proposals: Proposal[], token: string): string {
  const list = proposalList(proposals, {
    base: "",
    fields: { token },
    empty: "Nothing yet. Writes the agent proposes appear here.",
  });
  return layout("writegate approvals", `<h1>Writes waiting for approval</h1>\n${list}`, { refresh: true });
}

async function body(request: IncomingMessage): Promise<URLSearchParams> {
  let text = "";
  for await (const chunk of request) {
    text += chunk;
    if (text.length > 10_000) break;
  }
  return new URLSearchParams(text);
}

/**
 * A local page to approve proposals, for clients that cannot show a form.
 * Every request needs the token in the URL it prints, so another site open
 * in the same browser cannot approve a write.
 */
export async function startApprovalPage(options: ApprovalPageOptions): Promise<ApprovalPage> {
  const { guard, actor, port = 4319, host = "127.0.0.1" } = options;
  const token = randomBytes(24).toString("hex");
  const tracked: string[] = [];

  const authorized = (candidate: string | null) =>
    candidate !== null &&
    candidate.length === token.length &&
    timingSafeEqual(Buffer.from(candidate), Buffer.from(token));

  const send = (response: ServerResponse, status: number, html: string) => {
    response.writeHead(status, PAGE_HEADERS);
    response.end(html);
  };

  const server: Server = createServer(async (request, response) => {
    try {
      const url = new URL(request.url ?? "/", `http://${host}`);
      if (request.method === "GET" && url.pathname === "/") {
        if (!authorized(url.searchParams.get("token"))) return send(response, 403, "Forbidden");
        const proposals = (await Promise.all(tracked.map((id) => guard.get(id)))).filter(
          (proposal): proposal is Proposal => proposal !== undefined,
        );
        return send(response, 200, page(proposals.reverse(), token));
      }
      const match = /^\/proposals\/([^/]+)\/(approve|reject|retry)$/.exec(url.pathname);
      if (request.method === "POST" && match) {
        const form = await body(request);
        if (!authorized(form.get("token"))) return send(response, 403, "Forbidden");
        const proposalId = decodeURIComponent(match[1] ?? "");
        const digest = form.get("digest") ?? undefined;
        if (match[2] === "approve") {
          await guard.approve({ proposalId, actor, ...(digest ? { digest } : {}) });
        } else if (match[2] === "retry") {
          await guard.retry({ proposalId, actor });
        } else {
          await guard.reject({ proposalId, actor });
        }
        response.writeHead(303, { location: `/?token=${token}` });
        return response.end();
      }
      send(response, 404, "Not found");
    } catch (error) {
      send(response, 500, escapeHtml(error instanceof Error ? error.message : String(error)));
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, resolve);
  });
  const address = server.address();
  const boundPort = typeof address === "object" && address ? address.port : port;

  return {
    url: `http://${host}:${boundPort}/?token=${token}`,
    track: (proposal) => {
      tracked.push(proposal.id);
      if (tracked.length > 200) tracked.shift();
    },
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}
