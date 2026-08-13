# Milestone 3

Agents. What this milestone delivers, whether it meets its acceptance criteria, what is
deliberately not in it, and what is rough — the same shape as [`milestone-1.md`](./milestone-1.md)
and [`milestone-2.md`](./milestone-2.md), which are still the state of everything M3 did not touch.

## What M3 delivers

One thing, said three ways: a program can now be given a credential that reaches less than its
holder does, be assigned to drive a branch of the work, and be stopped short of the operations a
human would not notice it performing.

Before this milestone `api_token.scope` was a column nothing read, a node had one assignment field,
and an agent that authenticated was simply a principal with a different `kind` — it could archive a
subtree as freely as the person who minted its token. After it a token can be narrowed to a set of
subtrees and a set of verbs; a node has an owner and a PM, either of which may be a person or an
agent; and a destructive call by an agent stops, becomes a row, announces itself in the target
node's channel, and waits for a human to approve or reject it.

| Area                  | What is in it                                                                                                                                                                                                                                                      |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Scoped tokens**     | `api_token.scope` is read at the door. A scope names one or more subtrees and, optionally, a subset of verbs. `verifyToken` returns it, every transport carries it, and `scopedAuthorizer` applies it. Reads are never scoped.                                     |
| **The `Caller` seam** | A `Caller` is a principal plus the scope the presented credential carried. Every service method takes an `Actor` — a `Caller` or a bare `Principal` — so every M2 call site keeps working and keeps meaning "no attenuation".                                      |
| **Owner and PM**      | `node.pm_id` beside `node.assignee_id`: whose the work is, and who is driving it. Both accept a principal of any `kind`. Both are searchable (`pm:`, `has:pm`) and both appear on the node page.                                                                   |
| **The `assign` verb** | Setting either assignment field is now authorized as `assign` rather than `write`. See below — this takes something away, deliberately.                                                                                                                            |
| **Proposals**         | Six gated operations. An agent's call is refused before its first write, persisted as a `proposal` row, announced as a `system` message in the target node's channel, and applied only when a human approves it — through the same function a direct call reaches. |
| **HTTP**              | `/proposals` (list, get, approve, reject, withdraw) and `/tokens` (mint, list, revoke), plus the `Caller` threaded from bearer auth through to the service on every existing route.                                                                                |
| **MCP**               | 14 new tools, taking the agent surface from 6 to 20: the node write half, edges, chat, the proposal lifecycle, and `whoami` — which answers "what may I actually do here" in one call, scope included.                                                             |
| **Web**               | A proposal panel on the node page with Approve and Reject, a pending badge that rolls up through the tree, live arrival over the socket with no reload, and a PM selector beside the assignee.                                                                     |

One migration, `0006_agents.sql`, which applies cleanly to an M2 database.

1,076 unit and integration tests, up from 904 — core 309, server 171, web 183, vcs 175, search 158,
mcp 80 — plus 12 Playwright specs against a real browser (4 M1, 5 M2, 2 M3, 1 screenshot capture).

## The design, in four decisions

**A scope attenuates. It never widens.** Authority still comes from the principal — its role plus
its live `path_grant` rows, exactly as in M2 — and the final decision is `principal policy AND
token scope`. `scopedAuthorizer` is a wrapper that runs the base policy first and has no branch
that can turn a denial into an allow. The consequence worth stating out loud: a scoped token held
by an _admin_ is a restricted token, and there is no combination of scope values that grants
anything. That is what makes it safe to hand one to a program, and
`packages/core/test/token-scope.test.ts` asserts it directly rather than trusting the paragraph.

Three rules fall out of it. **Read is never attenuated** — read is unrestricted everywhere in
Lattice, `GRANTABLE_ACTIONS` has no `read` entry, and a scope that could make one credential
read-blind would be the first place in the codebase where what you can see depends on which token
you presented. A scoped agent reads the whole tree and writes in one branch of it, which is the
shape a studio actually wants. **`node === null` means the whole tree**, so a restrictive scope
denies it for every non-read action: creating a root, minting an invite, editing the registry.
Reading `null` as "unscoped" would have made the widest operations in the system the ones a scoped
token could reach freely, which is precisely the bug the feature exists to prevent. **Everything
else is containment plus the optional verb set**, using the same `isAtOrBelow` predicate the grant
check uses — one containment rule in the package, not two.

A scope is therefore **not a way to grant access**. To give an agent reach it does not have, make
it a `contractor` and issue a `path_grant`, exactly as you would for a person; `kind` and `role`
stay orthogonal. A scope is what you add when you want _this particular credential_ to reach less
than its holder does.

**A scope follows the work.** Each entry stores `(nodeId, path)`, mirroring `path_grant`'s pair,
and `verifyToken` re-derives the live path from the node id on every authentication. A subtree that
moves takes its scoped tokens with it, and there is no repair pass to forget. An entry whose node
no longer exists resolves to nothing and is dropped — which narrows the scope, the only acceptable
direction for a filter whose job is to subtract.

**The gate is in the operation functions, not on the service class.** `archiveNode`, `moveNode`,
`setState`, `deleteEdge` and `deleteMessage` each call `requireProposal` after authorizing and
before their first write. That is strictly stronger than a check on `LatticeService.setState`,
because those functions are also reached by composite paths — `patchNode` calls `setState`, a
template applies a move — and a gate on the service method alone would have let an agent close a
task by patching it. This one cannot be routed around without going to SQL.

Two consequences of putting it there. The error is thrown **before** the proposal is persisted,
because a gated operation runs inside the transaction the service opened for it and a proposal
written there would roll back along with the operation it prevented; `LatticeService.transaction`
catches the refusal, lets that transaction roll back, and persists the proposal in a fresh one. And
the **authorize comes first**, always: an agent may not propose what it could never do, and because
the authorizer is already attenuated by the presenting token's scope, a path-scoped token cannot
propose its way out of its scope either. A proposal is a deferral of a permitted request, never a
request for permission.

**Applying a proposal is not a second implementation.** Every entry in the registry calls the same
function a human's direct call reaches, with the same context, in the same transaction shape. There
is no "proposal version" of archiving a node, so there is nothing for the two to drift apart on.
The registry adds exactly three things the operation functions cannot supply themselves: a schema
to re-parse the stored params through — `proposal.params` is jsonb and editable by anyone with a
psql prompt — the `Action` an approver must hold, and one sentence describing the operation to a
human.

## Which operations are gated, and why those

**An operation is gated when a human cannot cheaply tell, by looking, that it happened — or cannot
cheaply undo it.**

| Operation                            | Why                                                                               |
| ------------------------------------ | --------------------------------------------------------------------------------- |
| `archiveNode`, `unarchiveNode`       | Hides work from every view, or returns it without anybody asking.                 |
| `moveNode`                           | Rewrites the address of every descendant and every link anybody has pasted.       |
| `deleteEdge`                         | Silently unblocks work that was blocked for a reason.                             |
| `setState`, into `done` or `dropped` | Takes work off the board. Moving it back on is not destructive, and is not gated. |
| `deleteMessage`                      | Removes a sentence from the record.                                               |

Everything else stays direct: editing a body, posting a message, setting a facet, creating a node,
moving work into an active state. An agent that has to ask permission to do ordinary work is an
agent nobody switches on, and §8.5 is explicit that a full approval workflow with queues and
delegation would destroy the reason to have the agent at all. The friction goes exactly where the
risk is.

The list lives in a registry in `packages/core/src/proposals.ts` rather than in a CHECK constraint,
for the same reason `event.kind` is text: a plugin will add one, and an enum means a migration.

## A behaviour change on top of M2: assignment now costs `assign`

`assign` has existed in `GRANTABLE_ACTIONS` since M2 and had **no call sites** — setting
`node.assignee_id` was authorized as `write` like any other column. M3 gave it two: `patchNode`
when the input touches either assignment field, and `createNode` when the input supplies one.

This **takes something away**, on purpose. Deciding whose work a thing is is a different act from
doing the work, and a credential that may edit a node does not thereby get to hand it to somebody.
Who is affected:

- **Contractors holding a `write` grant without `assign`** can no longer set an assignee or a PM on
  nodes in that subtree. They could before. The fix is one grant edit; the denial names the role,
  the verb and the node, so it is actionable rather than mysterious.
- **Any scoped token whose `actions` list omits `assign`**, which includes every token minted with
  `--scope-action write` and nothing else.
- **Nobody else.** `admin` and `member` are unaffected — a member is allowed every non-`admin` verb
  — so for a studio that has not issued contractor grants this change is invisible.

`packages/core/test/assignment.test.ts` pins the loss down explicitly; the test that proves a
write-only contractor is refused is the point of the change rather than a regression to soften.

## The acceptance criteria

The browser half is driven end to end in `apps/web/e2e/proposals.spec.ts`, on the same footing as
M1's and M2's: real Chromium, real bundle, real Fastify, real Postgres, database consulted directly
whenever the claim is about a row. The agent half was additionally driven by hand through a real
MCP client over stdio against a real database, because the claim this milestone makes is about what
happens when a program holds the credential.

### 1. A token can be narrowed, and the narrowing only ever subtracts — **met**

`verifyToken` resolves the scope against the live tree and returns it; `scopedAuthorizer` wraps the
principal's policy with it. `packages/core/test/token-scope.test.ts` covers the three rules
directly, including the two that are easy to get backwards: a scoped admin is refused an
instance-wide action, and a scope naming a subtree the principal cannot write to grants nothing.
`apps/server/test/token-scope.test.ts` proves the same through HTTP, and `apps/mcp/test/scope.test.ts`
through the tool surface.

### 2. A node has an owner and a PM, and assignment costs its own verb — **met**

`pm_id` is a second nullable reference to `principal`, accepting any `kind` — an agent can own a
node and an agent can drive one. Two columns rather than an assignment table, because a generalised
assignment table is the first step towards a board and the studio this is built for rejected boards
on purpose. `pm:` and `has:pm` are in the query language, the field is on the node page, and
`packages/core/test/assignment.test.ts` proves the `assign` authorization on both call sites.

### 3. A destructive call by an agent becomes a proposal, not a write — **met**

Verified independently of the browser suite: a path-scoped agent token driven through the real MCP
server over stdio, calling `node_set_state` to `done` inside its scope. The tool returned
`proposal_required` with the proposal id and a summary; Postgres showed one `proposal` row with
`status = 'pending'`, and `node.state` still `idea` — nothing mutated. The event log for that call
is `message.posted` then `proposal.created`, and no `state.changed`.

### 4. Only a human decides, and the decision applies the operation — **met**

`POST /proposals/:id/approve` by the agent that filed it is refused with "only a human may approve
a proposal — that is the entire point of one". By an admin it returns `status: "applied"`, and
Postgres then shows `node.state = 'done'`, `proposal.status = 'applied'`, `decided_by` pointing at
the human, and events `proposal.approved`, `state.changed`, `proposal.applied` — all attributed to
the approver. The browser path for the same flow is `apps/web/e2e/proposals.spec.ts`.

### 5. An agent can find out what it may do, in one call — **met**

`whoami` returns the principal, the role, the live path grants, the token scope, and a resolved
`authority` block that states per verb which subtrees are reachable — including `"assign":
"nothing"` for a token scoped to `write, post`, which is the attenuation being reported rather than
inferred. It also states the gate: which operations are refused, that they become proposals, and
that the agent may withdraw its own but approve none. The MCP server prints the same resolution on
stderr at startup, because a token that reaches less than its operator expected is otherwise a
silent failure — every write comes back forbidden and nothing says why.

## Minting and using a scoped agent token

`scripts/issue-token.ts` takes two repeatable scope flags. Both are optional; omitting them mints
an unscoped token, which is exactly what every pre-M3 token is.

```bash
pnpm --filter @lattice/server token -- \
  --handle inv-pm --kind agent --name claude-desktop \
  --scope-path Game.Inventory --scope-action write --scope-action post
```

```
principal : inv-pm (agent) eb5940f6-3ae9-476c-bbc5-28dcdd105fe3
token id  : 1b65ddb5-ae49-4b33-a7b2-23dce2035585
token     : lat_…
scope     : Game.Inventory (b80f1054-e667-400e-b1d9-6b30a225abab)
actions   : write, post
```

`--scope-path` takes a path or a node uuid, interchangeably, and each one has to name a live node —
a scope pointing at nothing is rejected at mint time rather than becoming a credential that
silently reaches nowhere. Omitting `--scope-action` means "every verb the principal already has".
The script prints the **resolved** scope, so you can read back what the credential reaches before
handing it over. The token itself is shown once and stored only as a hash.

Remember that this narrows; it does not grant. The agent above still needs `role = 'contractor'`
and a `path_grant` over `Game.Inventory` to write there at all. Then:

```bash
export LATTICE_MCP_TOKEN=lat_…
pnpm --silent --filter @lattice/mcp start
```

The same token works against the HTTP API as a bearer credential — one credential type to mint,
and revoking it closes both doors.

## Deliberately absent

- **Scope containment on minting.** `POST /tokens` refuses a scoped caller outright rather than
  intersecting the requested scope with the presenter's. That is the safe direction and it is
  honest, but it means a scoped credential cannot mint a narrower one — the natural thing to want,
  and the first follow-up below.
- **A standing-instruction node.** §8.5 describes `Game.Inventory._pm`, a real node whose objective
  holds an agent's charter. Nothing in M3 needs a schema change to support it — it is a node with an
  objective and a channel — so it is a convention to adopt rather than a feature to build, and
  inventing it here without an agent actually running against it would be guessing.
- **Bulk operations, and therefore bulk gating.** §8.5 mentions "bulk state change across more than
  a handful of nodes" as destructive. There is no bulk endpoint, so there is nothing to gate; when
  one arrives it inherits the gate automatically, because the gate is in the operation functions
  the bulk path would call.
- **Proposal expiry, queues, delegation, and reminders.** A pending proposal sits until somebody
  decides it. Three people do not need a queue, and the announcement already lands in the channel
  they are reading.
- **Rate limiting an agent.** Nothing caps how fast a token may write or how many proposals it may
  file. The gate bounds what an agent can do irreversibly, not how much noise it can make.
- **Boards, sprints, lanes.** Unchanged from M2. `pm_id` is a second column, not the beginning of a
  membership model.
- **Facet inheritance, lenses, plugins, real VCS integrations, the CLI.** Unchanged from M1 — see
  [`milestone-1.md`](./milestone-1.md). _(The first two arrived in M4 — see
  [`milestone-4.md`](./milestone-4.md); the rest have not.)_

## Known rough edges

**A scoped token cannot mint a narrower one.** `POST /tokens` refuses any scoped caller rather than
containing the requested scope within the presenter's. The refusal is the safe failure and nothing
can escalate through it, but the useful shape — an agent scoped to `Game.Inventory` minting a
credential for `Game.Inventory.UI` and nothing else — is unreachable. The fix is an intersection at
mint time, and it wants its own tests before it ships, because a containment check that is subtly
wrong is an escalation.

**Withdraw is not in the web UI.** `proposal_withdraw` exists as an MCP tool and
`POST /proposals/:id/withdraw` as a route, and the browser handles the `proposal.withdrawn` event
when one arrives, but there is no control that sends one. An agent can take back its own proposal;
a person looking at the panel can only approve or reject.

**The proposal announcement renders as plain text in chat.** The announcement message carries a
`proposal` block beside its text block, but the browser's body renderer flattens every block to its
text, so the block contributes nothing and the message reads as a sentence. The decision controls
live on the node page's proposal panel, which is where the flow actually happens, so nothing is
unreachable — but the block type exists and is not yet drawn, and an inline Approve in the channel
is the obvious use for it.

**The web guesses that a contractor may approve.** `canDecideProposal` decides `kind` and `role`
locally so a control certain to be refused is never drawn, but a contractor's `write` is
grant-scoped and `GET /grants` is itself an `admin` call — so the one role whose answer depends on a
`path_grant` row is the one the browser cannot decide. It answers "allowed" and lets the 403 arrive.
That is the right direction (a readable refusal beats a hidden control for somebody who genuinely
may approve), but it is a guess, and a `may` hint on the proposal wire shape would remove it.

**The activity feed does not summarise the new event kinds.** `proposal.created`,
`proposal.approved` and `proposal.applied` fall through to the generic renderer and show as a
payload key list rather than a sentence. The events are correct and the channel announcement is
readable; the node page's Recent Activity is the only place this shows.

**An approved operation is attributed to the approver, not the proposer.** The `state.changed` event
from an applied proposal names the human who approved it. `proposal.proposed_by` records the agent,
so nothing is lost, but "what did the inventory PM do this week" as a pure `changelog` query will
undercount an agent whose destructive work went through the gate.

**`ensurePrincipal` overwrites a display name on every call.** `issue-token.ts` passes
`--display-name` defaulted to the handle, so re-minting a token for an existing principal quietly
resets a display name somebody set. Pre-M3 behaviour, newly annoying now that minting a second
scoped token for the same agent is a normal thing to do.

**Running the end-to-end suite still dirties the working tree**, unchanged from M2.

**Everything M1 and M2 listed as rough is still rough**, except where noted above.
