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
- **Message endpoints.** D3: chat is not in M1.
- **Lens endpoints.** Out of M1 by §12.
- **Token management endpoints.** Tokens are issued by a script
  (`pnpm --filter @lattice/server token`). An endpoint that mints credentials deserves the
  permission model it would need, and that model is deliberately not built yet.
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
- MCP calls `packages/core` directly, as §7.1 requires — not back through HTTP, and not through
  the SDK. It is built: see the MCP section of [`decisions.md`](./decisions.md) and
  `apps/mcp/README.md`. Bearer tokens are the
  same credential on both adapters, and `hashToken`/`issueToken`/`verifyToken` now live in
  `packages/core/src/tokens.ts` so the two cannot disagree about which tokens are valid.
