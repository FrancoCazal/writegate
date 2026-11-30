import { mkdtemp } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { type CallToolResult, InMemoryTransport, McpServer } from "@modelcontextprotocol/server";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  actorFromKey,
  type ApprovalHandler,
  CallLog,
  createApprovalHandler,
  createMcpProxy,
  generateKey,
  hashKey,
  keyVerifier,
  readCallLog,
  serveHttp,
} from "../src/mcp/index.js";

// The gateway's approval page: people sign in with the key their MCP client
// sends, and approve the writes they may answer, their own or an agent's.

/** An upstream with one write, which can be made to fail once. */
async function upstream() {
  const saved: string[] = [];
  const idempotencyKeys: unknown[] = [];
  let failNext = false;
  const server = new McpServer({ name: "places", version: "1" });
  server.registerTool(
    "save_place",
    { description: "Save a place", inputSchema: z.object({ name: z.string() }) },
    async ({ name }, ctx) => {
      idempotencyKeys.push(ctx.mcpReq._meta?.["writegate/idempotencyKey"]);
      if (failNext) {
        failNext = false;
        return { content: [{ type: "text", text: "storage unavailable" }], isError: true };
      }
      saved.push(name);
      return { content: [{ type: "text", text: `saved ${name}` }] };
    },
  );
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: "writegate", version: "1" });
  await client.connect(clientSide);
  return {
    client,
    saved,
    idempotencyKeys,
    failNextWrite: () => {
      failNext = true;
    },
  };
}

const open: { close: () => Promise<unknown> }[] = [];
afterEach(async () => {
  await Promise.allSettled(open.splice(0).map((item) => item.close()));
});

async function gateway(options: { clock?: () => Date; allowedHosts?: string[] } = {}) {
  const up = await upstream();
  const keys = { ana: generateKey(), bob: generateKey(), agent: generateKey() };
  // ana approves the agent's writes; everyone else approves their own.
  const approvers: Record<string, string[]> = { agent: ["ana"] };
  const verifier = keyVerifier(Object.entries(keys).map(([name, key]) => ({ name, keyHash: hashKey(key) })));
  const logPath = join(await mkdtemp(join(tmpdir(), "writegate-approvals-")), "calls.jsonl");
  const log = new CallLog(logPath);
  let approvals: ApprovalHandler | undefined;
  let pageUrl: string | undefined;
  const proxy = await createMcpProxy({
    actor: actorFromKey,
    upstreams: [{ name: "places", client: up.client }],
    guard: { canApprove: (actor, proposal) => (approvers[proposal.actor] ?? [proposal.actor]).includes(actor) },
    runId: (_ctx, actor) => `http:${actor}`,
    log,
    approvalUrl: () => pageUrl,
    onProposal: (proposal) => approvals?.track(proposal),
  });
  approvals = createApprovalHandler({ guard: proxy.guard, verifier, ...(options.clock ? { clock: options.clock } : {}) });
  const http = await serveHttp({
    proxy,
    verifier,
    port: 0,
    approvals,
    ...(options.allowedHosts ? { allowedHosts: options.allowedHosts } : {}),
  });
  open.push(http);
  pageUrl = new URL("/approvals", http.url).href;

  /** An MCP client with a key. With `answer`, it can show a form and answers it. */
  const connect = async (key: string, answer?: () => boolean) => {
    const client = new Client(
      { name: "host", version: "1" },
      answer ? { capabilities: { elicitation: { form: {} } }, versionNegotiation: { mode: "auto" } } : {},
    );
    if (answer) {
      client.setRequestHandler("elicitation/create", () =>
        Promise.resolve({ action: "accept" as const, content: { approve: answer() } }),
      );
    }
    await client.connect(
      new StreamableHTTPClientTransport(new URL(http.url), { requestInit: { headers: { Authorization: `Bearer ${key}` } } }),
    );
    open.push(client);
    return client;
  };
  const save = (client: Client, name: string) => client.callTool({ name: "places__save_place", arguments: { name } });
  const textOf = (result: unknown) => ((result as CallToolResult).content[0] as { text: string } | undefined)?.text ?? "";
  return { ...up, keys, http, proxy, pageUrl, connect, save, textOf, log, logPath };
}

interface Form {
  action: string;
  fields: Record<string, string>;
}

const unescape = (value: string) => value.replace(/&#(\d+);/g, (_match, code: string) => String.fromCharCode(Number(code)));

/** The forms on a page, with their hidden fields, as a browser would submit them. */
function formsOf(html: string): Form[] {
  return [...html.matchAll(/<form method="post" action="([^"]+)">(.*?)<\/form>/gs)].map(([, action = "", inner = ""]) => ({
    action: unescape(action),
    fields: Object.fromEntries(
      [...inner.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)">/g)].map(([, name = "", value = ""]) => [
        unescape(name),
        unescape(value),
      ]),
    ),
  }));
}

function formFor(html: string, verb: "approve" | "reject" | "retry" | "sign-out"): Form {
  const form = formsOf(html).find((candidate) => candidate.action.endsWith(`/${verb}`));
  if (!form) throw new Error(`no ${verb} form on the page`);
  return form;
}

/** A browser: keeps the page's cookies, and sends the headers a browser sends with a form. */
class Browser {
  readonly cookies = new Map<string, string>();
  constructor(private readonly page: string) {}

  private keep(response: Response): Response {
    for (const line of response.headers.getSetCookie()) {
      const pair = line.split(";")[0] ?? "";
      const name = pair.slice(0, pair.indexOf("="));
      const value = pair.slice(pair.indexOf("=") + 1);
      if (value === "" || /Max-Age=0(;|$)/.test(line)) this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
    return response;
  }

  private cookieHeader(): string {
    return [...this.cookies].map(([name, value]) => `${name}=${value}`).join("; ");
  }

  async open(): Promise<string> {
    const response = this.keep(await fetch(this.page, { headers: { cookie: this.cookieHeader() }, redirect: "manual" }));
    return response.text();
  }

  async post(path: string, fields: Record<string, string>, headers: Record<string, string> = {}): Promise<Response> {
    const url = new URL(path, this.page);
    return this.keep(
      await fetch(url, {
        method: "POST",
        redirect: "manual",
        body: new URLSearchParams(fields),
        headers: { cookie: this.cookieHeader(), origin: url.origin, "sec-fetch-site": "same-origin", ...headers },
      }),
    );
  }

  submit(form: Form): Promise<Response> {
    return this.post(form.action, form.fields);
  }

  async signIn(key: string): Promise<Response> {
    const html = await this.open();
    const nonce = /name="sign_in" value="([^"]+)"/.exec(html)?.[1] ?? "";
    return this.post("/approvals/sign-in", { sign_in: nonce, key });
  }
}

describe("the gateway's approval page", () => {
  it("signs a person in with the key their client sends, and keeps the key out of the page", async () => {
    const gw = await gateway();
    const browser = new Browser(gw.pageUrl);
    expect(await browser.open()).toContain("Sign in to approve writes");

    const wrong = await browser.signIn(generateKey());
    expect(wrong.status).toBe(401);
    expect(await wrong.text()).toContain("That key is not valid.");
    expect(browser.cookies.has("writegate_session")).toBe(false);

    const right = await browser.signIn(gw.keys.ana);
    expect(right.status).toBe(303);
    const cookies = right.headers.getSetCookie();
    // The session cookie, and the sign-in form's cookie cleared: two header lines.
    expect(cookies).toHaveLength(2);
    const session = cookies.find((line) => line.startsWith("writegate_session="));
    expect(session).toMatch(/; Path=\/approvals; HttpOnly; SameSite=Strict; Max-Age=28800$/);
    const page = await browser.open();
    expect(page).toContain("Signed in as <strong>ana</strong>");
    expect(page).not.toContain(gw.keys.ana);
    expect([...browser.cookies.values()].join(" ")).not.toContain(gw.keys.ana);
  });

  it("lists each person's waiting writes, and runs one once however often it is approved", async () => {
    const gw = await gateway();
    const ana = await gw.connect(gw.keys.ana);
    const bob = await gw.connect(gw.keys.bob);
    const waiting = await gw.save(ana, "Lido Bar");
    expect(gw.textOf(waiting)).toContain(`Ask the user to approve it on the approval page, ${gw.pageUrl}.`);
    await gw.save(bob, "Bolsi");

    const browser = new Browser(gw.pageUrl);
    await browser.signIn(gw.keys.ana);
    const html = await browser.open();
    expect(html).toContain("Lido Bar");
    expect(html).toContain("proposed by ana");
    expect(html).not.toContain("Bolsi");

    const approve = formFor(html, "approve");
    expect((await browser.submit(approve)).status).toBe(303);
    // A second click, or the page submitted again.
    expect((await browser.submit(approve)).status).toBe(303);
    expect(gw.saved).toEqual(["Lido Bar"]);
    expect(await browser.open()).toContain("<span>executed</span>");

    // The model calling the tool again gets what ran.
    expect(gw.textOf(await gw.save(ana, "Lido Bar"))).toBe("saved Lido Bar");
    expect(gw.saved).toEqual(["Lido Bar"]);
  });

  it("accepts a form only from the page, in the session it was made for, with its digest", async () => {
    const gw = await gateway();
    const ana = await gw.connect(gw.keys.ana);
    await gw.save(ana, "Lido Bar");
    const browser = new Browser(gw.pageUrl);
    await browser.signIn(gw.keys.ana);
    const approve = formFor(await browser.open(), "approve");

    expect((await browser.post(approve.action, approve.fields, { origin: "https://attacker.example" })).status).toBe(403);
    expect((await browser.post(approve.action, approve.fields, { "sec-fetch-site": "cross-site" })).status).toBe(403);
    expect((await browser.post(approve.action, { digest: approve.fields.digest ?? "" })).status).toBe(403);
    expect((await browser.post(approve.action, { csrf: approve.fields.csrf ?? "" })).status).toBe(403);

    // ana signed in elsewhere has a session of her own, with its own token.
    const other = new Browser(gw.pageUrl);
    await other.signIn(gw.keys.ana);
    expect((await other.submit(approve)).status).toBe(403);

    // Without a session, the page asks for the key again.
    const anonymous = new Browser(gw.pageUrl);
    const signedOut = await anonymous.submit(approve);
    expect(signedOut.status).toBe(303);
    expect(signedOut.headers.get("location")).toBe("/approvals");

    // A sign-in form this page did not serve to this browser.
    const forged = await anonymous.post("/approvals/sign-in", { sign_in: "made-up", key: gw.keys.ana });
    expect(forged.status).toBe(403);
    expect(anonymous.cookies.has("writegate_session")).toBe(false);
    expect(gw.saved).toEqual([]);
  });

  it("lets a person approve an agent's write, and never asks the agent", async () => {
    const gw = await gateway();
    let asked = 0;
    // The agent's client could show a form, and would say yes to anything.
    const agent = await gw.connect(gw.keys.agent, () => {
      asked += 1;
      return true;
    });
    const waiting = await gw.save(agent, "Café Consulado");
    expect(gw.textOf(waiting)).toMatch(/^Waiting for approval\. Nothing has run yet\./);
    expect(asked).toBe(0);

    const bob = new Browser(gw.pageUrl);
    await bob.signIn(gw.keys.bob);
    const bobsPage = await bob.open();
    expect(bobsPage).not.toContain("Café Consulado");

    const ana = new Browser(gw.pageUrl);
    await ana.signIn(gw.keys.ana);
    const anasPage = await ana.open();
    expect(anasPage).toContain("proposed by agent");
    const approve = formFor(anasPage, "approve");

    // bob, with his own session's token on ana's form: the guard says no.
    const bobsToken = formFor(bobsPage, "sign-out").fields.csrf ?? "";
    const attempt = await bob.post(approve.action, { ...approve.fields, csrf: bobsToken });
    expect(attempt.status).toBe(403);
    expect(await attempt.text()).toContain("This user may not answer this proposal.");
    expect(gw.saved).toEqual([]);

    expect((await ana.submit(approve)).status).toBe(303);
    expect(gw.saved).toEqual(["Café Consulado"]);
    expect(await ana.open()).toContain("answered by ana");
    expect(gw.textOf(await gw.save(agent, "Café Consulado"))).toBe("saved Café Consulado");
    expect(asked).toBe(0);

    // The call is the agent's, in the log.
    await gw.log.flush();
    expect((await readCallLog(gw.logPath)).map((record) => [record.user, record.outcome])).toEqual([["agent", "ok"]]);
  });

  it("rejects, and retries a write that failed with the same idempotency key", async () => {
    const gw = await gateway();
    const ana = await gw.connect(gw.keys.ana);
    const browser = new Browser(gw.pageUrl);
    await browser.signIn(gw.keys.ana);

    await gw.save(ana, "Bolsi");
    expect((await browser.submit(formFor(await browser.open(), "reject"))).status).toBe(303);
    expect(await browser.open()).toContain("<span>rejected</span>");
    expect(gw.saved).toEqual([]);

    gw.failNextWrite();
    await gw.save(ana, "Lido Bar");
    await browser.submit(formFor(await browser.open(), "approve"));
    const failed = await browser.open();
    expect(failed).toContain("storage unavailable");
    expect(gw.textOf(await gw.save(ana, "Lido Bar"))).toContain(
      `A person can retry it on the approval page, ${gw.pageUrl}.`,
    );

    expect((await browser.submit(formFor(failed, "retry"))).status).toBe(303);
    expect(gw.saved).toEqual(["Lido Bar"]);
    expect(gw.idempotencyKeys).toHaveLength(2);
    expect(gw.idempotencyKeys[0]).toBe(gw.idempotencyKeys[1]);
    expect(gw.idempotencyKeys[0]).toMatch(/^writegate:/);
  });

  it("ends a session on sign-out, and after its time", async () => {
    let now = new Date("2026-11-30T12:00:00Z");
    const gw = await gateway({ clock: () => now });
    const browser = new Browser(gw.pageUrl);
    await browser.signIn(gw.keys.ana);
    expect(await browser.open()).toContain("Signed in as");

    now = new Date("2026-11-30T20:00:01Z");
    expect(await browser.open()).toContain("Sign in to approve writes");

    await browser.signIn(gw.keys.ana);
    const session = browser.cookies.get("writegate_session") ?? "";
    expect((await browser.submit(formFor(await browser.open(), "sign-out"))).status).toBe(303);
    expect(browser.cookies.has("writegate_session")).toBe(false);
    // The old cookie, kept by someone, opens nothing.
    browser.cookies.set("writegate_session", session);
    expect(await browser.open()).toContain("Sign in to approve writes");
  });

  it("marks its cookies Secure on a name other than localhost, as behind TLS", async () => {
    const gw = await gateway({ allowedHosts: ["writegate.example"] });
    const url = new URL(gw.pageUrl);
    const cookies = await new Promise<string[]>((resolve, reject) => {
      const req = httpRequest(
        { host: url.hostname, port: url.port, path: url.pathname, headers: { host: "writegate.example" } },
        (res) => {
          res.resume();
          res.on("end", () => resolve(res.headers["set-cookie"] ?? []));
        },
      );
      req.on("error", reject);
      req.end();
    });
    expect(cookies[0]).toMatch(/^writegate_sign_in=.*; Secure$/);
  });

  it("refuses a page path that would cover the MCP endpoint", async () => {
    const gw = await gateway();
    const approvals = createApprovalHandler({ guard: gw.proxy.guard, verifier: keyVerifier([]), path: "/mcp" });
    await expect(serveHttp({ proxy: gw.proxy, verifier: keyVerifier([]), port: 0, approvals })).rejects.toThrow(
      /covers the MCP endpoint/,
    );
  });
});
