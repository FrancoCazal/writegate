# Decisions

One note per design decision: the context, what was decided, the alternatives and what it
costs. Each starts with a one-line summary.

| Note | Decision |
|---|---|
| [0001](0001-an-approval-names-a-proposal-not-arguments.md) | An approval names a proposal, not arguments |
| [0002](0002-check-before-asking-and-again-before-running.md) | Check before asking, and again before running |
| [0003](0003-one-winner-by-compare-and-set.md) | One winner, by compare-and-set on the status |
| [0004](0004-one-idempotency-key-per-proposal.md) | One idempotency key per proposal |
| [0005](0005-the-same-call-twice-in-a-run-is-one-proposal.md) | The same call twice in a run is one proposal |
| [0006](0006-a-tool-is-a-write-unless-said-otherwise.md) | A tool is a write unless said otherwise |
| [0007](0007-approval-in-the-client-first.md) | Approval in the client first, a page as the fallback |
| [0008](0008-in-the-ai-sdk-the-approval-is-bound-to-the-tool-call.md) | In the AI SDK, the approval is bound to the tool call |
| [0009](0009-keys-as-hashes-and-tools-that-do-not-exist.md) | Keys as hashes, and tools that do not exist |
| [0010](0010-limits-count-what-reaches-the-upstream.md) | Limits count what reaches the upstream |
| [0011](0011-cache-only-where-allowed-and-a-digest-of-the-arguments.md) | Cache only where allowed, and log a digest of the arguments |
| [0012](0012-a-small-core-and-optional-adapters.md) | A small core and optional adapters |
| [0013](0013-an-approval-page-behind-the-gateways-keys.md) | An approval page behind the gateway's keys |
| [0014](0014-a-zone-per-limit-rule.md) | A zone per limit rule |
