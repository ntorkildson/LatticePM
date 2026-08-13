# Milestone 1

What this milestone delivers, whether it meets its acceptance criteria, what is deliberately not
in it, and what is rough. Divergences from the v1 design doc and the reasoning behind them are in
[`decisions.md`](./decisions.md) and [`api.md`](./api.md); this file is the state of the thing.

## What M1 delivers

One Postgres database, one domain service, and three adapters over it — HTTP, MCP, and a browser.

| Package                                 | What is in it                                                                                                                                                                                                                                                        |
| --------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`packages/schema`](../packages/schema) | The Zod vocabulary every layer shares: domain shapes, wire shapes, the codecs between them, and fractional sibling ordering. `Date` and `bigint` are encoded in exactly one place.                                                                                   |
| [`packages/db`](../packages/db)         | Drizzle schema, the hand-written SQL migration chain, starter templates. ltree paths, the three-column facet foreign key, the `NOTIFY` trigger on `event`, the `api_token` table.                                                                                    |
| [`packages/core`](../packages/core)     | The domain service. Nodes, channels, moves, aliases, archive and unarchive, states, facets, edges, events, the registry, templates, `authorize()`, the §8.4 node brief, the search corpus, and API-token minting and verification. No transport, enforced by eslint. |
| [`packages/search`](../packages/search) | One query language: one parser, one AST. `LocalNodeProvider` over an in-memory corpus, `PgMessageProvider` over `tsvector` and `pg_trgm`, snapshot sync, and a ranking model that ships its score components.                                                        |
| [`packages/sdk`](../packages/sdk)       | The typed HTTP client, and a WebSocket subscription that owns its own reconnect and catch-up.                                                                                                                                                                        |
| [`packages/vcs`](../packages/vcs)       | The commit-linkage provider seam: path rules, reference extraction, and one complete in-memory provider. No network clients — see below.                                                                                                                             |
| [`apps/server`](../apps/server)         | Fastify. Every M1 route, the WebSocket with replay-from-cursor, bearer auth, idempotency keys, a generated OpenAPI document, and the node-corpus snapshot and delta feed.                                                                                            |
| [`apps/mcp`](../apps/mcp)               | The MCP server over stdio and Streamable HTTP: `tree`, `node_get`, `node_brief`, `node_create`, `search`, `changelog`, plus the registry, node, and query-language resources.                                                                                        |
| [`apps/web`](../apps/web)               | React and Vite. The virtualised tree, the node page, the search palette, the registry admin, optimistic writes with undo, and one live socket for the whole app.                                                                                                     |

688 unit and integration tests, plus 5 Playwright specs against a real browser, a real server, and
a real Postgres. Every database-backed suite drops and re-migrates from empty on each run.

## The acceptance criteria

The first four are driven end to end in `apps/web/e2e/acceptance.spec.ts` — a real Chromium against
a production bundle against a real server against a real Postgres, with the database consulted
directly whenever the claim is about a row. The fifth is about the agent surface and has no browser
in it; `apps/mcp/test/brief.test.ts` is where it is proved.

### 1. Creating a node writes its channel row, and appears without a reload — **met**

`createNode` writes node, channel, and event in one transaction, with `channel.id = node.id`. The
end-to-end test creates the node through the UI, asserts the channel row exists by querying
Postgres directly rather than asking the API whether it did its job, and asserts the row appears in
the tree with the page's load sentinel unchanged — so it arrived over the socket, not through a
refresh.

### 2. A rename rewrites every descendant path, and the old path still resolves — **met**

One `UPDATE` over `path <@ :old` handles move and rename identically (the design doc's own SQL is
wrong for renames; see `decisions.md`). A `path_alias` row is written per move, and resolution
walks up to 8 alias hops so a path invalidated at several depths still lands. The end-to-end test
renames a node with children, asserts every descendant path in the database, and then fetches the
old path and gets a `308` to the new one.

### 3. Search returns hits instantly, regex included — **met**

The whole node corpus is shipped to the browser (`GET /search/snapshot`) and kept current by
ordered deltas, so a keystroke is answered from memory with no round trip and a real JavaScript
`RegExp`. The end-to-end test types a literal and a `/regex/` and asserts hits with no network
request in between. `parseQuery` is the forgiving entry point: a term the parser cannot read is
dropped, reported with a character range, and underlined in place, so a typo narrows the results
instead of blanking them.

### 4. A change made through the API reaches an open browser — **met**

`LISTEN/NOTIFY` on `event`, hydrated server-side because `pg_notify` is capped at 8000 bytes and an
event payload is not. One socket per client carries both event frames and node deltas. The
end-to-end test mutates through the SDK while a page is open and asserts the UI updates with the
load sentinel unchanged.

### 5. An agent can orient on a node in two or three calls (§8.1) — **met**

`tree` for the shape of an area, then `node_brief` for the node being acted on: objective, state,
assignee, children with a rollup by category, every descendant counted, live blockers, what this
node is blocking, and recent activity — in one call. The brief is a service method
(`packages/core/src/brief.ts`), and `GET /nodes/:ref/brief` and the MCP `node_brief` tool are two
serialisations of it, so an agent cannot see something a person cannot.

## Deliberately absent

None of these are unfinished. Each was cut with a reason, and the reason is worth more than the
feature would have been.

- **Chat.** Studio delta D3. The `message` table exists and every node still owns a channel created
  in the same transaction, because that invariant costs nothing now and would be expensive to
  retrofit. There is no chat UI, there are no message endpoints, and the MCP tool set has no
  `channel_read`/`channel_post` — they would have had nothing to adapt.
- **Facet inheritance.** `node.facets_resolved` exists, is indexed, and is `{}` on every row. Facets
  authored on a node work everywhere: they are settable, visible, and searchable with `facet:`. What
  a node does not do is inherit a facet from an ancestor, and every surface that mentions facets says
  so rather than leaving it to be discovered. _(Built in M4 — see
  [`milestone-4.md`](./milestone-4.md).)_
- **Lenses.** The `lens` table exists; nothing reads or writes it. Saved queries with a `group_by`
  are the mechanism that replaces boards and sprints, and they are worth building against a real
  studio's queries rather than guessed at. _(Built in M4, against a real studio's tree — see
  [`milestone-4.md`](./milestone-4.md).)_
- **Plugins.** `plugins/git` and `plugins/perforce` are a manifest and a README each.
- **Real VCS integrations.** `packages/vcs` is the seam and the pure parts — path rules, reference
  extraction, cursor and resume semantics — plus one complete `MemoryVcsProvider`. The Git, Lore,
  Perforce, and Diversion providers declare honest capabilities and throw `NotImplementedError`
  from anything that needs a connection. The requirement was a path to implement later, and the
  interface is the part that is expensive to get wrong.
- **Permissions.** `authorize()` is the single place any permission decision is made, and it
  currently says "everyone authenticated, everything". The `api_token` table carries an unread
  `scope` column, so scoping is a code change and not a migration. The job of that system when it
  grows teeth is to stop an agent reorganising the art pipeline when it was asked to fix a bug —
  not to stop a colleague reading a design doc.
- **The CLI.** `packages/cli` is a manifest and a README. It is another thin adapter over the SDK
  when it lands.
- **Magic-link sessions.** §7.5's cookie sessions for humans are a mail-delivery problem. M1 ships
  hashed, revocable bearer tokens and a warned-about dev mode.

## Known rough edges

Things that work but are not right, or that will surprise somebody.

**`GET /search` does not search nodes.** The server engine has one provider — messages, over
Postgres. Nodes are searched in the client from the synced corpus (§6.2's hybrid design), so the
web client and the MCP server both answer node queries and a bare HTTP consumer does not. A CLI or
a `curl` user asking `/search?q=inven` gets message hits and no node hits, with nothing in the
response saying why. Either the server grows a node provider or the response says "nodes are
client-side"; today it does neither.

**~~`facet:` over `GET /search` still matches nothing.~~ Fixed in `3d98258`.** It used to:
`PgMessageProvider` both projected and filtered on `node.facets_resolved` — the _inherited_ set,
which is M2 work and is `{}` on every row — while the node corpus had already been moved onto the
direct facets in `node_facet`. One filter therefore meant two different things depending on which
surface asked it: right in the browser index and over MCP, empty over HTTP. Both halves moved
together, because the push-down in `sql.ts` decides which rows come back at all and a projection
fix alone would still have filtered every tagged node out in SQL. `facet:k=v`, `facet:k`, and
`has:facet` now read the same source on all three surfaces. Left here rather than deleted because
the shape of the bug — one query language, two backing columns — is the thing to watch for when
facet _inheritance_ actually lands and `facets_resolved` stops being empty.

_M4 note: it landed, and the watch was the right one. Migration 0007 made `facets_resolved` real,
and the fix above then had the wrong column: the push-down and the corpus were both pointed back at
`facets_resolved`, together, along with `GET /nodes/:ref/facets`. One filter, one backing column,
three surfaces._

**`has:blocker` and `body:` are not answerable against nodes.** `blocks` edges and node bodies are
not in the node corpus. The web client lists them as clauses it could not apply and returns a
superset; the MCP `search` tool refuses the query outright. Both are honest, and they are two
different behaviours for one language.

**Node lists are unpaginated.** `GET /nodes` and `GET /nodes/:ref/children` return everything.
Fine at studio scale, and §6.2 ships the whole corpus to the client anyway, but the list envelope
(`{ "nodes": [...] }`) is the only thing making a cursor a non-breaking change later.

**There is no rate limiting.** The error envelope reserves `rate_limited` for when there is.

**Tokens are minted by a script, never by an endpoint.** `pnpm --filter @lattice/server token`.
An endpoint that mints credentials deserves the permission model it would need.

**No MCP mutation tools, and no proposal flow.** `node_create` is the only write an agent can make.
`node_update`, `node_move`, `link`, `facet_set`, and `assign` are unbuilt, and `node_move` in
particular should not exist before §8.5's human-confirmed proposals do — which belong in the
service layer keyed on the principal's kind, so every adapter inherits the gate rather than the
MCP server owning a bypassable prompt.

**MCP tool calls ignore idempotency keys.** §7.4 gives them a field. The one M1 write is
`node_create`, whose retry produces a slug conflict rather than a duplicate, so the field would be
inert. The HTTP layer's `idempotency_key` table is there when the mutation tools land.

**The apps run from source.** `pnpm build` compiles `packages/*` with `tsc`; `apps/server` and
`apps/mcp` are started with `tsx` and have no build step or container image. There is no
deployment story in this repository.

**Running the end-to-end suite dirties the working tree.** `e2e/screenshots.spec.ts` writes
`docs/screenshots/*.png`, which are committed deliverables, so `pnpm --filter @lattice/web e2e`
leaves two modified files behind. That is the right trade — a staged screenshot rots — but it is
worth knowing before you wonder what you changed.

**`message` is not range-partitioned.** The design doc asks for it "from the first migration" and
in the same sketch gives `message` two self-referencing foreign keys, which a partitioned table
cannot have. M1 keeps the foreign keys. The chat workstream has to make that call deliberately.

**Three things the design doc raised are still unanswered.** What "lore" is in "Git/lore/perforce";
whether Perforce ingest should be a trigger or a poller; and whether `lattice` is the name — it is
baked into package names and the `lattice://` MCP resource scheme, and renaming gets more expensive
with each workstream.
