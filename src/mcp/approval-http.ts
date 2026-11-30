import { randomBytes, timingSafeEqual } from "node:crypto";
import type { OAuthTokenVerifier } from "@modelcontextprotocol/server";
import type { Guard } from "../guard.js";
import type { GuardResult, Proposal, ProposalView } from "../types.js";
import { button, escapeHtml, layout, PAGE_HEADERS, proposalList } from "./approval-html.js";

/**
 * The gateway's approval page, for several people behind the same API keys
 * their MCP clients send. Each person signs in with their key and sees the
 * writes they may answer, by the guard's `canApprove`: their own, and those
 * of users whose writes the configuration gives them. It serves clients that
 * cannot show a form, and writes someone else approves, such as an agent's.
 *
 * A browser does not send a bearer key, so signing in trades the key for a
 * session cookie: HttpOnly, SameSite=Strict, limited to the page's path, and
 * Secure unless the page is reached on a localhost name. The key itself is
 * checked and not kept. Every form carries the session's own token, and a
 * post from another origin is refused.
 */

export interface ApprovalHandlerOptions {
  guard: Guard;
  /** Checks the key a person signs in with: the gateway's own `keyVerifier`. */
  verifier: OAuthTokenVerifier;
  /** Where the page lives on the gateway. Default: `/approvals`. */
  path?: string;
  /** How long a sign-in lasts. Default: 8 hours. */
  sessionTtlMs?: number;
  clock?: () => Date;
}

export interface ApprovalHandler {
  /** The page's path, such as `/approvals`. */
  readonly path: string;
  /** Hand it each new proposal, from the proxy's `onProposal`. */
  track(proposal: ProposalView): void;
  /** Whether a request is for the page. */
  handles(url: URL): boolean;
  /** Answers a request for the page. `serveHttp` calls it after its `Host` check. */
  handle(request: Request): Promise<Response>;
}

interface Session {
  id: string;
  user: string;
  /** Every form of the session carries it. */
  csrf: string;
  expiresAt: number;
}

const SESSION_COOKIE = "writegate_session";
const SIGN_IN_COOKIE = "writegate_sign_in";
const SIGN_IN_TTL_S = 600;
const MAX_TRACKED = 200;
const MAX_SESSIONS = 1000;
const MAX_FORM_BYTES = 10_000;
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

const newToken = () => randomBytes(32).toString("base64url");

function same(candidate: string | null | undefined, expected: string): boolean {
  if (candidate === null || candidate === undefined) return false;
  const a = Buffer.from(candidate);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

function cookiesOf(request: Request): Map<string, string> {
  const out = new Map<string, string>();
  for (const part of (request.headers.get("cookie") ?? "").split(";")) {
    const index = part.indexOf("=");
    if (index === -1) continue;
    const name = part.slice(0, index).trim();
    // The browser sends the cookie of the most specific path first.
    if (!out.has(name)) out.set(name, part.slice(index + 1).trim());
  }
  return out;
}

/** The form's fields, or nothing when the body is larger than a form needs. */
async function readForm(request: Request): Promise<URLSearchParams | undefined> {
  if (!request.body) return new URLSearchParams();
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > MAX_FORM_BYTES) {
      await reader.cancel();
      return undefined;
    }
    chunks.push(value);
  }
  return new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
}

/** A post made from the page itself. A browser says where a request comes
 *  from; a request that says nothing still needs the session's token. */
function fromThisPage(request: Request): boolean {
  const site = request.headers.get("sec-fetch-site");
  if (site !== null && site !== "same-origin") return false;
  const origin = request.headers.get("origin");
  if (origin === null) return true;
  try {
    return new URL(origin).host === new URL(request.url).host;
  } catch {
    return false;
  }
}

function isLoopback(hostname: string): boolean {
  return LOOPBACK.has(hostname) || hostname.endsWith(".localhost");
}

export function createApprovalHandler(options: ApprovalHandlerOptions): ApprovalHandler {
  const { guard, verifier, sessionTtlMs = 8 * 3_600_000, clock = () => new Date() } = options;
  const path = (options.path ?? "/approvals").replace(/\/+$/, "");
  if (!path.startsWith("/") || path.length < 2) throw new Error(`The approval page needs a path such as "/approvals".`);
  const tracked: string[] = [];
  const sessions = new Map<string, Session>();

  const cookie = (request: Request, name: string, value: string, maxAgeSeconds: number) =>
    [
      `${name}=${value}`,
      `Path=${path}`,
      "HttpOnly",
      "SameSite=Strict",
      `Max-Age=${maxAgeSeconds}`,
      // Over plain HTTP a browser keeps a Secure cookie only on localhost names.
      ...(isLoopback(new URL(request.url).hostname) ? [] : ["Secure"]),
    ].join("; ");

  const page = (status: number, title: string, body: string, setCookies: string[] = [], refresh = false) => {
    const headers = new Headers(PAGE_HEADERS);
    for (const value of setCookies) headers.append("set-cookie", value);
    return new Response(layout(title, body, { refresh }), { status, headers });
  };

  const message = (status: number, text: string) =>
    page(status, "writegate approvals", `<h1>${escapeHtml(text)}</h1><p><a href="${escapeHtml(path)}">Back to the approvals</a></p>`);

  const redirect = (setCookies: string[] = []) => {
    const headers = new Headers({ location: path, "cache-control": "no-store" });
    for (const value of setCookies) headers.append("set-cookie", value);
    return new Response(null, { status: 303, headers });
  };

  function sessionOf(request: Request, now: number): Session | undefined {
    const id = cookiesOf(request).get(SESSION_COOKIE);
    const session = id === undefined ? undefined : sessions.get(id);
    if (!session) return undefined;
    if (session.expiresAt <= now) {
      sessions.delete(session.id);
      return undefined;
    }
    return session;
  }

  function signInPage(request: Request, status = 200, notice?: string): Response {
    const nonce = newToken();
    const body = `<h1>Sign in to approve writes</h1>
${notice ? `<p class="notice">${escapeHtml(notice)}</p>` : ""}
<p class="meta lead">Use the API key your MCP client sends to this gateway. The key is checked and not kept; the page keeps you signed in for ${Math.round(sessionTtlMs / 3_600_000)} hours.</p>
<form method="post" action="${escapeHtml(path)}/sign-in">
<input type="hidden" name="sign_in" value="${nonce}">
<label for="key">API key</label>
<input type="password" id="key" name="key" autocomplete="off" required>
<button class="plain">Sign in</button>
</form>`;
    return page(status, "Sign in · writegate approvals", body, [cookie(request, SIGN_IN_COOKIE, nonce, SIGN_IN_TTL_S)]);
  }

  async function signIn(request: Request, form: URLSearchParams, now: number): Promise<Response> {
    // The form must be the one this page served to this browser, so another
    // site cannot sign a person in under its own key.
    const nonce = cookiesOf(request).get(SIGN_IN_COOKIE);
    if (nonce === undefined || !same(form.get("sign_in"), nonce)) {
      return signInPage(request, 403, "The sign-in form expired. Try again.");
    }
    let user: string;
    try {
      user = (await verifier.verifyAccessToken((form.get("key") ?? "").trim())).clientId;
    } catch {
      return signInPage(request, 401, "That key is not valid.");
    }
    for (const [id, session] of sessions) if (session.expiresAt <= now) sessions.delete(id);
    while (sessions.size >= MAX_SESSIONS) {
      const oldest = sessions.keys().next().value;
      if (oldest === undefined) break;
      sessions.delete(oldest);
    }
    const session: Session = { id: newToken(), user, csrf: newToken(), expiresAt: now + sessionTtlMs };
    sessions.set(session.id, session);
    return redirect([
      cookie(request, SESSION_COOKIE, session.id, Math.floor(sessionTtlMs / 1000)),
      cookie(request, SIGN_IN_COOKIE, "", 0),
    ]);
  }

  async function listPage(session: Session): Promise<Response> {
    const loaded = await Promise.all([...tracked].reverse().map((id) => guard.get(id)));
    const visible: Proposal[] = [];
    for (const proposal of loaded) {
      if (proposal && (await guard.canApprove(session.user, proposal))) visible.push(proposal);
    }
    const body = `<div class="bar"><p>Signed in as <strong>${escapeHtml(session.user)}</strong></p>${button(
      `${path}/sign-out`,
      { csrf: session.csrf },
      "Sign out",
      "plain",
    )}</div>
<h1>Writes waiting for approval</h1>
${proposalList(visible, {
  base: path,
  fields: { csrf: session.csrf },
  showPeople: true,
  empty: "Nothing waits for you. Writes you may answer appear here.",
})}`;
    return page(200, "writegate approvals", body, [], true);
  }

  async function answer(session: Session, verb: string, proposalId: string, form: URLSearchParams): Promise<GuardResult> {
    const actor = session.user;
    if (verb === "approve") {
      const digest = form.get("digest");
      if (!digest) return { status: "denied", reason: "digest_required", message: "The approval must name the digest it approves." };
      return guard.approve({ proposalId, actor, digest });
    }
    return verb === "retry" ? guard.retry({ proposalId, actor }) : guard.reject({ proposalId, actor });
  }

  async function handle(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const rest = url.pathname.slice(path.length);
    const now = clock().getTime();
    const session = sessionOf(request, now);

    if (request.method === "GET") {
      if (rest !== "" && rest !== "/") return message(404, "Not found.");
      return session ? listPage(session) : signInPage(request);
    }
    if (request.method !== "POST") return message(405, "Not allowed.");
    if (!fromThisPage(request)) return message(403, "Forms are accepted only from this page.");
    const form = await readForm(request);
    if (!form) return message(413, "Too large for a form.");

    if (rest === "/sign-in") return signIn(request, form, now);
    // Signed out, or the session ended: the page asks for the key again.
    if (!session) return redirect();
    if (!same(form.get("csrf"), session.csrf)) return message(403, "This form is not from your session. Reload the page.");
    if (rest === "/sign-out") {
      sessions.delete(session.id);
      return redirect([cookie(request, SESSION_COOKIE, "", 0)]);
    }

    const match = /^\/proposals\/([^/]+)\/(approve|reject|retry)$/.exec(rest);
    let proposalId: string | undefined;
    try {
      proposalId = match?.[1] === undefined ? undefined : decodeURIComponent(match[1]);
    } catch {
      proposalId = undefined;
    }
    if (!match?.[2] || proposalId === undefined) return message(404, "Not found.");
    const result = await answer(session, match[2], proposalId, form);
    if (result.status === "denied" && result.reason === "not_found") return message(404, result.message);
    if (result.status === "denied" && (result.reason === "not_approver" || result.reason === "digest_required")) {
      return message(403, result.message);
    }
    // Any other outcome, executed, failed, stale or expired, shows on the list.
    return redirect();
  }

  return {
    path,
    track: (proposal) => {
      tracked.push(proposal.id);
      if (tracked.length > MAX_TRACKED) tracked.shift();
    },
    handles: (url) => url.pathname === path || url.pathname.startsWith(`${path}/`),
    handle,
  };
}
