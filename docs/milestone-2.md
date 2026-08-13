# Milestone 2

Accounts and conversation. What this milestone delivers, whether it meets its acceptance criteria,
what is deliberately not in it, and what is rough — the same shape as
[`milestone-1.md`](./milestone-1.md), which is still the state of everything M2 did not touch.

## What M2 delivers

Two things, and they are less separate than they look: Lattice now knows who you are, and every
node has a working conversation attached to it.

Before this milestone a person signed in by pasting a bearer token, or by clicking past the gate
entirely in dev mode; the permission seam existed and said "everyone authenticated, everything";
and `message` was a table nothing wrote to. After it there are real accounts with passwords and
sessions, a policy with three roles that actually refuses things, and a channel on every node with
`#path` mentions, threads, pinned Decisions, a descendant digest, and unread counts.

| Area              | What is in it                                                                                                                                                                                                                                                                        |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Accounts**      | Registration, sign-in, sign-out, sign-out-everywhere, password change, a list of what is signed in as you. scrypt with a per-credential salt, sessions as opaque secrets stored by sha256 hash, an httpOnly `SameSite=Lax` cookie.                                                   |
| **Invites**       | Invite-only registration after the first account, with the role chosen by the admin who mints the invite. The token is shown once and stored as a hash.                                                                                                                              |
| **Authorization** | `admin` / `member` / `contractor`, enforced in the one seam every service method already called. A contractor's writes are scoped to subtrees granted to them; reading and posting are never restricted.                                                                             |
| **Chat**          | Post, edit, delete, reply in a thread. `#path` references, derived from the body and bidirectional. Decisions, which are messages promoted rather than a second table. A per-node opt-in digest over descendants. Read state and unread counts.                                      |
| **Realtime**      | Eight new event kinds on the socket M1 already had. A mention's event names the **target** node, which is the whole cross-channel attention mechanism.                                                                                                                               |
| **Web**           | A real sign-in screen with the first-run case stated on it, the channel built into the node page beside the always-mounted tree, `#` autocomplete over the corpus the browser already holds, unread badges that roll up through collapsed branches, and message hits in the palette. |

Two migrations, `0004_auth.sql` and `0005_chat.sql`, both of which apply cleanly to an M1 database.

904 unit and integration tests, up from 689, plus 10 Playwright specs against a real browser
(4 M1, 5 M2, 1 screenshot capture) — and those specs no longer run with authentication off.

## The acceptance criteria

The five M2 criteria are driven end to end in `apps/web/e2e/chat.spec.ts`, on the same footing as
M1's: real Chromium, real bundle, real Fastify, real Postgres, database consulted directly
whenever the claim is about a row.

### 1. A person can create an account and sign in — **met**

The first `POST /auth/register` on an unclaimed instance needs no invite and produces the admin;
everybody after it needs an invite token that admin minted. The claim is an
`INSERT … ON CONFLICT DO NOTHING RETURNING` against a one-row table, so two concurrent first
registrations produce exactly one admin and the loser's whole transaction — principal, credential,
session — rolls away. The end-to-end test truncates every account, registers through the form,
asserts in Postgres that there is exactly one principal, that it is the admin, that it holds the
claim, and that the password is a salted scrypt hash and not the text that was typed; then signs
out and signs back in with the password.

### 2. Authorization refuses things, in one place — **met**

`authorize()` is still the only place a permission decision is made, and it is no longer a stub.
A contractor reads everywhere, posts everywhere, and may only change things inside a subtree
granted to them; `admin` actions are the admin role's alone. The deny-all sweep in
`packages/core/test/authorize.test.ts` went from 16 methods to 53 and now covers every service
method, with a real row for each so the check is genuinely reached rather than 404ing in front of
it. A grant follows the work: `moveNode` repairs `path_grant.path` from the node id in the same
transaction as the move.

### 3. Every node's channel is a working conversation — **met**

Post, edit, delete, and one level of threading, keyset-paged so a message posted while you scroll
does not shift the page under you. A body is a block array, never rendered markdown. Editing is
the author's alone — including against an admin, because an edit keeps the author's name on it —
while deleting is the author's or an admin's, and a delete keeps the body so a thread hanging off
it stays readable.

### 4. A `#path` mention pulls attention to another node — **met**

References are derived from the body on every write, never supplied by a client, using the same
parser commit ingest uses. They are bidirectional: the mentioning message lists what it named, and
the named node lists what mentioned it. `reference.created` carries the **target** as its node id,
so a subscriber watching the inventory subtree learns about a mention made in the combat channel
with no new fanout rule. A mention that names no node is not an error — it comes back in
`unresolvedReferences` and renders as plain text, because a typo should look like a typo.

### 5. A Decision is a message, pinned, and it reaches the brief — **met**

Promoting is `write` on the node rather than `post`: saying something is open to everyone, and
declaring what has been settled about a branch of the work is the same class of act as changing
the node's state. A Decision surfaces in `GET /nodes/:ref/brief` and in the MCP `node_brief` tool,
which is the call an agent makes to orient — so what a person pinned is what an agent reads as
fact. The end-to-end test promotes one through the UI and then asserts it in the brief.

## Deliberately absent

- **Boards, sprints, epics, kanban, lanes, columns.** There is no status on a message, no ordering
  anybody can drag, and no column anywhere in the model or the UI. A channel is a node's
  conversation: one list, one composer, threads one level deep, and three read-only views beside
  it. The work already has a shape and it is the tree.
- **Agent and path-scoped token auth.** `api_token.scope` is still stored and still unread by
  anything. Narrowing what a _program_ may do is the next milestone's subject, and M2 deliberately
  did not half-build it: a scope column that is enforced in one adapter and ignored in another is
  worse than one that is honestly inert.
- **Channel membership.** There is no way to join or leave a channel, because there is nothing to
  join — a channel is a node, and who can read it is the node's question, already answered (
  everyone).
- **Message reactions, attachments, and `system`-class messages.** The `class` column admits
  `system` and nothing writes one yet; a client may only post `user`, so a forged system message
  is not expressible.
- **A `channel.read` event.** A read cursor is per-principal noise on a broadcast log — every
  subscriber would receive every other person's reading. If multi-tab unread sync turns out to
  matter, that is the event to add.
- **Magic links.** §7.5 wanted them; a link nobody can send is a link that does not exist. There
  is no mail delivery, so an invite token is handed over out of band and the UI shows it once.
- **Facet inheritance, lenses, plugins, real VCS integrations, the CLI.** Unchanged from M1 — see
  [`milestone-1.md`](./milestone-1.md). _(The first two arrived in M4; the rest have not.)_

## Known rough edges

**A thread cannot advertise itself.** `messageSchema` carries no `replyCount`, so an unopened
thread cannot say it has replies — the "reply" affordance opens it and fetches on demand. This is
a gap in the backend contract rather than in the UI: a `replyCount` on the message, or a
`threadTs` rollup on the page envelope, would close it.

**Message search is deliberately basic.** `/search` finds messages through the one search module,
by the words in them, and that is all. There is no search _within_ a channel, no author or date
filter on a message, and message hits and node hits are ranked by two different providers that do
not know about each other. It deepens in a later milestone.

**The login throttle is in-process.** Five failures per handle then a 60-second lockout, held in a
`Map` on the service instance. Two server processes behind a load balancer each get their own
budget and a restart clears it. That is the right trade for a studio of a dozen people, and the
object is written so it can move behind a shared store; it is not a claim to be distributed.

**A stale `#path` resolves on the server and renders as text in the browser.** The server resolves
a mention through `path_alias`, so a path typed at an old address still lands on the node and the
reference is recorded correctly. The browser's corpus holds only current paths, so it draws that
mention as plain text rather than as a link. The failure direction is the safe one — text rather
than a link to the wrong place — and the mention still appears on the target's Mentions view.

**A contractor can delete a `blocks` edge pointing at their subtree.** `deleteEdge` authorizes
`write` on the edge's destination only, while `createEdge` requires it on both endpoints. That
asymmetry is M1 code and was invisible while the policy allowed everything; under M2's contractor
role it means somebody granted `Game.Audio` can remove a blocker filed against it from
`Tech.Build`, which they could not have created. It is arguably correct — the blocker is _on_
their node — but it is a policy question that should be decided rather than inherited.

**Unread is honestly expensive for someone who has never opened a busy channel.** There is no read
cursor to start the range at, so the count is the whole channel: about 70ms for twelve channels of
four thousand messages. Every other shape of the query is sub-millisecond. The fix when it matters
is a cap that renders `99+`, not a different query.

**Chat writes mint a fresh idempotency key per attempt.** `Idempotency-Key` is sent on every chat
write, but the key is generated inside the mutation function rather than from the variables, so a
user retrying after a network failure presents a new key and posts twice. Retries are off, so
nothing does this automatically today.

**Running the end-to-end suite still dirties the working tree**, and now for one more reason: the
screenshots show a signed-in identity in the header rather than a dev-mode badge.

**Everything M1 listed as rough is still rough**, except the `facet:` search divergence, which was
fixed in `3d98258` and is marked as such.
