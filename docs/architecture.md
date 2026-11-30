# Architecture

writegate is a TypeScript library with one core and three ways in. The core, the guard, decides
what happens to each tool call: a read runs, a write becomes a proposal that waits for a person,
and an approved proposal runs once. The AI SDK adapter, the MCP proxy and the MCP gateway put
that core between an agent and its tools without changing either.

## Components

```mermaid
flowchart TB
  app["Your app<br/>Vercel AI SDK"]
  client["MCP client<br/>Claude Desktop · Cursor"]
  team["People and agents<br/>over HTTP, one key each"]
  browser["A person approving<br/>in a browser"]

  subgraph wg["writegate"]
    adapter["AI SDK adapter<br/>writegate/ai-sdk"]
    proxy["MCP proxy<br/>writegate/mcp"]
    gateway["Gateway<br/>keys · limits · cache · call log"]
    page["Approval page<br/>/approvals"]
    guard["Guard, the core"]
    store[("Store<br/>memory or Postgres")]
  end

  tools["Your tools"]
  upstreams["Upstream MCP servers"]

  app --> adapter
  client -- "stdio" --> proxy
  team -- "HTTP" --> gateway
  browser -- "HTTP, the same key" --> page
  gateway --> proxy
  adapter --> guard
  proxy --> guard
  page --> guard
  guard <--> store
  guard -- "reads, approved writes" --> tools
  guard -- "reads, approved writes" --> upstreams
```

| Part | Where | What it does |
|---|---|---|
| Guard | `src/guard.ts` | `call`, `approve`, `reject`, `retry`, `findCall`, `canApprove`: every decision about a tool call |
| Digest | `src/digest.ts` | Canonical JSON and SHA-256: the digest of a write, the hash of a snapshot |
| Memory store | `src/memory-store.ts` | Proposals and the audit log in one process, the default |
| Postgres store | `src/postgres/index.ts` | The same contract in two tables, safe with several processes |
| AI SDK adapter | `src/ai-sdk/index.ts` | `aiSdkTools`: writegate tools as AI SDK tools, writes through the SDK's approval flow |
| MCP proxy | `src/mcp/proxy.ts` | An MCP server in front of other MCP servers; asks for approval with a form in the client |
| Local approval page | `src/mcp/approval-page.ts` | On stdio, a page on `127.0.0.1` for clients that cannot show a form |
| Gateway's approval page | `src/mcp/approval-http.ts` | `/approvals` on the gateway: sign-in with a key, sessions, the writes each person may answer |
| Page markup | `src/mcp/approval-html.ts` | The HTML and security headers both pages share |
| HTTP server | `src/mcp/http.ts` | The proxy over Streamable HTTP: `Host` and `Origin` checks, bearer keys, the approval page's path |
| Keys | `src/mcp/keys.ts` | `wg_` keys, kept as SHA-256 hashes |
| Limits | `src/mcp/limits.ts` | Calls per minute, hour, day and month, per user or for everyone, days and months in a rule's zone |
| Cache | `src/mcp/cache.ts` | Answers to reads, only for the tools a rule names |
| Call log | `src/mcp/call-log.ts` | One JSON line per call; usage reports; the counts a restart reads back |
| CLI | `src/mcp/cli.ts` | `writegate-mcp`: serve, `key`, `usage` |

The core needs only Zod. Each adapter is its own export (`writegate/ai-sdk`, `writegate/mcp`,
`writegate/postgres`), and the packages it needs are optional peer dependencies
([0012](decisions/0012-a-small-core-and-optional-adapters.md)).

## A write's path

```mermaid
flowchart TD
  c["guard.call<br/>tool, input, actor, run"] --> p{"schema"}
  p -->|"does not parse"| d1["denied"]
  p --> a{"authorize"}
  a -->|"no"| d1
  a -->|"a read"| r["executes, logged"]
  a -->|"a write"| v{"validate"}
  v -->|"issues"| d1
  v --> i{"insert the proposal"}
  i -->|"the run's limit"| d1
  i -->|"same digest in this run"| dup["the existing proposal's answer"]
  i --> w["pending<br/>input frozen · digest · snapshot hash"]
  w -->|"guard.approve"| claim{"pending to executing<br/>compare-and-set"}
  claim -->|"lost the race"| dup
  claim --> re{"authorize, validate<br/>and snapshot again"}
  re -->|"changed"| st["stale"]
  re --> ex["execute once<br/>with the idempotency key"]
  ex --> ok["executed"]
  ex --> f["failed"]
  f -->|"guard.retry"| ex
```

1. **Before anyone is asked.** The input is parsed with the tool's schema, and the parsed value
   is what the tool will get. `authorize` says whether this user may make the call; `validate`
   applies the rules a schema cannot express. A call that fails any of them is denied and no
   prompt is shown ([0002](decisions/0002-check-before-asking-and-again-before-running.md)).
2. **The proposal.** The store inserts it, unless the run already has a live proposal with the
   same digest or has reached `maxWritesPerRun` (20)
   ([0005](decisions/0005-the-same-call-twice-in-a-run-is-one-proposal.md)). The digest is
   SHA-256 over the tool, the input and the actor; the snapshot, when the tool has one, is kept
   as its hash.
3. **The approval.** It names a proposal ID, never arguments
   ([0001](decisions/0001-an-approval-names-a-proposal-not-arguments.md)). Only the actor the
   proposal was made for can answer, unless `canApprove` says otherwise. An expired proposal
   (15 minutes by default) is refused; an approval that names another digest is refused.
4. **The claim.** One `transition` moves the proposal from `pending` to `executing`. Of two
   approvals racing, one wins; the other gets what the winner did
   ([0003](decisions/0003-one-winner-by-compare-and-set.md)).
5. **The re-check.** `authorize` and `validate` run again, and the snapshot is taken again and
   compared. If anything changed, the proposal is `stale` and nothing runs.
6. **The execution.** The tool gets `writegate:<proposal id>` as its idempotency key, the same on
   every retry ([0004](decisions/0004-one-idempotency-key-per-proposal.md)). A failed proposal
   can be retried; one that already reached the tool is not re-checked, since its own first
   attempt may have changed the state it would compare.

Every step appends an event to the audit log: `read`, `denied`, `proposed`, `duplicate`,
`approved`, `rejected`, `expired`, `stale`, `executed`, `failed`, `retried`, `replayed`.

## A proposal's states

```mermaid
stateDiagram-v2
  [*] --> pending: guard.call
  pending --> executing: guard.approve wins the claim
  pending --> rejected: guard.reject
  pending --> expired: approved after its time
  executing --> executed
  executing --> failed: the tool threw
  executing --> stale: a re-check failed
  failed --> executing: guard.retry
  executed --> [*]
  rejected --> [*]
  expired --> [*]
  stale --> [*]
```

`pending`, `executing`, `executed` and `failed` are live: they count toward the run's limit, and
a new call with the same digest is that same proposal. A second approval of a proposal that is
no longer `pending` is answered from its state, never run: the result of `executed`, "in
progress" for `executing`, the reason for the rest.

## The store

Every method of `Store` is one atomic step. The guard relies on two of them:

| Method | Contract | Memory store | Postgres store |
|---|---|---|---|
| `insert` | Insert, unless the run has a live proposal with the same digest, or `maxLive` live ones | One synchronous check and insert | A transaction holding `pg_advisory_xact_lock` on the run |
| `transition` | Change the status only if it is one of `from`; return the updated proposal or nothing | One synchronous check and update | `UPDATE … WHERE id = $1 AND status = ANY($2)` |

The same contract tests run against the memory store, PGlite, and a Postgres 16 server with ten
connections in CI. On the server, removing the advisory lock makes two of them fail.

## The AI SDK adapter

In the AI SDK's approval flow, the model's tool call comes back to the server in the next
request's message history, from the browser, and that call is what runs. The adapter binds the
approval to the call the person was asked about
([0008](decisions/0008-in-the-ai-sdk-the-approval-is-bound-to-the-tool-call.md)).

```mermaid
sequenceDiagram
  participant M as Model
  participant S as Server, streamText
  participant G as Guard
  participant B as Browser

  M->>S: tool call, id c1
  S->>G: toolApproval: guard.call, callId c1
  G-->>S: proposal p1, digest
  S-->>B: tool-approval-request
  B->>S: next request: history with c1, approved
  S->>G: toolApproval again: findCall c1
  G-->>S: p1 exists, approval stands
  S->>G: execute: findCall c1, digest of the arguments
  alt same tool and digest as p1
    G->>G: guard.approve p1, runs once
    G-->>S: the tool's output
  else arguments changed, or no proposal
    G-->>S: denied, nothing ran
  end
```

A history that claims an approval for a call the guard never asked about is refused. A second
copy of the approval finds `p1` already executed and gets its result.

## The MCP proxy

The proxy lists each upstream's tools as `<upstream>__<tool>`, classified as a read, a write or
hidden; a tool is a write unless the configuration says otherwise
([0006](decisions/0006-a-tool-is-a-write-unless-said-otherwise.md)). A write's description gains
"This action runs only after a person approves it."

```mermaid
sequenceDiagram
  participant C as MCP client
  participant P as writegate-mcp
  participant G as Guard
  participant U as Upstream server

  C->>P: tools/call notes__add_note
  P->>G: guard.call
  G-->>P: pending, proposal p1
  alt the client can show a form, and its user may answer p1
    P-->>C: input required: approve? with the arguments and the digest
    C->>P: tools/call again, with the answer and the signed state
    P->>P: same user, tool and arguments as p1?
    P->>G: guard.approve p1
    G->>U: tools/call, _meta writegate/idempotencyKey
    U-->>G: result
    G-->>P: executed
    P-->>C: the upstream's result
  else it cannot
    P-->>C: waiting for approval, nothing ran, and the page's address
    Note over P: the approval page lists p1 for those who may answer it
  end
```

The state that travels with the question is signed with a key the proxy generates at start, and
bound to the user, so an answer cannot be replayed for someone else or another call
([0007](decisions/0007-approval-in-the-client-first.md)). Over HTTP each request is served by a
new server instance; the guard, the limits, the cache and that key are shared between them.

## The gateway

Over HTTP, a request goes through these checks in order before it reaches a tool:

```mermaid
flowchart TD
  req["Request"] --> host{"Host in<br/>allowedHosts?"}
  host -->|"no"| x1["refused"]
  host --> path{"path"}
  path -->|"GET /healthz"| hz["ok"]
  path -->|"/approvals"| pg["the approval page,<br/>its own checks"]
  path -->|"anything but /mcp"| nf["404"]
  path --> origin{"Origin absent<br/>or allowed?"}
  origin -->|"no"| x1
  origin --> key{"Bearer key's hash<br/>matches a user?"}
  key -->|"no"| x2["401"]
  key --> acc{"tool in the<br/>user's patterns?"}
  acc -->|"no"| miss["answered as a missing tool"]
  acc -->|"a read"| cache{"a cache rule and<br/>a fresh entry?"}
  cache -->|"yes"| hit["cached answer,<br/>counts nothing"]
  cache --> lim{"within<br/>the limits?"}
  acc -->|"a write"| wlim{"would the limits<br/>allow it?"}
  wlim -->|"no"| ref["refused, with<br/>when the next fits"]
  wlim --> appr["proposal and approval,<br/>as in a write's path"]
  appr --> lim
  lim -->|"no"| ref
  lim --> up["the upstream,<br/>counted"]
```

- **Who.** The key's hash names the user; the user's patterns decide which tools they list and
  call. Any other tool answers exactly as one that does not exist
  ([0009](decisions/0009-keys-as-hashes-and-tools-that-do-not-exist.md)).
- **Limits** count a call when it reaches the upstream, whatever it answers. Minutes and hours
  are rolling windows; days and months are calendar periods in UTC, or in the IANA zone a rule
  names. A write the limits would refuse is refused before the person is asked
  ([0010](decisions/0010-limits-count-what-reaches-the-upstream.md),
  [0014](decisions/0014-a-zone-per-limit-rule.md)).
- **Cache** is off unless a rule names the tool, because Brave's and Google's terms restrict
  caching. Errors and writes are never cached
  ([0011](decisions/0011-cache-only-where-allowed-and-a-digest-of-the-arguments.md)).
- **Runs.** In `writegate-mcp` over HTTP, a run is one user's UTC day: duplicate writes and the
  write limit are counted per user per day. From code, `runId` decides; the default is the
  session.
- **The call log** keeps time, user, tool, kind, outcome (`ok`, `error`, `cached`, `limited`,
  `denied`), upstream time and a hash of the arguments. On start, the gateway offers its lines
  back to the limits, and each rule keeps what falls in its current day and month, so a restart
  hands out no fresh day or month.

## The approval page

Over HTTP, a write whose client cannot show a form, or whose user may not answer it, waits for a
person on the gateway's own page
([0013](decisions/0013-an-approval-page-behind-the-gateways-keys.md)). Here `agent` has
`"approvers": ["ana"]`:

```mermaid
sequenceDiagram
  participant A as agent's client
  participant P as writegate-mcp
  participant G as Guard
  participant B as ana's browser
  participant U as Upstream server

  A->>P: tools/call notes__add_note, agent's key
  P->>G: guard.call
  G-->>P: pending, proposal p1
  P->>G: canApprove(agent, p1)?
  G-->>P: no: ana answers agent's writes
  P-->>A: waiting for approval on /approvals, nothing ran
  B->>P: POST /approvals/sign-in, ana's key, the form's token
  P-->>B: session cookie, HttpOnly, SameSite=Strict
  B->>P: GET /approvals
  P->>G: canApprove(ana, p1)?
  P-->>B: p1, with its arguments and digest
  B->>P: POST approve p1, digest, the session's token
  P->>G: guard.approve p1, actor ana
  G->>U: tools/call, _meta writegate/idempotencyKey
  A->>P: tools/call notes__add_note again
  P-->>A: the upstream's result
```

- **Sign-in.** The key is hashed and checked as a bearer key is, then dropped. The session cookie
  is `HttpOnly`, `SameSite=Strict`, limited to `/approvals`, and `Secure` unless the page is
  reached on a localhost name; a session lasts 8 hours.
- **Who sees what.** The page lists the proposals its user may answer, by the guard's
  `canApprove`, the same rule `approve` checks. `users.<name>.approvers` sets that rule in
  `writegate-mcp`; by default each user answers their own writes.
- **Forms.** A post must come from the page's own origin (`Origin`, `Sec-Fetch-Site`) and carry
  the session's token; the sign-in form carries a token the page set as a cookie. An approval
  names the digest the page showed. A failed write has a retry button, with the same
  idempotency key.

## Endpoints and commands

| | What |
|---|---|
| `POST /mcp` | The MCP endpoint over Streamable HTTP; needs `Authorization: Bearer wg_...` |
| `GET /healthz` | `ok`, without a key |
| `GET /approvals` | The gateway's approval page: the sign-in form, or the writes the signed-in person may answer |
| `POST /approvals/sign-in`, `/approvals/sign-out` | Trade a key for a session cookie, and end it |
| `POST /approvals/proposals/<id>/approve \| reject \| retry` | Answer a write; `approve` needs the digest |
| Local approval page | `http://127.0.0.1:4319/?token=...`, printed on stderr; stdio only |
| `writegate-mcp [--config path]` | Serve: stdio, or HTTP when the configuration has `http` |
| `writegate-mcp key <name>` | A new key on stdout, the configuration entry on stderr |
| `writegate-mcp usage [--since date \| --month]` | Calls, errors, cache hits, refusals, latency and cost per user and tool |

## Where it runs

Wherever Node 22 runs. The proxy on stdio is started by the MCP client, one per client. The
gateway is one long-running process; to serve a team it goes behind TLS with its public name in
`allowedHosts`, and `http.publicUrl` names the address the waiting message gives. Limits, the
cache and the approval page's sessions live in that one process ([roadmap](roadmap.md)). Proposals live in the store, so with the Postgres store an app may run
several processes.
