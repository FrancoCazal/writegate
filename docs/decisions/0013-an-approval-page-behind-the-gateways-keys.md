# 0013. An approval page behind the gateway's keys

> **TL;DR:** The gateway serves `/approvals`, where a person signs in with the API key their MCP
> client sends and answers the writes the guard's `canApprove` gives them. Signing in trades the
> key for a session cookie. `users.<name>.approvers` names who approves a user's writes, so an
> agent's writes wait for a person.

Accepted · November 2026

## Context

Over HTTP, a write was approved only in the client, through form elicitation on the 2026-07-28
protocol. A client without it got "waiting for approval", and nothing could run the write: the
page of [0007](0007-approval-in-the-client-first.md) exists only on stdio, behind a token printed
for one person. On a gateway that several people and agents share, some callers have no person
in front of them, such as an agent on a schedule, and their writes need someone else's yes.

## Decision

- The gateway serves the page at `/approvals`, on its own address, after the `Host` check and
  before the MCP endpoint's checks. `approvalPage: false` turns it off.
- A person signs in with their API key. The key is hashed and compared as a bearer key is, and
  is not kept. The page sets a session cookie instead: `HttpOnly`, `SameSite=Strict`, limited to
  `/approvals`, and `Secure` unless the page is reached on a localhost name. A session lasts
  8 hours and lives in the gateway's memory.
- The page lists the writes its user may answer, by the guard's `canApprove`, which the guard
  now exposes: the rule that decides what is listed is the one that checks the approval. A
  pending write has approve and reject; a failed one has retry, with the same idempotency key.
- Every form carries a token of the session. A post whose `Origin` names another host, or whose
  `Sec-Fetch-Site` is not `same-origin`, is refused. The sign-in form carries a token the page
  also set as a cookie when it served the form, so another site cannot sign a person in under
  its own key. An approval must name the digest the page showed.
- `users.<name>.approvers` lists who may approve that user's writes; by default, the user. A
  list without the user leaves its writes to those people. The proxy asks in the client only a
  caller who may answer the proposal, so an agent whose client can show a form, and could answer
  it itself, gets "waiting" instead.
- The answer the model gets for a waiting write names the page: from `http.publicUrl` when the
  gateway is behind TLS, otherwise from the address it listens on.

## Alternatives considered

- **The key in the page's URL,** as the local page's token. A key in a URL ends up in the
  browser's history, in server logs, and in what the address bar shows.
- **The bearer key on every request to the page.** A browser cannot send it with a form, so a
  person would need a tool to approve.
- **OAuth.** The right sign-in for a team with an identity provider; it is on the
  [roadmap](../roadmap.md), next to the keys of [0009](0009-keys-as-hashes-and-tools-that-do-not-exist.md).
- **Approvers on the approver's entry** (`approves: ["agent"]`). The rule belongs to the key it
  restricts: an agent's entry says who answers for it.

## Consequences

- A client without form elicitation, such as one on the 2025 protocol, can have its writes run
  over HTTP: the person approves on the page, and the model calling the tool again gets the
  result ([0005](0005-the-same-call-twice-in-a-run-is-one-proposal.md)).
- Sessions and the list of proposals live in the gateway's memory, like the limits: a restart
  signs everyone out, and the page lists the 200 most recent proposals.
- Over plain HTTP on a name other than localhost, the browser drops the `Secure` cookie and the
  page asks for the key again. A gateway served that way needs TLS anyway.
- A reverse proxy in front must pass the `Host` header through, or the page refuses its own
  forms.
- The call log names the user who proposed a write, as before; the proposal and its audit events
  name who answered it.
