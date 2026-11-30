# 0007. Approval in the client first, a page as the fallback

> **TL;DR:** When the MCP client can show a form, the proxy asks there, with the arguments and
> the digest. When it cannot, the call answers "waiting for approval", and a local page lists
> what waits.

Accepted · November 2026

## Context

The person is in the client: Claude Desktop, Cursor, VS Code. MCP's form elicitation lets a
server ask them a question mid-call, but not every client supports it, and on the 2026-07-28
protocol a request can come back with a question instead of an answer.

## Decision

- `approval: "elicit"` (default): if the request or the client's declared capabilities include
  form elicitation, the proxy answers with an input request: approve, yes or no, showing the
  summary, the arguments and the first 12 characters of the digest.
- The question travels with a request state signed with a key the proxy generates at start,
  bound to the user. The answer is accepted only for the same proposal, tool, arguments and
  user.
- A failed write asks again, as a retry with the same idempotency key.
- Otherwise, or with `approval: "external"`, the model is told the write is waiting. On stdio,
  `writegate-mcp` serves a page on `127.0.0.1:4319` (or a free port) listing pending proposals
  with approve and reject buttons; its URL carries a random token, printed on stderr.
- Once approved, the model calling the same tool with the same arguments gets the result
  ([0005](0005-the-same-call-twice-in-a-run-is-one-proposal.md)).

## Alternatives considered

- **Only the page.** Works with every client, but sends the person to another window for every
  write.
- **Approval through a chat message.** The model would relay the question and could relay a
  "yes" nobody typed.

## Consequences

- The tests run the approval on stdio with the 2025 protocol and over HTTP with the
  2026-07-28 one.
- Over HTTP, the gateway serves its own page since 0.5, behind the same keys
  ([0013](0013-an-approval-page-behind-the-gateways-keys.md)).
- A restart changes the signing key, so a question asked before it cannot be answered after.
