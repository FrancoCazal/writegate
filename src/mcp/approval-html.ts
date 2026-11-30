import type { Proposal } from "../types.js";

/**
 * What the two approval pages share: the local page on stdio and the
 * gateway's page over HTTP. Everything a model or a user wrote is escaped.
 */

export const escapeHtml = (value: string) =>
  value.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

/** Every page that approves writes: never cached, never framed, no scripts,
 *  and forms that post only to the page itself. */
export const PAGE_HEADERS: Record<string, string> = {
  "content-type": "text/html; charset=utf-8",
  "cache-control": "no-store",
  "x-frame-options": "DENY",
  "content-security-policy":
    "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'",
  "referrer-policy": "no-referrer",
};

const STYLE = `:root{color-scheme:light dark;--bg:#fafaf9;--fg:#1c1917;--muted:#78716c;--card:#fff;--line:#e7e5e4;--ok:#15803d;--no:#b91c1c;--neutral:#44403c}
@media (prefers-color-scheme:dark){:root{--bg:#1c1917;--fg:#f5f5f4;--muted:#a8a29e;--card:#292524;--line:#44403c;--neutral:#57534e}}
body{background:var(--bg);color:var(--fg);font:15px/1.5 system-ui,sans-serif;margin:0 auto;max-width:720px;padding:24px 16px}
h1{font-size:20px;margin:0 0 16px}article{background:var(--card);border:1px solid var(--line);border-radius:8px;padding:16px;margin:0 0 12px}
article:not(.pending):not(.failed){opacity:.6}header{display:flex;justify-content:space-between;gap:12px}header span{color:var(--muted)}
pre{overflow:auto;font-size:13px;background:var(--bg);padding:8px;border-radius:6px}.meta{color:var(--muted);font-size:13px;margin:0}
.actions{display:flex;gap:8px;margin-top:12px}form{margin:0}button{border:0;border-radius:6px;padding:8px 16px;color:#fff;font:inherit;cursor:pointer}
.approve,.retry{background:var(--ok)}.reject{background:var(--no)}.plain{background:var(--neutral)}
.bar{display:flex;justify-content:space-between;align-items:center;gap:12px;margin:0 0 16px}.bar p{margin:0;color:var(--muted)}
label{display:block;margin:0 0 8px}input[type=password]{box-sizing:border-box;width:100%;padding:8px;font:inherit;border:1px solid var(--line);border-radius:6px;background:var(--card);color:var(--fg);margin:0 0 12px}
.notice{color:var(--no)}.lead{margin:0 0 16px}`;

/** A whole page. `refresh` reloads it every five seconds, to show new writes. */
export function layout(title: string, body: string, options: { refresh?: boolean } = {}): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
${options.refresh ? `<meta http-equiv="refresh" content="5">` : ""}<title>${escapeHtml(title)}</title>
<style>
${STYLE}
</style></head><body>
${body}
</body></html>`;
}

/** A form of hidden fields and one button. */
export function button(action: string, fields: Record<string, string>, label: string, kind: string): string {
  const hidden = Object.entries(fields)
    .map(([name, value]) => `<input type="hidden" name="${escapeHtml(name)}" value="${escapeHtml(value)}">`)
    .join("");
  return `<form method="post" action="${escapeHtml(action)}">${hidden}<button class="${escapeHtml(kind)}">${escapeHtml(label)}</button></form>`;
}

export interface ProposalListOptions {
  /** Forms post to `<base>/proposals/<id>/<approve|reject|retry>`. */
  base: string;
  /** Hidden fields every form carries: the page's token, or the session's. */
  fields: Record<string, string>;
  /** Name who proposed each write and who answered it, on a page several people use. */
  showPeople?: boolean;
  /** What an empty list says. */
  empty: string;
}

/** The proposals, newest first as given: approve and reject while one waits,
 *  retry once it failed. */
export function proposalList(proposals: Proposal[], options: ProposalListOptions): string {
  if (proposals.length === 0) return `<p class="meta">${escapeHtml(options.empty)}</p>`;
  return proposals
    .map((proposal) => {
      const action = (verb: string) => `${options.base}/proposals/${encodeURIComponent(proposal.id)}/${verb}`;
      const meta = [proposal.tool, `digest ${proposal.digest.slice(0, 12)}`];
      if (options.showPeople) meta.push(`proposed by ${proposal.actor}`);
      if (proposal.status === "pending") meta.push(`expires ${proposal.expiresAt.toISOString()}`);
      if (options.showPeople && proposal.decidedBy !== undefined) meta.push(`answered by ${proposal.decidedBy}`);
      if (proposal.error !== undefined) meta.push(proposal.error);
      if (proposal.issues?.length) meta.push(proposal.issues.map((issue) => issue.message).join(" "));
      const actions =
        proposal.status === "pending"
          ? button(action("approve"), { ...options.fields, digest: proposal.digest }, "Approve", "approve") +
            button(action("reject"), options.fields, "Reject", "reject")
          : proposal.status === "failed"
            ? button(action("retry"), options.fields, "Retry", "retry")
            : "";
      return `<article class="${escapeHtml(proposal.status)}">
  <header><strong>${escapeHtml(proposal.summary ?? proposal.tool)}</strong><span>${escapeHtml(proposal.status)}</span></header>
  <pre>${escapeHtml(JSON.stringify(proposal.input, null, 2))}</pre>
  <p class="meta">${meta.map(escapeHtml).join(" · ")}</p>
  ${actions ? `<div class="actions">${actions}</div>` : ""}
</article>`;
    })
    .join("\n");
}
