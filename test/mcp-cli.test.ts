import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { createGuard, writeTool } from "../src/index.js";
import { type ApprovalPage, startApprovalPage } from "../src/mcp/approval-page.js";
import { interpolate, parseConfig } from "../src/mcp/config.js";

describe("the configuration", () => {
  it("fills in the defaults", () => {
    const config = parseConfig({ upstreams: { brave: { command: "npx" } } });
    expect(config).toMatchObject({
      approval: "elicit",
      approvalPage: { port: 4319 },
      upstreams: { brave: { command: "npx", args: [], env: {}, trustReadOnlyHints: false, tools: {} } },
    });
  });

  it("names what is wrong", () => {
    expect(() => parseConfig({ upstreams: {} })).toThrow(/at least one upstream/);
    expect(() => parseConfig({ upstreams: { "bad name": { command: "x" } } })).toThrow(
      /letters, digits/,
    );
    expect(() =>
      parseConfig({ upstreams: { a: { command: "x", tools: { t: "maybe" } } } }),
    ).toThrow(/upstreams\.a\.tools\.t/);
  });

  it("takes secrets from the environment, and fails on a missing one", () => {
    expect(interpolate("key ${BRAVE}", { BRAVE: "abc" })).toBe("key abc");
    expect(() => interpolate("${MISSING}", {})).toThrow(/MISSING is not set/);
  });
});

describe("the approval page", () => {
  let page: ApprovalPage | undefined;
  afterEach(async () => {
    await page?.close();
    page = undefined;
  });

  async function setup() {
    const ran: string[] = [];
    const failing = { next: false };
    const guard = createGuard({
      tools: {
        post: writeTool({
          input: z.object({ text: z.string() }),
          execute: (input) => {
            if (failing.next) {
              failing.next = false;
              throw new Error("storage unavailable");
            }
            return ran.push(input.text);
          },
        }),
      },
    });
    page = await startApprovalPage({ guard, actor: "ana", port: 0 });
    const url = new URL(page.url);
    const token = url.searchParams.get("token") ?? "";
    const propose = async (text: string) => {
      const result = await guard.call({ tool: "post", input: { text }, actor: "ana", runId: "r" });
      if (result.status !== "pending_approval") throw new Error("expected a proposal");
      page?.track(result.proposal);
      return result.proposal;
    };
    const post = (path: string, form: Record<string, string>) =>
      fetch(new URL(path, url), {
        method: "POST",
        body: new URLSearchParams(form),
        redirect: "manual",
      });
    return { ran, url, token, guard, propose, post, failing };
  }

  it("refuses every request without the token", async () => {
    const t = await setup();
    const proposal = await t.propose("hi");
    expect((await fetch(new URL("/", t.url))).status).toBe(403);
    expect((await t.post(`/proposals/${proposal.id}/approve`, { token: "wrong" })).status).toBe(403);
    expect(t.ran).toEqual([]);
  });

  it("lists proposals and escapes what the model wrote", async () => {
    const t = await setup();
    await t.propose("<script>alert(1)</script>");
    const html = await (await fetch(t.url)).text();
    expect(html).not.toContain("<script>alert");
    expect(html).toContain("&#60;script&#62;");
  });

  it("approves once, and rejects", async () => {
    const t = await setup();
    const first = await t.propose("one");
    const second = await t.propose("two");
    const approve = { token: t.token, digest: first.digest };
    expect((await t.post(`/proposals/${first.id}/approve`, approve)).status).toBe(303);
    await t.post(`/proposals/${first.id}/approve`, approve);
    await t.post(`/proposals/${second.id}/reject`, { token: t.token });
    expect(t.ran).toEqual(["one"]);
    expect((await t.guard.get(second.id))?.status).toBe("rejected");
  });

  it("retries a write that failed", async () => {
    const t = await setup();
    t.failing.next = true;
    const proposal = await t.propose("one");
    await t.post(`/proposals/${proposal.id}/approve`, { token: t.token, digest: proposal.digest });
    const html = await (await fetch(t.url)).text();
    expect(html).toContain("storage unavailable");
    expect(html).toContain(`/proposals/${proposal.id}/retry`);
    expect((await t.post(`/proposals/${proposal.id}/retry`, { token: t.token })).status).toBe(303);
    expect(t.ran).toEqual(["one"]);
    expect((await t.guard.get(proposal.id))?.status).toBe("executed");
  });

  it("refuses an approval of another digest", async () => {
    const t = await setup();
    const proposal = await t.propose("one");
    await t.post(`/proposals/${proposal.id}/approve`, { token: t.token, digest: "0".repeat(64) });
    expect(t.ran).toEqual([]);
  });
});
