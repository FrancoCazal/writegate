# 0008. In the AI SDK, the approval is bound to the tool call

> **TL;DR:** `aiSdkTools` keeps the AI SDK's own approval flow, so `tool-approval-request` parts
> reach the UI as usual, but asking creates a proposal bound to the tool call's ID, and the call
> that runs must carry that proposal's digest.

Accepted · November 2026

## Context

In the AI SDK's approval flow, the server answers with an approval request; the next request's
message history, sent by the browser, carries the approval and the tool call, and the SDK runs
that call. By default, a call whose arguments changed in between runs with the new arguments,
and an approval that arrives twice runs twice. `experimental_toolApprovalSecret` signs the
requests and catches the first; nothing catches the second.

## Decision

- For a write, the adapter's `toolApproval` function calls `guard.call` with the SDK's
  `toolCallId` as `callId`, and returns `user-approval` with the summary and the digest's first
  12 characters.
- When the SDK asks again before running, `findCall` finds the proposal and the first answer
  stands.
- `execute` looks up the proposal by `toolCallId` and runs it with `guard.approve` only if the
  tool and the digest of the arguments match.
- A history that claims an approval request the guard never made is refused.
- `approval: "external"` skips the SDK's flow: the write answers that it is waiting, and the app
  approves with `guard.approve`.

## Alternatives considered

- **A separate approval endpoint.** The UI would lose the SDK's approval parts and need its own.
- **Rely on the signature alone.** It does not stop double execution, and the tool's checks
  would not run before the prompt.

## Consequences

- Each behavior, the SDK's own included, is a test in `test/ai-sdk.test.ts`.
- The binding lives in the store, so a new `aiSdkTools` per request works; more than one
  process needs a shared store.
- The SDK does not tell tools when the person declines: the proposal stays pending until it
  expires. Checked again with `ai` 7.0.183: the SDK answers a declined call with
  `execution-denied` and calls neither `execute` nor the tool's approval function; a test pins
  it ([roadmap](../roadmap.md)).
- The SDK parses the input before writegate does, so schema transforms apply twice.
