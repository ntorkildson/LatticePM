# The API layer: decisions and divergences

Workstreams 3 and 4 (HTTP API, OpenAPI, SDK, realtime). This file records what departs from the
v1 design doc and what the previous workstream's handover got wrong, in the same spirit as
[`decisions.md`](./decisions.md).

It stays its own file now that the branches have landed, where the MCP layer's notes were folded
into `decisions.md`. The difference is what the two are for: everything below is a claim about a
wire format or a status code that a client has to hold, so this doubles as a contract for the
people writing clients, and it is linked from the server and SDK READMEs as such.

Practical documentation lives with the code: [`apps/server/README.md`](../apps/server/README.md)
for the endpoints, auth, idempotency, and realtime; [`packages/sdk/README.md`](../packages/sdk/README.md)
for the client.

## Divergences from the design doc

### `422` for workflow errors, not `400`

§7.2 does not assign statuses. The mapping is a lookup table in `apps/server/src/errors.ts`, and
the only judgement call in it is that `invalid_state` and `invalid_transition` are `422` rather
than `400`. The request was syntactically perfect; a rule about that node's workflow rejected it,
and a client cannot check that rule without asking the server. Collapsing it into `400` would
tell a client it sent malformed JSON when it did not.

### `/nodes/:ref` accepts both addressing schemes

§7.2 lists `/nodes/:id` and `/nodes/by-path/:path` as separate routes. Both exist, and
additionally every `:ref` position accepts either form: a UUID has hyphens and no dots, a path
segment may not begin with a hyphen, so no string is both. `/nodes/by-path/*` is kept as its own
route because it is the one that emits the `308`, and because a wildcard is the only way to
accept a dotted path segment cleanly.

### Lists are objects, not arrays

`{ "nodes": [...] }` rather than `[...]`. §7.2 says "everything list-shaped is cursor-paginated
with opaque cursors"; M1 ships a cursor on `/events` only, and the envelope is where the others
grow one without a breaking change. A bare top-level array has nowhere to put it.

### The event feed cursor is `afterSeq`, not an opaque cursor

§7.2 asks for opaque cursors everywhere. `/events` uses `afterSeq` because the cursor is
`event.seq` and the whole realtime design depends on clients holding, storing, and comparing it —
the WebSocket resume, the snapshot version in §6.3, and an agent's poll are all the same number.
Wrapping it in base64 would hide the one value the protocol is built on. `nextCursor` is returned
as the last `seq` seen, never a computed successor, because `seq` is monotonic and not gapless.

### `NOTIFY` carries an envelope, and the server hydrates

§7.4 says the socket's event payloads are "byte-for-byte the same shapes returned by
`GET /events`". They are — but the notification is not the delivery. `pg_notify` is capped at
8000 bytes and an event payload is unbounded, so the trigger sends `seq`, `kind`, `node_id`,
`actor_id`, `at`, and `path`, and the server fetches the full event by `seq` before fanning it
out. One indexed read removes the cap from the design rather than leaving it as a future outage.

### `edge.deleted`

The doc's event vocabulary has no delete kind, and `decisions.md` added three more following the
same convention. `DELETE /edges/:id` needs a fourth. Edges are hard-deleted rather than archived:
a link filed by mistake carries no history worth keeping, and a tombstone would have to be
filtered by every dependency query forever.

### Registry endpoints the doc does not list

§7.2 has no workflow, node-kind, or facet-vocabulary routes, because in the doc's world states
were a `CHECK` constraint and the taxonomy was fixed. Under D1 and D2 they are user-defined, and
a tool whose states can only be changed by editing a migration has fixed states whatever the
schema says. So: `GET/POST /workflows`, `GET/PATCH /workflows/:id`, `GET/POST /node-kinds`,
`GET/POST /facet-keys`, `POST /facet-keys/:key/values`.

### `DELETE /lenses/:ref` archives; there is no hard delete (M4)

§7.2 lists `GET/POST/PATCH/DELETE /lenses`. The first three are as written. `DELETE` archives
through the ordinary node path and returns the same body `POST /nodes/:ref/archive` does —
`{ node, archived, eventSeq }` — because a lens IS a node and nothing in this system is hard
deleted except an edge. Two consequences a client has to hold. It is **subtree-aware**: `archived`
is a count, and archiving a lens that has children takes them with it, the same rule every other
node follows. And it is **undone by `POST /nodes/:ref/unarchive`**, not by a lens route, because
the row it flips is `node.archived_at`.

It is also gated for agents. `archiveNode` calls `requireProposal` unconditionally, so an agent's
`DELETE` returns `409 proposal_required` with a proposal id, and a human decides. That is the right
answer rather than an inconvenience: a lens carries a channel full of conversation, which is
exactly what archiving preserves and deleting would not.

### `GET /lenses/:ref/evaluate` is computed on request, not materialised (M4)

§7.2 calls it a "materialized result set". Nothing is materialised and nothing is cached: the route
runs three statements against one predicate — the rollup, the group aggregate, and the keyset page
— and returns what they say. §12 asked for the materialisation strategy to be chosen after seeing
real trees; a lens is three indexed aggregates at studio scale, so the strategy is "do not", and
the observable benefit is that a lens can never be stale.

Four things come back in one response, and the shape is deliberate:

- **`rollup`** — counts by state category over the **whole** match set, never over the page. A lens
  spans workflows by construction, so the five fixed categories are the only vocabulary an art
  node in `blockout` and an engineering node in `in_review` share.
- **`groups`** — the same counts per group when the lens groups, biggest first, ties broken by name
  so the order is stable between calls. A key of `""` means "no value for this grouping" and is a
  group rather than an omission. A `facet:` grouping is **multi-valued**: a node carrying two values
  of one key appears under both headings, so the group totals can legitimately sum to more than
  `rollup.total`.
- **`rows`** — one keyset page over `(updated_at DESC, id DESC)`, each row carrying its assignee,
  its pm, the groups it belongs to, and **its typed edges**. The edges are there so a client never
  fetches per row; a request per row is what turns a fifty-row answer into fifty-one round trips.
- **`unsupported`** — clauses that could not be evaluated, as source strings. **Non-empty means
  those clauses were NOT applied and the entire response — rows, rollup and groups alike — is a
  superset of what was asked for.** A client must say so out loud rather than present it as an
  answer. This is a stronger obligation than `ResultBatch.unsupported` carries on `GET /search`,
  and for a concrete reason: a search result showing a superset has extra rows a reader can see,
  while a lens showing a superset is a *number*, and a wrong number is the one thing on that page
  nobody can see through. The MCP tool refuses the call outright for the same reason.

`query` on the response is the query as **run**, not as saved: `lens:` references are expanded and
the implicit `-kind:lens` is appended. A lens whose results surprise somebody is debugged by
reading that one line.

`compiled` — the stored AST — is deliberately **not** on the wire. It is a cache of a pure function
of `query`, and every client already ships `parseQuery`; publishing it would create a second thing
that can be stale. That is also why `unsupported` carries formatted source rather than AST nodes.

### `groupBy` is an expression on the wire, a union in the SDK (M4)

The column holds `state`, `facet:<key>`, or `path:<n>`, which is what §4's worked example writes
(`group_by: path:2`), and that string is what the wire carries. The SDK decodes it to a
discriminated union and encodes it back through `formatLensGroupBy` / `parseLensGroupBy` in
`@lattice/schema` — the one door between the two forms. Build a picker from those and
`LENS_GROUP_BY_MAX_DEPTH`; hand-rolling the grammar is how a client ends up sending `path:0`.

`groupBy: null` on `PATCH /lenses/:ref` clears the grouping and omitting the field leaves it alone.
Those are two different requests and the route treats them as such.

### `PATCH /lenses/:ref` takes only the lens half (M4)

Query, grouping, pinned. Title, objective, body and state are `PATCH /nodes/:ref`; renaming or
moving a lens is `POST /nodes/:ref/move`, alias and gate included. There is one node-patch path in
this system, and a second one living under `/lenses` would be a second set of rules to keep in step
forever. A client editing a lens page therefore holds two mutations, not one.

### `GET /nodes/:ref/facets` returns one tagged list, not two (M4)

§7.2 says the response "separates direct from inherited". It does not separate them into two
collections; every entry carries `origin` — `authored`, `inherited`, or `negated` — and an
inherited one names the ancestor in `source` (`{ id, path, title }`). One list because a facet
panel renders one list and a caller that wants either half filters on one field: the effective set
is `origin !== 'negated'`, and what this node itself asserts is `origin !== 'inherited'`.

Every entry is a **superset of the authored-row shape** this returned before M4, so a client
reading `key`, `value`, `negated` and `setBy` is unaffected — what changed is the population, which
now includes inherited values. One field loosened: `setAt` became nullable, paired with `source`.
Resolution guarantees every inherited value has an authoring ancestor, and if that invariant were
ever broken the endpoint reports "inherited, source unknown" rather than returning a 500.

`source` names the **nearest** ancestor that authored the value and still carries it, which is not
always the highest. For `area(+art) → feature(−art) → task(+art) → subtask`, the source for
`subtask` is the task: pointing at the area would send somebody to a decision that was overruled
two levels above them.

### `NodeBrief.facets` is the resolved set, under `resolved` (M4)

The key was `direct` and carried the rows authored on the node. It is now `resolved` and carries
`node.facets_resolved` — the effective set, inherited values included, which is the column `facet:`
matches on every other surface. That rename is a **breaking wire change** and it is deliberate: the
old name would have been a silent change of meaning, and the failure it fixes is an agent finding a
node with `facet:discipline=art` and then reading a brief for it that lists no facets at all. The
brief is §8.4's orienting read, so it is the worst place in the system for that disagreement.

One key rather than two. Keeping `direct` and adding `inherited` beside it was the obvious
alternative and it is the wrong trade for a compact read: anyone who cares that a value is
inherited immediately wants to know *from where*, and a bare `inherited` key gives the vocabulary
without the answer. `GET /nodes/:ref/facets` answers the whole question — one tagged list, `origin`
on every entry, the nearest authoring ancestor in `source` — so the brief reports what applies and
provenance is one route away, the same split `decisions` and `related` already make.

`negated` is unchanged and stays, because it is not derivable from `resolved`. A negation is an
absence somebody authored on purpose, and reading the effective set cannot tell you the difference
between "nobody ever tagged this" and "this subtree opted out".

### `NodeBrief.related` lists the edges `relatedCounts` only counted (M4)

`relatedCounts` has always said "two `relates-to`, one `implements`" and never said *what*, so
every client that wanted to draw the links made a second request per node — the exact round trip a
brief exists to remove. `related` is the same edges listed, with `kind` and a `direction` taken
from **this node's** point of view (`out` means this node is the edge's source), capped at 25.
`relatedCounts` stays authoritative, so a node with forty `references` reports forty and names the
first twenty-five.

`kind` is open text rather than an enum, for the same reason `event.kind` is: a plugin will add
one, and a client that rejects an edge kind it has not heard of breaks when somebody installs
something.

### Auth is bearer tokens only in M1

§7.5 describes cookie sessions for humans via magic link plus scoped tokens for agents. M1 ships
bearer tokens (hashed, revocable, optionally expiring) and a dev-mode escape hatch. Magic links
are a mail-delivery problem, not an API problem, and the token table already carries an unread
`scope` column so adding one later is not a migration. Nothing pretends to enforce a scope that
does not exist yet: `authorize()` in `packages/core` remains the only place a permission decision
is made, and it still says "everyone authenticated, everything".

## Corrections to the handover

### `listEvents` returned `at` as a string while declaring it a `Date`

`packages/core/src/events.ts` reads the event log with a raw `execute` query. Drizzle installs
its own type parsers on the node-postgres connection, so raw queries hand timestamps back as
strings like `2026-08-10 19:13:53.111697+00`. The function's return type said `Date`, and nothing
had called a `Date` method on it yet — the first caller that did was the HTTP encoder, and it
crashed with `value.toISOString is not a function`. Fixed at the source with a coercion in
`events.ts` rather than in the adapter, because the declared type was the thing that was wrong.

Worth checking wherever else a raw `execute` reads a timestamp.

### The migration list assertion in `packages/core/test/schema.test.ts`

It enumerated every migration filename exactly, so any workstream adding a migration failed an
unrelated suite. Relaxed to assert the first two by name and order — the registry seed depends on
the schema migration preceding it — while still asserting that _every_ migration on disk is
applied and that re-running is a no-op.

## Things left undone, deliberately

- **Cursor pagination on node lists.** `/nodes/:ref/children` and `/nodes` return everything. A
  studio-scale tree makes that a non-problem, and §6.2 explicitly plans to ship the whole node
  corpus to the client anyway.
- **Message endpoints.** D3: chat is not in M1. ~~Undone~~ — shipped in M2.
- **Lens endpoints.** Out of M1 by §12. ~~Undone~~ — shipped in M4; see the six `/lenses` routes
  above.
- **A lens subscription on `/ws`.** §7.4 lets a client subscribe to "a node, a subtree, a lens, or
  a principal". Node and subtree subscriptions exist; a lens one does not, and it is a harder
  problem than the other two rather than a missing case — deciding which lenses an event touches
  means running every lens's query against the changed node. The browser sidesteps it by
  invalidating every *open* lens evaluation, of which there is at most one.
- **A node corpus over `GET /search`.** `planQuery` gained a `node` target in M4 and
  `evaluateLens`'s page query is the shape a `PgNodeProvider` would lift, but `/search` still
  answers messages only. M1's rough edge stands: a bare HTTP consumer gets message hits and no node
  hits, with nothing in the response saying why.
- **A `groupBy` override on `GET /lenses/:ref/evaluate`.** The route runs the lens as saved. The
  MCP `lens_eval` tool accepts one for its inline-query form only.
- **Token management endpoints.** Tokens are issued by a script
  (`pnpm --filter @lattice/server token`). An endpoint that mints credentials deserves the
  permission model it would need, and that model is deliberately not built yet. ~~Undone~~ —
  `/tokens` shipped in M3 once scopes existed to give it teeth; the script is still the way to mint
  the first one.
- **Rate limiting.** No limiter, and the error envelope reserves `rate_limited` for when there is
  one.

## For the workstreams that build on this

- The web app and the CLI go through `@lattice/sdk`. Its README is the contract; the short version
  is that node references accept a UUID or a path, dates are `Date`, `seq` is `bigint`, and
  `subscribe()` already owns reconnect and catch-up. `nodes.brief()` is the one call a node page
  needs — the §8.4 orienting read, `GET /nodes/:ref/brief`, the same computation the MCP
  `node_brief` tool returns because both are serialisations of `getNodeBrief` in `packages/core`.
- Search is wired: `buildServer()` mounts `@lattice/search` by default. `GET /search` searches
  messages server-side; nodes are searched in the client from a synced corpus, fed by
  `GET /search/snapshot`, `GET /search/deltas`, and `nodeDelta` frames on `/ws`. Pass
  `search: null` to run without it. See `apps/server/README.md`.
- The synced corpus fans out on a subtree for `node.moved`, `node.archived`, and — since M4 —
  `facet.set` and `facet.removed`, because a facet applies to a subtree while its event names only
  the node it was set on. A client applying deltas needs no rule for this; a client writing its own
  projection over `/events` does. `SUBTREE_KINDS` in `apps/server/src/search/corpus.ts` is the list,
  and any future event that changes a descendant's document has to be added to it.
- `lens:` is the one filter no client-side provider can answer. Resolving it needs a row, so
  `LocalNodeProvider` declares it in `unsupported` and passes through, and the SQL planner returns
  it as a residual. A client that wants a real answer sends the query to
  `GET /lenses/:ref/evaluate`. Nothing anywhere invents a predicate from the reference, and nothing
  should: a term that quietly matched everything would widen the query, and a wider answer looks
  exactly like a correct one.
- MCP calls `packages/core` directly, as §7.1 requires — not back through HTTP, and not through
  the SDK. It is built: see the MCP section of [`decisions.md`](./decisions.md) and
  `apps/mcp/README.md`. Bearer tokens are the
  same credential on both adapters, and `hashToken`/`issueToken`/`verifyToken` now live in
  `packages/core/src/tokens.ts` so the two cannot disagree about which tokens are valid.
