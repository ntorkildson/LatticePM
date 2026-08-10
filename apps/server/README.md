# @lattice/server

Fastify. HTTP adapters over `@lattice/core`, the WebSocket endpoint, bearer-token auth, and the
generated OpenAPI document. Milestone 1, workstreams 3 and 4.

The architectural rule is absolute (design doc §7.1): **no domain logic here.** Every handler
parses with Zod, calls one service method, encodes the result, and maps errors through a lookup
table. There is no path arithmetic, no alias resolution, no event emission, and no transaction in
this package. The one thing the HTTP layer decides on its own is the `308`, because a redirect is
a transport concept — core reports `viaAlias` and the adapter turns it into a status.

## Running it

```bash
createdb lattice                       # or docker compose up -d
export DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5432/lattice
pnpm db:migrate
pnpm --filter @lattice/server token -- --handle nate --name laptop   # prints a token once
pnpm --filter @lattice/server dev
```

Then `http://127.0.0.1:4000/docs` for the endpoint list and `/openapi.json` for the machine
version.

For local poking without a token, `LATTICE_AUTH_MODE=dev` treats unauthenticated requests as the
principal named by `LATTICE_DEV_PRINCIPAL` (default `dev`), which is created on demand. It logs a
warning on every boot. Writes made this way are attributed to that principal in the event log —
dev mode is a shortcut past authentication, not past attribution.

### Configuration

| Variable                       | Default              | Meaning                                      |
| ------------------------------ | -------------------- | -------------------------------------------- |
| `DATABASE_URL`                 | —                    | Required. Falls back to `TEST_DATABASE_URL`. |
| `HOST` / `PORT`                | `127.0.0.1` / `4000` | Listen address.                              |
| `LATTICE_AUTH_MODE`            | `token`              | `token` or `dev`.                            |
| `LATTICE_DEV_PRINCIPAL`        | `dev`                | Handle used by `dev` mode.                   |
| `LOG_LEVEL`                    | `info`               | Pino level.                                  |
| `LATTICE_VERSION`              | `0.1.0`              | Reported by `/health` and in the spec.       |
| `LATTICE_STATEMENT_TIMEOUT_MS` | `30000`              | Guards a runaway subtree query.              |

## Endpoints

`ref` is a UUID **or** a dot path: `/nodes/9f3c…/tree` and `/nodes/Game.Inventory/tree` are the
same route. A UUID has hyphens and no dots, a path segment may not start with a hyphen, so the
two are unambiguous.

| Method           | Path                      | Notes                                                         |
| ---------------- | ------------------------- | ------------------------------------------------------------- |
| `GET`            | `/health`, `/ready`       | Liveness (touches nothing) and readiness (asks Postgres).     |
| `GET`            | `/openapi.json`, `/docs`  | Generated spec, and a dependency-free HTML rendering.         |
| `GET`            | `/nodes`                  | Roots. Any number of them (D1), possibly none.                |
| `POST`           | `/nodes`                  | Create; node + channel + event in one transaction.            |
| `GET`            | `/nodes/by-path/*`        | Dotted path; `308` to the canonical path on an alias hit.     |
| `GET`            | `/nodes/:ref`             | By UUID or path.                                              |
| `PATCH`          | `/nodes/:ref`             | Title, objective, body, assignee, progress, ext, state, slug. |
| `POST`           | `/nodes/:ref/move`        | Reparent and/or rename; writes one alias row.                 |
| `POST`           | `/nodes/:ref/rename`      | Title-only, or a slug change (which is a move).               |
| `POST`           | `/nodes/:ref/archive`     | Soft archive, subtree-aware.                                  |
| `GET`            | `/nodes/:ref/tree`        | `?depth=` with per-node `rollup` and `childCount`.            |
| `GET`            | `/nodes/:ref/children`    | Direct children in sort-key order.                            |
| `GET/PUT/DELETE` | `/nodes/:ref/facets`      | Authored facets on a node.                                    |
| `GET`            | `/nodes/:ref/edges`       | `?kind=&direction=in\|out\|both`.                             |
| `POST`           | `/edges`                  | Typed edges; a `blocks` cycle is refused with the chain.      |
| `DELETE`         | `/edges/:id`              | Hard delete, plus an `edge.deleted` event.                    |
| `GET/POST`       | `/workflows`              | List and create user-defined state machines (D2).             |
| `GET/PATCH`      | `/workflows/:id`          | By UUID or key; whole-list state and transition edits.        |
| `GET/POST`       | `/node-kinds`             | The kind registry `createNode` resolves a workflow from.      |
| `GET/POST`       | `/facet-keys`             | The facet vocabulary. Nothing is seeded (D1).                 |
| `POST`           | `/facet-keys/:key/values` | Extend a vocabulary.                                          |
| `GET`            | `/events`                 | `?afterSeq=&limit=&nodeId=&includeSubtree=`.                  |
| `GET`            | `/search`                 | The seam. See below.                                          |
| `WS`             | `/ws`                     | Subscribe by node, subtree prefix, or everything.             |

### Error mapping

Domain codes come from `@lattice/core` and are returned verbatim in `error.code`; the status is
a lookup table in `src/errors.ts`.

| code                                  | status |
| ------------------------------------- | ------ |
| `validation`                          | 400    |
| (missing/expired/revoked token)       | 401    |
| `forbidden`                           | 403    |
| `not_found`                           | 404    |
| `conflict`, `cycle`                   | 409    |
| `invalid_state`, `invalid_transition` | 422    |
| `internal`                            | 500    |

`422` for the two workflow errors rather than `400`: the request was syntactically perfect and a
rule about _this node's workflow_ rejected it. A client acts on that difference — one is a bug,
the other is a prompt to reload the workflow and show the user the states that do exist, which
the error's `details.validStates` lists.

### Idempotency

Every write accepts `Idempotency-Key`.

- Same key, same body → the stored response is replayed with `Idempotency-Replay: true` and **no
  second write happens**.
- Same key, different body → `409`. Replaying the first response would silently swallow the
  second write.
- A failed write releases the key, so retrying after an error works normally.
- Records live 24 hours (§7.4) and are scoped per principal.

The write and the record of the write cannot share a transaction: core owns its transaction
boundaries, and the response does not exist until that transaction has committed. So the key is
claimed first and completed afterwards. A process that dies between the two leaves a claim, and
the retry is refused with `409` rather than executed twice — refusing a retry is a message to a
human, a duplicate subtree move is silent corruption.

### Realtime

A trigger on `event` (migration `0003`) calls `pg_notify` **inside the writing transaction**, so
Postgres delivers on commit: a listener can never see an event for a write that rolled back, and
never sees one before the row is visible. No outbox, no poller.

The notification carries an envelope only — `seq`, `kind`, `node_id`, `actor_id`, `at`, `path` —
because `pg_notify` is capped at 8000 bytes and an event payload is unbounded. The server
hydrates the full event by `seq` and pushes the same object `GET /events` returns, so the cap
constrains the transport and never the API.

Client frames: `subscribe` (scope `all` | `node` | `subtree`, with an optional `afterSeq`),
`unsubscribe`, `ping`. Server frames: `ready`, `subscribed`, `event`, `unsubscribed`, `pong`,
`error`. A subscription carrying `afterSeq` is replayed from the log before any live event, with
live arrivals buffered meanwhile — so a client sees each event once, in order, whether it was
replayed or pushed.

Authentication is `Authorization: Bearer`, or `?token=` — accepted on this endpoint only, because
the browser WebSocket API cannot set headers. A bad credential closes with `4401`.

### Search

`GET /search` is written against the `SearchProvider` interface of §6.1 and mounts nothing.
While `@lattice/search` is not injected it answers `200` with `unavailable: true` and no results,
which a client can distinguish from "nothing matched". `src/search-seam.ts` explains why there is
no `ILIKE` fallback hiding in this package. When the real provider lands, pass it to
`buildServer({ search, parseQuery })`; no route changes.

## OpenAPI

The document is generated from the same `RouteSpec` values that registered the handlers, so the
spec cannot describe a route the server does not serve — §12's drift check is satisfied by
construction rather than by a comparison job. Responses are additionally parsed against their
declared schema on the way out, so a handler that returns a shape the spec does not describe
fails the request instead of surprising a client later.

```bash
pnpm --filter @lattice/server openapi -- openapi.json
```

## Tests

See `test/README.md`. They run against a real Postgres, cover every endpoint with a happy path
and its main error, and prove the four things that are easy to get quietly wrong: the alias
`308`, the idempotent replay, WebSocket delivery of a subtree move in `seq` order, and that an
unauthenticated request is refused everywhere.
