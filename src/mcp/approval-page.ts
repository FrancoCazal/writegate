import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Guard } from "../guard.js";
import type { Proposal, ProposalView } from "../types.js";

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

const escape = (value: string) =>
  value.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

function page(proposals: Proposal[], token: string): string {
  const rows = proposals
    .map((proposal) => {
      const waiting = proposal.status === "pending";
      const action = (verb: string, label: string) =>
        `<form method="post" action="/proposals/${encodeURIComponent(proposal.id)}/${verb}">` +
        `<input type="hidden" name="token" value="${escape(token)}">` +
        `<input type="hidden" name="digest" value="${escape(proposal.digest)}">` +
        `<button class="${verb}">${label}</button></form>`;
      return `<article class="${escape(proposal.status)}">
  <header><strong>${escape(proposal.summary ?? proposal.tool)}</strong><span>${escape(proposal.status)}</span></header>
  <pre>${escape(JSON.stringify(proposal.input, null, 2))}</pre>
  <p class="meta">${escape(proposal.tool)} · digest ${escape(proposal.digest.slice(0, 12))} · ${
    waiting ? `expires ${escape(proposal.expiresAt.toISOString())}` : escape(proposal.error ?? "")
  }</p>
  ${waiting ? `<div class="actions">${action("approve", "Approve")}${action("reject", "Reject")}</div>` : ""}
</article>`;
    })
    .join("\n");
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="refresh" content="5"><title>writegate approvals</title>
<style>
:root{color-scheme:light dark;--bg:#fafaf9;--fg:#1c1917;--muted:#78716c;--card:#fff;--line:#e7e5e4;--ok:#15803d;--no:#b91c1c}
@media (prefers-color-scheme:dark){:root{--bg:#1c1917;--fg:#f5f5f4;--muted:#a8a29e;--card:#292524;--line:#44403c}}
body{background:var(--bg);color:var(--fg);font:15px/1.5 system-ui,sans-serif;margin:0 auto;max-width:720px;padding:24px 16px}
h1{font-size:20px;margin:0 0 16px}article{background:var(--card);border:1px solid var(--line);border-radius:8px;padding:16px;margin:0 0 12px}
article:not(.pending){opacity:.6}header{display:flex;justify-content:space-between;gap:12px}header span{color:var(--muted)}
pre{overflow:auto;font-size:13px;background:var(--bg);padding:8px;border-radius:6px}.meta{color:var(--muted);font-size:13px;margin:0}
.actions{display:flex;gap:8px;margin-top:12px}form{margin:0}button{border:0;border-radius:6px;padding:8px 16px;color:#fff;font:inherit;cursor:pointer}
.approve{background:var(--ok)}.reject{background:var(--no)}
</style></head><body><h1>Writes waiting for approval</h1>
${rows || `<p class="meta">Nothing yet. Writes the agent proposes appear here.</p>`}
</body></html>`;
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
    response.writeHead(status, {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "x-frame-options": "DENY",
      "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'",
      "referrer-policy": "no-referrer",
    });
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
      const match = /^\/proposals\/([^/]+)\/(approve|reject)$/.exec(url.pathname);
      if (request.method === "POST" && match) {
        const form = await body(request);
        if (!authorized(form.get("token"))) return send(response, 403, "Forbidden");
        const proposalId = decodeURIComponent(match[1] ?? "");
        const digest = form.get("digest") ?? undefined;
        if (match[2] === "approve") {
          await guard.approve({ proposalId, actor, ...(digest ? { digest } : {}) });
        } else {
          await guard.reject({ proposalId, actor });
        }
        response.writeHead(303, { location: `/?token=${token}` });
        return response.end();
      }
      send(response, 404, "Not found");
    } catch (error) {
      send(response, 500, escape(error instanceof Error ? error.message : String(error)));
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
