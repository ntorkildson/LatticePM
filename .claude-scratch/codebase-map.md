# Lattice — codebase map (M1, commit `bad78eb`)

Orientation for the M2 chat + auth milestone. Everything below was read from source, not inferred.
Setup commands: [`setup-notes.md`](./setup-notes.md).

**One-line summary of the auth situation:** authentication is *fully built* (principals, hashed
revocable bearer tokens, an actor threaded through every call, an author field on every event).
Authorization is a single stub function that returns `allowed: true`. M2 auth work is mostly
*policy inside one function*, not plumbing.

---

## 1. Directory layout

pnpm workspace, 13 projects. `pnpm-workspace.yaml` globs `apps/*`, `packages/*`, `plugins/*`.

| Path | Package | What it is |
| --- | --- | --- |
| `packages/schema` | `@lattice/schema` | Zod vocabulary shared by every layer. Domain shapes + wire shapes + the codecs between them. Depends on `zod` alone, runs in a browser. Source of the OpenAPI spec. |
| `packages/db` | `@lattice/db` | Drizzle schema (`src/schema.ts`), hand-written SQL migrations (`migrations/`), the pool (`src/client.ts`), the migration runner (`src/migrate.ts`), starter templates (`templates/`). |
| `packages/core` | `@lattice/core` | **The domain service.** All business logic. Imports no transport (eslint-enforced). Takes a `Principal` + plain args, returns plain data. |
| `packages/search` | `@lattice/search` | One query language: one parser, one AST, the provider interface, two providers, ranking, snapshot sync. No DB driver. |
| `packages/sdk` | `@lattice/sdk` | Typed HTTP client + reconnecting WebSocket subscription. Used by `apps/web`, future CLI. |
| `packages/vcs` | `@lattice/vcs` | Commit-linkage provider seam. Path rules, `#path` reference extraction, one in-memory provider; the rest are honest `NotImplementedError` stubs. |
| `packages/cli` | `@lattice/cli` | **Not built** — a `package.json` and a README. |
| `apps/server` | `@lattice/server` | Fastify. HTTP routes, WebSocket, bearer auth, idempotency, generated OpenAPI, node-corpus snapshot/delta feed. |
| `apps/mcp` | `@lattice/mcp` | MCP server (stdio + Streamable HTTP). A **sibling** of `apps/server` over `packages/core` directly — never through HTTP. |
| `apps/web` | `@lattice/web` | React 19 + Vite 7 + Tailwind 4. Tree, node page, ⌘K palette, registry admin. |
| `plugins/git`, `plugins/perforce` | — | **Not built** — a manifest and a README each. |

Dependency shape (from README.md:215):

```
schema  ← zod only, browser-safe
  ├── search   ← query language, providers, ranking; no driver
  ├── db       ← Drizzle schema, migrations, pool
  ├── sdk      ← typed HTTP client + socket
  ├── vcs      ← commit-linkage seam
  └── core     ← domain service, over db and search
        ├── apps/server
        └── apps/mcp
apps/web → sdk, search, schema.  Never core.
```

**Two enforced architectural rules:**
1. `packages/core` imports no transport — `no-restricted-imports` in `eslint.config.js:11-29`
   bans `fastify`, `ws`, `node:http`, `@modelcontextprotocol/sdk`, `@lattice/sdk`, etc.
2. There is one search module. Nothing outside `packages/search` parses a query or decides what matches.

---

## 2. The DB schema

Migrations live in **`packages/db/migrations/`**, three files today.

### Authoring / naming / running new migrations

- **Naming**: `NNNN_snake_name.sql`, applied in **filename sort order**. Next one is `0004_*.sql`.
- **Plain hand-written SQL**, not generated. Reason (`src/migrate.ts:9-18`): the schema needs an
  ltree column with a GIST index, a three-column FK, a generated tsvector column, and triggers —
  none of which a schema differ produces faithfully.
- **Each file runs in its own transaction** and is recorded in `lattice_migration (name, checksum, applied_at)`
  with a SHA-256 checksum. **Editing an applied migration is a hard error** on the next run
  (`packages/db/src/migrate.ts:72-79`) — add a new file instead.
- **Running**: `pnpm db:migrate` → `packages/db/scripts/migrate.ts` → `migrate(pool)`.
  `pnpm db:reset` → `resetSchema()` = `DROP SCHEMA public CASCADE; CREATE SCHEMA public` then re-migrate.
- **`packages/db/src/schema.ts` is the Drizzle mirror** and must be updated alongside. The README is
  explicit: *"the SQL is the authority"*, `schema.ts` is the typed query layer.
- Every DB-backed test suite drops + recreates + re-migrates its database on each run, so "migrations
  apply clean from empty" is continuously re-proved.

### Every table

Migration **`0001_init.sql`** (extensions `ltree`, `pg_trgm` created here, not by compose):

| Table | Columns |
| --- | --- |
| `principal` | `id uuid PK`, `kind text CHECK IN (human,agent,service)`, `handle text UNIQUE`, `display_name text`, `created_at`, `disabled_at` |
| `workflow` | `id uuid PK`, `key text UNIQUE`, `label`, `enforce_transitions bool DEFAULT false`, `plugin text`, `created_at`, `updated_at` |
| `workflow_state` | `workflow_id`, `key`, `label`, `category CHECK IN (open,active,blocked,done,dropped)`, `color`, `position`, `is_initial`; PK `(workflow_id,key)`; UNIQUE `(workflow_id,key,category)` and `(workflow_id,position)`; partial unique index one-initial-per-workflow |
| `workflow_transition` | `workflow_id`, `from_state`, `to_state`; PK all three; FKs to `workflow_state` |
| `node_kind` | `key text PK`, `label`, `plugin`, `ext_schema jsonb` (M2, unused), `workflow_id → workflow` |
| `node` | `id uuid PK`, `parent_id uuid → node ON DELETE RESTRICT` (NULL = root), `path ltree UNIQUE`, `slug`, `title`, `kind → node_kind`, `workflow_id`, `state`, `state_category`, `progress smallint 0-100`, `objective`, `body`, `ext jsonb`, `assignee_id → principal`, `sort_key text`, `facets_resolved jsonb` (M2, `{}` on every row), `created_by → principal`, `created_at`, `updated_at`, `archived_at` |
| `channel` | `id uuid PK REFERENCES node(id) ON DELETE CASCADE`, `created_at`. **That is the whole table.** |
| `facet_key` | `key text PK`, `value_type`, `multi bool`, `inheritable bool`, `description` |
| `facet_value` | `key → facet_key`, `value`, `label`; PK `(key,value)` |
| `node_facet` | `node_id`, `key`, `value`, `negated bool`, `set_by → principal`, `set_at`; PK `(node_id,key,value)`; FK `(key,value) → facet_value` |
| `edge` | `id uuid PK`, `kind CHECK IN (blocks,relates-to,duplicates,implements,derived-from,references)`, `src_id`, `dst_id`, `note`, `created_by`, `created_at`; `CHECK src<>dst`; UNIQUE `(kind,src,dst)` |
| `path_alias` | `old_path ltree PK`, `node_id → node`, `created_at` |
| `event` | `seq bigint GENERATED ALWAYS AS IDENTITY PK`, `at`, `actor_id → principal`, `node_id → node ON DELETE SET NULL`, `kind text`, `payload jsonb` |
| `message` | see §3 below — **reserved shape, zero behaviour in M1** |
| `lens` | `id → node`, `query text`, `compiled jsonb`, `group_by text`, `pinned bool`. Nothing reads or writes it. |

Migration **`0002_core_registry.sql`** seeds **rows only, no nodes**: 4 workflows (`basic`,
`engineering`, `art-asset`, `design`) with their states and a transition graph, and 6 node kinds
(`area`, `feature`, `task`, `bug`, `doc`, `lens`).

Migration **`0003_api_realtime.sql`** — the transport-owned tables:

| Table | Columns |
| --- | --- |
| `api_token` | `id uuid PK`, `principal_id → principal ON DELETE CASCADE`, `name`, `token_hash text UNIQUE` (sha256 hex), `prefix text`, **`scope jsonb DEFAULT '{}'`**, `created_at`, `last_used_at`, `expires_at`, `revoked_at` |
| `idempotency_key` | `principal_id`, `key`, `request_hash`, `method`, `path`, `status CHECK IN (in_progress,completed)`, `response_status`, `response_body jsonb`, `created_at`, `completed_at`, `expires_at DEFAULT now()+24h`; PK `(principal_id,key)` |

Plus `lattice_notify_event()` + `AFTER INSERT ON event` trigger → `pg_notify('lattice_event', envelope)`.
The payload is an **envelope** (`seq` as text, `kind`, `node_id`, `actor_id`, `at`, `path`), never the
event body, because `pg_notify` caps at 8000 bytes.

### Two triggers and one three-column FK worth knowing

- `node_sync_state_category` — `BEFORE INSERT OR UPDATE OF state, workflow_id ON node`, derives
  `state_category` from `workflow_state`. Deliberately scoped to those two columns so a subtree
  move (one UPDATE over thousands of rows) doesn't do a lookup per row.
- `edge_reject_blocks_cycle` — `BEFORE INSERT OR UPDATE ON edge`, recursive walk, rejects `blocks` cycles.
- `node_state_matches_workflow` — `FOREIGN KEY (workflow_id, state, state_category) REFERENCES
  workflow_state (workflow_id, key, category) ON UPDATE CASCADE`. No write path anywhere can leave
  `state` and `state_category` disagreeing.

---

## 3. The channel row model

### The table

`packages/db/migrations/0001_init.sql:201-204`:

```sql
CREATE TABLE channel (
  id         uuid PRIMARY KEY REFERENCES node(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now()
);
```

**`channel.id IS node.id`.** There is no `node_id` column, no nullable FK, and therefore no such
thing as an orphan channel or a node without one. A move relabels a channel; it never migrates one.
Drizzle mirror: `packages/db/src/schema.ts:152`.

### How it is auto-created

Exactly one place: **`packages/core/src/nodes.ts:395`** —

```ts
await exec.insert(channel).values({ id: inserted.id });
```

inside `createNode()` (`packages/core/src/nodes.ts:323-414`), between the node INSERT and the
`node.created` event append. The caller is expected to have opened a transaction;
`LatticeService.createNode` (`packages/core/src/service.ts:193-196`) does that via
`this.transaction(...)`. So node + channel + event are **one atomic unit**.

`CreatedNode` (nodes.ts:309-314) returns `channelId` explicitly — always equal to `node.id`,
"returned explicitly because callers should not have to know that."

### Everything that touches `channel`

| File:line | What |
| --- | --- |
| `packages/db/migrations/0001_init.sql:201` | the DDL |
| `packages/db/src/schema.ts:152` | the Drizzle table |
| `packages/core/src/nodes.ts:2` (import), `:395` (insert), `:311` `:413` (`channelId` in result) | the only writer |
| `packages/core/test/helpers/harness.ts` `ALL_TABLES` | truncated between tests |
| `apps/server/src/routes/nodes.ts` `createNode` handler | serialises `channelId` into the 201 body |
| `packages/search/src/pg/message-provider.ts:102` | `JOIN node n ON n.id = m.channel_id` — reads through it, never touches the `channel` table itself |
| `apps/web/e2e/acceptance.spec.ts` | asserts the channel row exists by querying Postgres directly |

**There is no channel read API, no channel service module, and no `channels.ts`.** M2 chat is
greenfield above the table.

### The `message` table (reserved, no behaviour)

`0001_init.sql:341-379`. Drizzle mirror at `packages/db/src/schema.ts:265-289`.

```
message_class ENUM ('user','system')

message (
  id uuid PK, channel_id uuid NOT NULL → node(id) CASCADE,   -- == node id
  author_id uuid NOT NULL → principal(id),
  class message_class DEFAULT 'user',
  body jsonb NOT NULL,                    -- block array, never rendered markdown
  thread_ts uuid → message(id) ON DELETE SET NULL,
  revision integer DEFAULT 0,
  is_decision boolean DEFAULT false,
  decided_by uuid → principal, decided_at timestamptz, decision_note text,
  superseded_by uuid → message(id),
  created_at, edited_at, deleted_at,
  search_tsv tsvector GENERATED ALWAYS AS (to_tsvector('english', jsonb_block_text(body))) STORED
)
```

Indexes: `(channel_id, created_at DESC) WHERE deleted_at IS NULL`, `(thread_ts, created_at)`,
`(channel_id, decided_at DESC) WHERE is_decision`, GIN on `search_tsv`, GIN trgm on `jsonb_block_text(body)`.

`jsonb_block_text(body jsonb) RETURNS text` (`0001_init.sql:347-352`) flattens a block array to
searchable plain text via `jsonb_path_query(body, 'lax $.**')`, taking every string scalar.
**Its own comment flags this as a known over-collection** ("over-collects structural values such as
block type names; the chat workstream should narrow it to the registered text-bearing fields").

Notes for M2: `message` is **not** range-partitioned (design doc asked for it; the two
self-referencing FKs make that impossible — `docs/milestone-1.md:154`). The Drizzle mirror
declares `threadTs`/`supersededBy` as plain `uuid()` without `.references()`, unlike the SQL.

---

## 4. The node / hierarchy model

**Materialised path, as a native Postgres `ltree` column.** Not a closure table, not adjacency-only —
though `parent_id` exists too and is the authority for sibling uniqueness and ordering.

- `node.path ltree NOT NULL UNIQUE`, dot-separated: `Game.Inventory.UI.IconSet`.
- `node.parent_id` NULL ⇒ root. Any number of roots (studio delta D1). No depth cap.
- `CREATE INDEX node_path_gist ON node USING gist (path)` — powers `<@` subtree containment.
- Sibling slugs unique case-insensitively via two partial unique indexes (`node_sibling_slug_ci`,
  `node_root_slug_ci`), because plain `UNIQUE(parent_id,slug)` doesn't cover NULL parents.
- Sibling ordering is a **fractional `sort_key text`** — `packages/core/src/sort-key.ts`, re-exported
  to clients as `sortKeyBetween/After/Before` from `@lattice/schema` so a browser drag computes the
  same kind of key the server does.

**`id` is identity, `path` is an address.** Everything durable (edges, messages, events, aliases)
references `id`; only humans and URLs reference `path`.

### Path arithmetic

`packages/core/src/paths.ts` — pure string ops, no DB round trips:
`pathSegments`, `pathDepth`, `pathParent`, `pathLeaf`, `childPath`, `isAtOrBelow` (JS twin of `<@`),
`isStrictlyBelow`, `replacePrefix`, `assertValidSlug`, `slugFromTitle` (PascalCase).

### Moves and aliases

`moveNode` (`packages/core/src/nodes.ts:439-573`):
- One `UPDATE ... WHERE node.path <@ :fromPath` rewrites the whole subtree atomically using
  `subpath(node.path, nlevel(:fromPath))`.
- Writes **exactly one** `path_alias` row — for the moved node only. Descendant old paths resolve by
  prefix substitution.
- Aliases never expire.

### How a `#path` reference resolves to a node — this already exists

Two halves, both built:

1. **Parsing `#Game.Inventory.UI` out of free text** — `packages/vcs/src/references.ts`.
   `parseReferences(message, opts)` handles two forms: a `Lattice: Game.Inventory.UI` trailer and
   inline `#Game.Inventory.UI`. Key details already handled:
   - `maskCodeRegions()` blanks fenced blocks and inline code spans (length-preserving, so offsets
     stay valid) — a `#` inside a fence is a comment marker, never a reference.
   - `REFERENCE_TOKEN = /(^|[^A-Za-z0-9_#])#([A-Za-z0-9_.-]+)/g` — consumes the whole token including
     dots so `#Game..Inventory` is rejected outright rather than degrading to `#Game`.
   - `isValidNodePath()` rejects empty segments, leading-hyphen segments (would collide with query-
     language negation), segments >63 chars, and **bare all-numeric** (`#1234` is issue-tracker
     muscle memory and must not silently resolve to a node named `1234`).
   - The module is deliberately pure: it returns paths, does not resolve them, does not touch the DB.

2. **Resolving a (possibly stale) path to a node** — `resolvePath()` at
   `packages/core/src/nodes.ts:84-117`, reached via `resolveNodeRef(exec, ref)` (`:119-133`).
   Algorithm: exact `path =` hit; else longest matching alias prefix by
   `WHERE :candidate::ltree <@ pa.old_path ORDER BY nlevel(pa.old_path) DESC LIMIT 1`, substitute the
   prefix, retry. Bounded at `MAX_ALIAS_HOPS = 8`. Alias targets are looked up **by node id**, so
   chained moves collapse to the node's current path. Returns `{ node, viaAlias, requestedPath }`.

**For M2 chat mentions the wiring is: `parseReferences()` (vcs, pure) → `resolveNodeRef(exec, {path})`
(core).** The HTTP/MCP adapters already accept either form in one argument:
`nodeRefFromParam` (`apps/server/src/http/refs.ts:16`) and `toNodeRef` (`apps/mcp/src/refs.ts:15`)
both discriminate UUID vs dot-path — "a UUID contains hyphens and no dots; a path is dot-separated
and its segments may not begin with a hyphen; no string is both." HTTP returns a **308 redirect**
when a path resolved via alias.

---

## 5. The search implementation

`packages/search`, ~4000 lines. **This is the part of the codebase most ready for messages.**

### Files

| File | Role |
| --- | --- |
| `src/ast.ts` | **The contract.** `Query` union, `ResultKind = 'node' \| 'message'`, `FieldName`, `Cmp`, `walkQuery`, `queryContains`, `formatQuery` (AST → source, for lenses). |
| `src/types.ts` | **The "search class" abstraction.** `SearchProvider`, `NodeDoc`, `MessageDoc`, `SearchDoc`, `SearchResult`, `ResultBatch`, `Capability`, `ScoreComponent`, `Highlight`, `QueryOptions`. |
| `src/parse/{lex,parse,filters,errors}.ts` | The §6.4 query language. `parseQuery` is **forgiving**: an unparseable term is dropped and reported with a character range; the rest still runs. |
| `src/rank.ts` | `DEFAULT_WEIGHTS`, `totalScore`, `compareResults`, `recencyBoost`, `titleScore`. |
| `src/merge.ts` | `SearchService` — runs one AST across N providers concurrently, yields batches **in arrival order**. `collect()` for a single sorted array. A throwing provider degrades to an empty exhausted batch instead of killing the search. |
| `src/local/{provider,store,match,snapshot}.ts` | `LocalNodeProvider` — in-memory, `kinds: {'node'}`, `writable: true`, real JS `RegExp`, synchronous `querySync()`. |
| `src/pg/{message-provider,message-match,sql}.ts` | **`PgMessageProvider`** — already written, already tested. |
| `src/sync/{contract,snapshot-sync}.ts` | `SnapshotSync` + `SnapshotTransport` seam: snapshot fetch + ordered delta application + resync. |
| `src/glob.ts` | `*` / `**` path globs. |

### How the index works

Hybrid, deliberately (§6.2):

- **Nodes are searched client-side.** The whole node corpus ships to the browser via
  `GET /search/snapshot` and stays current through `GET /search/deltas` + WebSocket `nodeDelta` frames.
  Zero network per keystroke, real JS `RegExp`. Corpus projection lives in
  `packages/core/src/corpus.ts` (`readNodeCorpus`) and is served by `apps/server/src/search/corpus.ts`.
  `apps/mcp` feeds the same projection into its own `LocalNodeProvider` (`apps/mcp/src/search/engine.ts`,
  class `ServiceNodeProvider`, re-reads the corpus on **every** query for freshness).
- **Messages are searched server-side**, because volume grows without bound. `PgMessageProvider`
  over `tsvector` (`websearch_to_tsquery`) and `pg_trgm` (`ILIKE`) — which one is the caller's
  explicit `textMode` choice, never silently combined.
- `createSearchEngine(pool)` in `apps/server/src/search/engine.ts` is **one line**:
  `new SearchService([new PgMessageProvider(pool)])`. Adding a provider changes that function and
  nothing else.

### Adding a new searchable entity type

The seam is already exercised by two implementations, and **messages are already the second one**.
To add a third (or to finish messages), you implement `SearchProvider` (`src/types.ts:191-220`):

```ts
interface SearchProvider {
  readonly id: string;                          // 'nodes-local', 'messages-pg'
  readonly kinds: ReadonlySet<ResultKind>;
  readonly writable: boolean;
  capabilities(): ReadonlySet<Capability>;      // what it evaluates NATIVELY
  index(docs): Promise<void>;
  upsert(docs): Promise<void>;
  delete(ids): Promise<void>;
  query(query: Query, options?): AsyncIterable<ResultBatch>;
}
```

Two properties make it genuinely extensible:
1. **The AST is the only query language that crosses the boundary.** No provider takes a string.
2. **A provider declares what it cannot do rather than approximating it.** `capabilities()` reports
   what it can evaluate; anything else it either post-filters over its own candidates (and sets
   `postFiltered: true` on the batch) or lists in `unsupported`. `PgMessageProvider` notably does
   **not** claim `regex` — Postgres regex is POSIX, the language's is JavaScript's — so it fetches
   candidates and re-checks in JS (`message-match.ts`).

`ResultKind` (`src/ast.ts:16`) is the type you widen for a genuinely new kind. Adding a new kind
means: extend `ResultKind`, add a `*Doc` interface to `src/types.ts`, add to the `SearchDoc` union,
implement the provider, register it in `createSearchEngine`.

### Known M1 search gaps relevant to M2

From `docs/milestone-1.md:109-124`:
- `GET /search` returns **only message hits** — no node provider server-side, and the response
  doesn't say so.
- ~~`facet:` over `GET /search` matches nothing~~ — **this rough edge in `docs/milestone-1.md:116-119`
  is STALE.** Commit `3d98258` fixed it: `FACETS_JOIN` in `packages/search/src/pg/sql.ts:40-47` is a
  `LEFT JOIN LATERAL` aggregating `node_facet` with `negated = false`, exactly like
  `packages/core/src/corpus.ts`. It no longer projects `node.facets_resolved`. The doc was not updated.
- `has:blocker` / `body:` behave differently in web (superset + warning) vs MCP (refuses outright).

---

## 6. The HTTP / API layer

- **Framework**: Fastify 5, ESM, run from source via `tsx` (`tsx watch src/index.ts` for `dev`).
  Plugins: `@fastify/cors`, `@fastify/websocket`. Body limit 4 MB.
- **Validation**: **Zod** (v3.25), schemas from `@lattice/schema`. Validation runs on the way **in**
  *and on the way out* — the response is `responseSpec.schema.parse(result.body)` before it is sent,
  so a handler returning an undescribed shape fails at the server, not in a client six weeks later.

### How routes are defined

`apps/server/src/http/route.ts`. One `RouteSpec` object registers the Fastify handler **and**
generates the OpenAPI operation — there is no second description to forget to update.

```ts
router.add(
  {
    method: 'POST', url: '/nodes',
    operationId: 'createNode', summary: '…', description: '…', tags: ['nodes'],
    params?: ZodSchema, query?: ZodSchema, body?: ZodSchema,
    responses: [{ status: 201, schema: createdNodeWireSchema, description: '…' }],
    errors: [400, 401, 403, 404, 409, 422],
    idempotent: true,      // honours Idempotency-Key
    isPublic: false,       // skips authentication
  },
  async ({ params, query, body, principal, request, deps }) => {
    const created = await deps.service.createNode(principal, body);
    return { status: 201, body: {...}, headers: { 'Lattice-Node-Id': created.node.id } };
  },
);
```

`Router.#run` (`route.ts:130-232`) does the same four steps in the same order for every route:
**authenticate → validate → idempotency → serialise.** Handlers are 3-5 lines: parse, call the
service, encode, return. No business logic in `routes/`.

New route files are wired in `apps/server/src/app.ts:150-156` — `registerXRoutes(router)`.

### The route table

| File | Routes |
| --- | --- |
| `routes/system.ts` | `GET /health`, `GET /ready` — both `isPublic` |
| `routes/nodes.ts` | `GET /nodes`, `POST /nodes`, `GET /nodes/by-path/*`, `GET|PATCH /nodes/:ref`, `GET /nodes/:ref/{tree,brief,children,facets,edges}`, `PUT|DELETE /nodes/:ref/facets`, `POST /nodes/:ref/{move,rename,archive,unarchive}` |
| `routes/principals.ts` | `GET /principals/me`, `GET /principals` |
| `routes/workflows.ts` | `GET|POST /workflows`, `GET|PATCH /workflows/:id`, `GET|POST /node-kinds`, `GET|POST /facet-keys`, `POST /facet-keys/:key/values` |
| `routes/edges.ts` | `POST /edges`, `DELETE /edges/:id` |
| `routes/events.ts` | `GET /events` |
| `routes/search.ts` | `GET /search`, `GET /search/snapshot`, `GET /search/deltas` |
| not via Router | `GET /openapi.json`, `GET /docs` (HTML), `GET /ws` |

### Conventions

- **Node refs**: `/nodes/:ref` accepts a UUID *or* a dot path (`nodeRefFromParam`). A path that
  resolved via `path_alias` yields **`308 Permanent Redirect`** to the canonical path — that
  decision is made in the HTTP layer, since a redirect is a transport concept; core just reports
  `viaAlias`.
- **List envelope**: `{ "nodes": [...] }`, never a bare array — the only thing making a cursor a
  non-breaking change later. Node lists are currently **unpaginated**.
- **`bigint` on the wire is a string** (`eventSeq: created.eventSeq.toString()`). `Date` and `bigint`
  encoding lives in exactly one place, `@lattice/schema`'s wire codecs.
- **Idempotency**: `Idempotency-Key` header, ≤255 chars, keyed `(principal_id, key)` with a
  `request_hash`. Replay returns the stored response + `Idempotency-Replay: true`. Same key +
  different body ⇒ 409. Claimed-but-unfinished ⇒ 409 (refusing a retry is recoverable, a duplicate
  move is not). Implementation in `apps/server/src/idempotency.ts`.
- **Realtime**: `GET /ws` — see `realtime/ws.ts` + `realtime/bus.ts`. `LISTEN/NOTIFY` on
  `lattice_event`; the server hydrates the full event by `seq` and fans out the **same** event
  objects `GET /events` returns. Subscriptions carry `afterSeq` for server-side replay, scope
  (all / node / subtree), per-subscription `deltaSeq` chain for `nodeDelta` frames, and a bounded
  4096-entry dedupe window. Browser sockets may authenticate with `?token=` since they cannot set
  headers; plain HTTP may not.

### Error conventions

`apps/server/src/errors.ts`. A pure lookup table — no handler inspects a message or picks a status.

```
not_found 404 | conflict 409 | validation 400 | forbidden 403 | cycle 409
invalid_state 422 | invalid_transition 422 | internal 500
UnauthenticatedError -> 401   (the one genuinely transport-level error class)
ZodError -> 400 validation, with a one-line "field: message; field: message" summary
```

Envelope is always `{ "error": { "code", "message", "details" } }`.
Domain error classes live in `packages/core/src/errors.ts` (`LatticeError` base +
`NotFoundError`, `ConflictError`, `ValidationError`, `ForbiddenError`, `CycleError`, …).
`rate_limited` is reserved in the envelope; there is no rate limiting.

---

## 7. The current permission check and the dev-mode login skip

### 7a. The permission check (approve-everything)

**`packages/core/src/authorize.ts:58-63`** — the entire policy:

```ts
export const allowAllAuthenticated: Authorizer = (principal, _action, _node) => {
  if (principal.disabledAt !== null) {
    return { allowed: false, reason: `principal ${principal.handle} is disabled` };
  }
  return { allowed: true, reason: ALLOW_ALL_AUTHENTICATED_REASON };
};
```

Supporting types in the same file:
- `Action = 'read' | 'write' | 'post' | 'assign' | 'admin'` (`:34`) — **`post` already exists and is
  currently unused**; it is the chat action.
- `Authorizer = (principal, action, node: Node | null) => AuthorizationDecision` (`:49-53`).
  `node` is `null` for actions not about a particular node (create a root, list the event feed).
  The file's own comment: *a future scoped implementation should treat `null` as "the whole tree"
  and check accordingly, not as "no restriction."*
- `assertAuthorized(...)` (`:66-81`) throws `ForbiddenError` on denial with
  `{ action, principalId, nodeId, reason }`.

The wrapper every operation calls is **`authorize(ctx, action, node)`** at
`packages/core/src/context.ts:21-23`, which just forwards to `assertAuthorized` with
`ctx.authorizer` and `ctx.principal`.

Injection point: `LatticeService` constructor, `packages/core/src/service.ts:107-112` —
`this.#authorizer = options.authorizer ?? allowAllAuthenticated`. Threaded into every
`OperationContext` at `service.ts:114-117`. The server exposes it as
`BuildServerOptions.authorizer` (`apps/server/src/app.ts:55`, applied at `:126`).
**Swapping the policy is one constructor argument.**

### Every call site of `authorize()`

35 call sites, all inside `packages/core`. Nothing outside core is permitted to decide.

| File | Lines | Action |
| --- | --- | --- |
| `nodes.ts` | 137, 147, 165, 202 | `read` (getNode, listChildren, listRoots, getSubtree) |
| `nodes.ts` | 331, 442, 453, 587, 641, 696, 762 | `write` (createNode→parent, moveNode→target, moveNode→newParent, renameNode, archiveNode, unarchiveNode, setState) |
| `brief.ts` | 174 | `read` |
| `corpus.ts` | 133 | `read` (null node — the comment calls this "the one hole in the tree" if skipped) |
| `patch.ts` | 46 | `write` |
| `facets.ts` | 56, 104 | `write` (setFacet, removeFacet) |
| `facets.ts` | 140 | `read` (listFacets) |
| `edges.ts` | 67, 68 | `write` on **both** src and dst |
| `edges.ts` | 171 | `write` (deleteEdge → dst) |
| `edges.ts` | 203 | `read` (listEdges) |
| `registry.ts` | 107, 138, 260, 353, 393 | `admin` (createWorkflow, updateWorkflow, createNodeKind, createFacetKey, addFacetValues) |
| `service.ts` | 272, 277, 282, 302, 318, 323, 350, 356, 362 | `read` with `null` node (workflow reads, node-kind list, principals list, facet vocabulary, events) |

`packages/core/test/authorize.test.ts:45-108` installs a `denyAll` authorizer and asserts **every**
service method rejects, plus a `recording` authorizer that captures which node was passed. That test
is the guard against a new method forgetting the seam — extend it when you add chat methods.

### 7b. The dev-mode login skip

Four separate places, one per surface:

| Surface | File:line | Behaviour |
| --- | --- | --- |
| **HTTP server** | `apps/server/src/auth.ts:36-39` | `if (credential is null/'' && config.authMode === 'dev') return devPrincipal(db, config.devPrincipal)` — otherwise `throw UnauthenticatedError`. `devPrincipal()` at `:66-83` does a `SELECT ... WHERE handle = :handle` and falls back to `ensurePrincipal({kind:'human', handle, displayName: '<handle> (dev mode)'})`. |
| **HTTP server startup warning** | `apps/server/src/app.ts:147-151` | `app.log.warn("LATTICE_AUTH_MODE=dev: unauthenticated requests run as '<dev>'. Never do this outside development.")` |
| **MCP server** | `apps/mcp/src/auth.ts:43-53` | If `LATTICE_MCP_TOKEN` is absent and `authMode === 'dev'`, writes a stderr warning and `ensurePrincipal({kind:'agent', handle: config.devPrincipal})`. Otherwise throws. **Authenticates once at startup, not per tool call.** |
| **Web client** | `apps/web/src/components/AuthGate.tsx:34` (`onDevMode`), `:26` (`needsCredential`); persisted by `apps/web/src/state/config.ts:32,37,43` | A `devMode: boolean` stored separately from the token in `localStorage`, so "no token yet" (→ sign-in screen) is never confused with "deliberately anonymous" (→ visible warning strip). The "Continue without a token (dev mode)" button. |

Config: `LATTICE_AUTH_MODE` ∈ `{token, dev}`, default `token`
(`apps/server/src/config.ts:58-62`, `apps/mcp/src/config.ts:44-48`).
Dev principal handle: `LATTICE_DEV_PRINCIPAL` (server, default `dev`) /
`LATTICE_MCP_PRINCIPAL` (mcp, default `mcp-agent`).

**Important:** dev mode is a shortcut past *authentication*, not past *attribution*. Writes are still
recorded against a real principal row in the event log.

### 7c. Is there an existing user/actor concept? — **Yes, extensively.**

This is the answer that matters most for scoping M2. Auth is **not** greenfield.

| Concept | Where | State |
| --- | --- | --- |
| **Users table** | `principal` (`0001_init.sql:27-34`) — `kind ∈ {human, agent, service}`, unique `handle`, `display_name`, `disabled_at` | **Built.** Contractors are humans with narrower tokens, not a separate kind. |
| **Principal service** | `packages/core/src/principals.ts` — `listPrincipals`, `getPrincipal`, `getPrincipalByHandle`, `createPrincipal`, `ensurePrincipal` | **Built.** The file explicitly notes invitation / magic links / token scoping "belong to the auth workstream, which will call this." |
| **Credentials** | `api_token` table + `packages/core/src/tokens.ts` — `hashToken` (sha256), `issueToken`, `revokeToken`, `verifyToken` with `timingSafeEqual`, expiry, revocation, throttled `last_used_at` | **Built and shared** by both HTTP and MCP adapters — one credential, one implementation. |
| **Token scopes** | `api_token.scope jsonb DEFAULT '{}'` | **Column exists, nothing reads it.** Migration comment: "reserved, not enforced… the authorization seam in `packages/core/src/authorize.ts` is where that check will go." Scoping is a code change, not a migration. |
| **Actor threaded through requests** | `OperationContext { exec, principal, authorizer }` (`packages/core/src/context.ts:15-19`). **Every** service method's first parameter is `principal: Principal`. Route handlers receive `principal` in `RouteContext` (`route.ts:62`). | **Built.** The comment is explicit: "every event row gets a real actor because there is nowhere to get a null from." |
| **Author field** | `event.actor_id`, `node.created_by`, `node.assignee_id`, `node_facet.set_by`, `edge.created_by`, **`message.author_id NOT NULL`**, `message.decided_by` | **All built.** Every mutation writes `actorId: ctx.principal.id` into the event log. |
| **`GET /principals/me`** | `apps/server/src/routes/principals.ts:18` | **Built.** The web sign-in check. |
| **Token minting** | `pnpm --filter @lattice/server token -- --handle x --kind agent --name y` (`apps/server/scripts/issue-token.ts`) | **Built, script only.** No endpoint mints credentials — "an endpoint that mints credentials deserves the permission model it would need." |

**Genuinely missing for M2 auth:**
- Any actual policy in `authorize()` beyond "not disabled".
- Reading/enforcing `api_token.scope` (§7.5 describes a path prefix + capability set).
- Human sessions — §7.5's magic-link cookie sessions are cut (mail delivery problem).
- A token-mint endpoint / principal-management API (no `POST /principals`).
- The §8.5 **proposal flow**: an agent principal calling a destructive op should get back a persisted
  proposal a human confirms. `apps/mcp/src/server.ts:35-41` warns loudly that this gate belongs in
  the **service layer keyed on principal kind**, not in the MCP adapter.

---

## 8. The contractor full-read rule

**It is prose, not code.** There is no contractor kind, no contractor table, no scope check.

The rule is stated in exactly two places:

1. **`packages/core/src/authorize.ts:14-22`** — the normative statement:
   > *"Everyone authenticated can read everything, and in M1 everyone authenticated can write
   > everything. The studio is three people plus contractors, and **contractors get full read for
   > now**. A permission model that hides parts of the tree from teammates costs more in confusion
   > than it could possibly protect (§7.5).*
   >
   > *The job of this system, when it grows teeth, is to stop an agent from reorganising the art
   > pipeline when it was asked to fix an inventory bug. It is not to stop a colleague from reading
   > a design doc. That distinction should survive every future edit to this file."*

2. **`packages/db/migrations/0001_init.sql:25-26`** — the data-model consequence:
   > *"Contractors are humans with narrower token scopes, not a separate kind."*
   (echoed in `packages/db/README.md:26`)

**What it currently does:** nothing enforceable. `allowAllAuthenticated` does not branch on
`principal.kind` and never inspects `node`. The only access-control behaviour that actually runs is
**a disabled principal is denied** — and that is enforced twice, at the door (`verifyToken` returns
`{ok:false, reason:'disabled'}`, `tokens.ts:151`) and at the seam (`authorize.ts:59-61`). The
`authorize.ts` comment calls that "the single access-control behaviour the studio actually needs on
day one."

The stated next step, in the same file (`:29-31`): *"token scopes as described in §7.5 — a path
prefix plus a coarse capability set (`read`, `write`, `post`, `assign`, `admin`). The `node` argument
is already threaded through every call site for exactly that reason, so adding prefix matching is a
change to this function and nothing else."*

---

## 9. The web UI

- **Framework**: React 19 + TypeScript, **Vite 7** (`vite.config.ts`), **Tailwind CSS 4** via
  `@tailwindcss/vite`. `apps/web/src/styles.css`.
- **State/data**: **TanStack Query v5** (`@tanstack/react-query`) for server state,
  **TanStack Virtual v3** for the tree. No Redux, no Zustand.
- **Routing**: hand-rolled, `apps/web/src/lib/router.ts` (98 lines) — `useRoute()`, `useNavigate()`,
  `nodeHref()`, `pathCrumbs()`. No react-router.
- **Tests**: Vitest + jsdom + Testing Library (`apps/web/test/`), Playwright for e2e (`apps/web/e2e/`).

### Component layout

```
src/
  main.tsx                    entry
  App.tsx                     the shell: header + two panes + palette; global ⌘K / `/` keydown
  components/
    AuthGate.tsx              sign-in gate; token paste + dev-mode door
    ConnectionBadge.tsx       socket status, surfaced not flattened
    state.tsx  toast.tsx  rollup.tsx
    tree/TreeView.tsx         the virtualised tree
    tree/TreeRowView.tsx      one row + drop zones
    node/NodePage.tsx         the node detail pane
    node/{EdgePanel,EventLog,FacetPanel}.tsx
    search/SearchPalette.tsx  the ⌘K palette
    admin/RegistryPage.tsx    workflows / node kinds / facet keys
  api/{queries,mutations,keys,cache}.ts
  state/{lattice.tsx,config.ts,expansion.ts}
  lib/{router,tree,errors,highlight,idempotency,live-plan,query-help,storage}.ts
```

### The tree UI

`components/tree/TreeView.tsx`. Three shaping properties, per its own header comment:
1. **Virtualised** — `useVirtualizer`, fixed `ROW_HEIGHT = 26`, `OVERSCAN = 12`. Fixed height so
   there is no measurement pass; a tree row is one line by design.
2. **One level at a time** — expanding fetches `tree(id, { depth: 1 })`, and each child carries its
   own `childCount` and `rollup`, so a collapsed branch still reports "12 done, 3 blocked".
   Nothing ever requests a subtree nobody is looking at.
3. **Keyboard-first** — arrows move/open, Enter navigates, single keys for create-child / rename /
   archive. Drag-and-drop reorder computes `sortKeyBetween()` from `@lattice/sdk`.

Expansion state is its own store (`state/expansion.ts`). Flattening logic in `lib/tree.ts`.
The tree is **always mounted** — the route only changes what sits beside it — so scroll position,
expansion, and loaded levels survive navigation.

### The ⌘K palette

`components/search/SearchPalette.tsx`. Opened by ⌘/Ctrl+K anywhere, or `/` when nothing else has the
keyboard (`App.tsx:24-46`). Design rules from its header comment:
- **It never waits.** `searchIndex.querySync(parsed.query, { limit: 60, includeArchived })` runs
  against the in-memory `LocalNodeProvider` on **every keystroke** — no debounce, no request, no
  `isLoading`. A debounce would be latency chosen deliberately.
- **A typo narrows, never blanks.** `parseQuery` drops the bad term, reports a source range, the
  palette underlines it in place and keeps the results on screen.
- **It says what it did not do.** Clauses the local index cannot evaluate are listed
  (`describeUnsupported`), and `facet:` gets an explicit "inheritance is not live" sentence
  (`lib/query-help.ts`).
- The memo depends on `corpusVersion` (a counter), not on `searchIndex` — the provider is mutable
  and never changes identity, so the counter is the only signal that the corpus moved. That is how
  an open palette reflects someone else's edit with no refetch.
- History in `localStorage`, 8 entries. Enter → `navigate(nodeHref(result.id))`.

### How the client talks to the API

**Not raw fetch, not tRPC.** Everything goes through **`@lattice/sdk`** (`LatticeClient`) — the
comment in `api/queries.ts:19-23` is emphatic: *"There is no `fetch` in this application: the SDK is
the contract, it decodes `Date` and `bigint` on arrival, and it turns a stale path into data rather
than an error."*

**There is a realtime layer.** `state/lattice.tsx` (`LatticeProvider`) is the single place the app
touches the outside world, and it owns:
- exactly **one** `LatticeClient`,
- exactly **one** WebSocket via `client.subscribe({ onEvent, onNodeDelta, onStatus })` — the SDK's
  `subscribe()` owns reconnect, resubscribe-from-`lastSeq`, and catch-up, so a second socket would
  run that logic twice against two cursors,
- exactly **one** `LocalNodeProvider` search index, kept current by `SnapshotSync` over
  `client.searchSnapshot()` / `client.searchDeltas()` plus the socket's `nodeDelta` frames.

`onEvent` frames drive cache invalidation through `planInvalidation()` (`lib/live-plan.ts`) →
`applyInvalidation()` (`state/lattice.tsx:198-244`), which maps an event to the narrowest set of
TanStack Query keys to invalidate (`roots`, `children`, `node`, `edges`, `facets`, `events`,
`containing`, or `all`).

Mutations (`api/mutations.ts`, 253 lines) are **optimistic with undo** and send `Idempotency-Key`
(`lib/idempotency.ts`); failures surface through `components/toast.tsx`.

API address resolution: `state/config.ts:11` — `?api=` (writes to localStorage) → localStorage →
`VITE_LATTICE_API` → `http://127.0.0.1:4000`. No Vite dev proxy; the browser calls cross-origin and
the server's CORS default is allow-all.

---

## 10. The MCP server

- **Entry**: `apps/mcp/src/index.ts`. **Assembly**: `apps/mcp/src/server.ts` (`createMcpServer`).
- SDK: `@modelcontextprotocol/sdk`, `McpServer` + `registerTool` / resources.
- **Transports**: `stdio` (default — what Claude Desktop/Code start) and `http`
  (Streamable HTTP, stateless, port 4100, `/mcp`), selected by `LATTICE_MCP_TRANSPORT`.
- **It calls `packages/core` directly** — a sibling of the HTTP server, not a client of it. No
  loopback through Fastify, no SDK, no second copy of any rule.
- In stdio mode the protocol owns stdout; every diagnostic goes to stderr and the `no-console` lint
  rule is doing real work. Start with `pnpm --silent`.

### Tools exposed (6)

| Tool | File:line | What |
| --- | --- | --- |
| `tree` | `tools/tree.ts:25` | Subtree outline: one indented line per node with kind, state, assignee, title |
| `node_get` | `tools/node.ts:26` | Full record for one node, including `ext` |
| `node_brief` | `tools/node.ts:56` | Everything needed to act on a node, in one call (`packages/core/src/brief.ts`) |
| `node_create` | `tools/node.ts:102` | Create a node under a parent (omit `parent` for a root) |
| `search` | `tools/search.ts:36` | The studio query language |
| `changelog` | `tools/changelog.ts:29` | Everything changed since a cursor, oldest first |

Resources: `resources/node.ts`, `resources/registry.ts`, `resources/query-reference.ts`
(scheme `lattice://`).

**`node_create` is the only write an agent can make.** `archiveNode`/`moveNode`/bulk `setState` are
deliberately absent — `server.ts:35-41` says the §8.5 human-confirmed proposal gate must live in the
**service layer keyed on the principal's kind**, so every adapter inherits it, rather than the MCP
server owning a bypassable prompt.

### How it authenticates today

`apps/mcp/src/auth.ts`, function `resolvePrincipal(db, config)`:
- Reads `LATTICE_MCP_TOKEN` (or `LATTICE_TOKEN`) from the environment.
- Calls the **shared** `verifyToken` from `packages/core/src/tokens.ts` — the same table, the same
  hash, the same expiry/revocation rules as the HTTP server. An operator mints one token type and
  revoking it closes both doors.
- Refuses to start on failure: stderr line + `process.exit(1)`.
- `LATTICE_AUTH_MODE=dev` skips the token and `ensurePrincipal({kind:'agent', handle: 'mcp-agent'})`,
  with a stderr warning.

**Authentication happens ONCE, at startup, not per tool call** (`auth.ts:20-25`) — an MCP session is
a process started with a credential in its environment, and there is no second identity to discover
mid-session. What *is* per-call is authorisation: every tool passes the principal to a service
method, and every service method calls `authorize()`. That is why `apps/mcp/src/search/engine.ts`
routes its corpus read through `service.readNodeCorpus(principal)` rather than reading the DB — so
`search` refuses a principal disabled mid-session.

---

## 11. The test setup

- **Framework**: **Vitest 3.2.7** everywhere (`vitest run`), `globals: true`.
  **Playwright 1.56** for `apps/web` e2e only.
- **6 suites**: `packages/{vcs,search,core}`, `apps/{server,mcp,web}`. `pnpm test` = `pnpm -r test`.

### How tests get a DB

**Real Postgres, always. There is no in-memory or SQLite substitute anywhere, including in tests** —
the parts most worth testing are ltree path rewriting, a three-column FK, and two triggers.

- One variable configures the workspace: **`TEST_DATABASE_URL`**. Each suite substitutes **its own
  database name** into it, because they run concurrently and each one drops what it points at:

  | Suite | Database | Per-suite override |
  | --- | --- | --- |
  | `packages/core` | `lattice_test` | `TEST_DATABASE_URL` |
  | `apps/server` | `lattice_api_test` | `API_TEST_DATABASE_URL` |
  | `apps/mcp` | `lattice_mcp_test` | `MCP_TEST_DATABASE_URL` |
  | `packages/search` | `lattice_search_test` | `SEARCH_TEST_DATABASE_URL` |
  | `apps/web` e2e | — | `WEB_E2E_DATABASE_URL` |

- **`globalSetup: ['./test/global-setup.ts']`** per suite: connects to `/postgres` as admin,
  `DROP DATABASE ... WITH (FORCE)`, `CREATE DATABASE`, then `migrate(pool)` — and **throws if zero
  migrations applied**. So the role needs `CREATEDB`.
- **`test/helpers/harness.ts`** per suite gives each test a `{ db, pool, service, nate, agent,
  reset(), close() }`. `reset()` `TRUNCATE ... CASCADE`s every table (`ALL_TABLES`, including the
  registry tables) and **replays `0002_core_registry.sql`** — because tests edit workflows (that is
  the point of D2) and a recategorisation must not leak into the next test.
  The raw `pool` is exposed because several tests assert *Postgres itself* rejects a write, and
  Drizzle replaces driver error messages with the failed SQL.
- **`fileParallelism: false`** in every DB-backed suite — files share one database, so truncation
  between tests would race. `testTimeout: 30s`, `hookTimeout: 120s`.
- `packages/vcs` and the pure parts of `packages/search` need no database.

### Running a single test file

```bash
export TEST_DATABASE_URL=postgres://lattice:lattice@127.0.0.1:5432/lattice_test
pnpm --filter @lattice/core   test test/authorize.test.ts     # verified: 5 passed
pnpm --filter @lattice/server test test/auth.test.ts
pnpm --filter @lattice/web    test test/search-palette.test.tsx
```

### Current pass count — verified in this container, exit 0, ~95s

| Suite | Files | Tests |
| --- | --- | --- |
| `packages/vcs` | 5 | **169** |
| `packages/search` | 6 | **156** |
| `packages/core` | 11 | **140** |
| `apps/server` | 9 | **99** |
| `apps/web` | 8 | **76** |
| `apps/mcp` | 8 | **49** |
| **Total** | **47** | **689** |

`pnpm typecheck` clean, `pnpm lint` clean. E2E (5 Playwright specs) not run here — needs a Chromium
download, and it **rewrites `docs/screenshots/*.png`**, dirtying the working tree by design.

Tests most relevant to M2:
- `packages/core/test/authorize.test.ts` — the deny-all sweep over every service method. **Extend
  this when you add chat methods.**
- `apps/server/test/auth.test.ts` (9), `apps/mcp/test/auth.test.ts` (6) — token/dev-mode behaviour.
- `packages/search/test/pg.test.ts` — `PgMessageProvider` against real messages
  (`test/helpers/pg-fixtures.ts` shows how message rows get inserted today).

---

## 12. Code conventions

**TypeScript throughout. ESM throughout.** No JS source files except `eslint.config.js`.

### Module style

- `"type": "module"` everywhere. `module: NodeNext`, `moduleResolution: NodeNext`.
- **Relative imports carry the `.js` extension** even in `.ts` source (`./context.js`,
  `../types.js`) — required by NodeNext. Get this wrong and it fails at runtime, not compile.
- Cross-package imports use the `@lattice/*` workspace names, linked with `workspace:*`.
- `verbatimModuleSyntax: true` + `isolatedModules: true`, so **type-only imports must be marked**.
  eslint enforces `@typescript-eslint/consistent-type-imports` with `fixStyle: 'inline-type-imports'`
  → `import { authorize, type OperationContext } from './context.js'`.
- Apps run from **source via `tsx`** (`tsx watch src/index.ts`). `pnpm build` runs `tsc` for
  `packages/*` only; apps have no build step and no container image.

### TypeScript strictness (`tsconfig.base.json`)

`strict: true`, plus `noUncheckedIndexedAccess`, `noImplicitOverride`,
`noFallthroughCasesInSwitch`, `useUnknownInCatchVariables`. Target/lib ES2023.
`noUncheckedIndexedAccess` is why you see `rows[0]!` and `words[0]!` — non-null assertions after an
index are idiomatic here, not sloppiness.

### Naming

- Files: `kebab-case.ts` (`sort-key.ts`, `message-provider.ts`, `snapshot-sync.ts`);
  React components `PascalCase.tsx`.
- Types/classes `PascalCase`; functions/vars `camelCase`; constants `SCREAMING_SNAKE`
  (`MAX_ALIAS_HOPS`, `DEFAULT_WEIGHTS`, `EVENT_KINDS`).
- **Domain objects are camelCase; SQL columns and event payloads are snake_case.**
  `rowToNode()` (`packages/core/src/context.ts:32-55`) is the single mapping point — the shapes are
  identical today deliberately, so that the day they diverge there is one place to change.
  Event payloads use snake_case keys (`from_path`, `descendants_rewritten`).
- Private class fields use `#name` (`this.#db`, `this.#authorizer`).
- Test-only exports go through an explicit `export const __internal = {...}` (see `nodes.ts:797`).

### Error handling

- `LatticeError` base + subclasses in `packages/core/src/errors.ts`, each carrying a
  `LatticeErrorCode` and a `details: Record<string, unknown>`. **Core throws domain errors and never
  knows about HTTP.** Adapters map codes to their own vocabulary (`apps/server/src/errors.ts` for
  HTTP, `apps/mcp/src/errors.ts` for MCP).
- Postgres error codes are matched structurally via `pgErrorCode(error)` + `PG_ERRCODE`
  (`packages/core/src/errors.ts`) — e.g. `uniqueViolation` → `ConflictError`. Custom SQLSTATEs
  `LT001` (blocks cycle) and `LT002` (state not in workflow) are raised by the triggers.
- Service-layer pre-checks exist to produce *readable* messages; the DB constraint is the *guarantee*.
  `createNode` pre-checks the sibling slug for a good message **and** catches the unique violation
  for the concurrent-create race (`nodes.ts:386-393`).
- Search parsing is the exception to throwing: `parseQuery` returns diagnostics
  (`parseQueryStrict` throws if you want that), because a parser that threw would turn a typo into
  an empty screen.

### Lint / format

- eslint flat config (`eslint.config.js`): recommended JS + typescript-eslint, `eqeqeq: always`,
  `no-console: warn` (allows `warn`/`error`; off for `scripts/`, `e2e/`, `*.config.ts`),
  unused-vars ignore pattern `^_`. `react-hooks/rules-of-hooks: error` + `exhaustive-deps: warn`
  for `apps/web` only.
- **The architectural rule is a lint rule**: `no-restricted-imports` on `packages/core/**/*.ts`.
- Prettier: 2 spaces, single quotes, semicolons, trailing commas `all`, **printWidth 100**, LF.

### How new modules are typically wired in

The house pattern, in dependency order:

1. **Schema first** — add Zod schemas + wire codecs in `packages/schema/src/<thing>.ts`,
   `export *` from `src/index.ts`.
2. **Migration** — new `packages/db/migrations/000N_name.sql` (never edit an applied one) **plus**
   the matching Drizzle table in `packages/db/src/schema.ts`.
3. **Domain operations** — `packages/core/src/<thing>.ts`. Functions take
   `(ctx: OperationContext, input)`, call `authorize(ctx, action, node)` **first**, use `ctx.exec`
   (never open their own transaction), and `appendEvent(exec, {actorId, nodeId, kind, payload})`
   in the same transaction as the write.
4. **Service method** — a method on `LatticeService` (`packages/core/src/service.ts`) that parses
   input with a Zod schema and wraps the operation in `this.transaction(principal, ...)`. Export
   from `packages/core/src/index.ts`.
5. **HTTP adapter** — `apps/server/src/routes/<thing>.ts` exporting `registerXRoutes(router)`,
   registered in `apps/server/src/app.ts:150-156`. Handlers stay 3-5 lines. OpenAPI comes free.
6. **SDK** — a method on `LatticeClient` (`packages/sdk/src/client.ts`), re-export types from
   `packages/sdk/src/index.ts`.
7. **MCP adapter** (if agents should reach it) — `apps/mcp/src/tools/<thing>.ts` exporting
   `registerXTool(server, deps)`, registered in `apps/mcp/src/server.ts`.
8. **Web** — a hook in `apps/web/src/api/queries.ts` or `mutations.ts` (+ a key in `api/keys.ts`),
   then components. If the change should arrive live, teach `lib/live-plan.ts` which query keys the
   new event kind invalidates.
9. **Tests** — extend `packages/core/test/authorize.test.ts`'s deny-all sweep, add a suite file.

Every module in this repo opens with a long doc-comment explaining *why*, and several name the exact
design-doc section (`§7.5`, `§8.5`). Match that register — the comments are load-bearing and several
of them warn future implementers away from specific mistakes (e.g. `server.ts:35-41` on proposals,
`search-seam.ts:29-33` on never adding a `LIKE '%q%'`).

---

## Appendix — the M2-relevant seams in one list

| What you need | Where it already is |
| --- | --- |
| Channel per node | `channel` table, auto-created in `packages/core/src/nodes.ts:395` |
| Message table + tsvector + trgm indexes | `0001_init.sql:341-379`, Drizzle at `schema.ts:265-289` |
| Message text extraction | `jsonb_block_text()` — `0001_init.sql:347`; its comment says narrow it |
| Message search provider | `packages/search/src/pg/message-provider.ts` — done and tested |
| `MessageDoc` shape | `packages/search/src/types.ts:58-82` |
| `message.posted` event kind | already in `EVENT_KINDS` (`packages/schema/src/event.ts:24`) |
| `post` permission action | already in `Action` (`packages/core/src/authorize.ts:34`), unused |
| The permission function to give teeth | `packages/core/src/authorize.ts:58` |
| Token scopes to start reading | `api_token.scope` (`0003_api_realtime.sql:29`) |
| `#path` mention parsing | `packages/vcs/src/references.ts` (pure) |
| `#path` → node resolution | `resolveNodeRef` / `resolvePath` (`packages/core/src/nodes.ts:84,119`) |
| Realtime fanout for new events | `NOTIFY` trigger + `EventBus` + `ws.ts` — new event kinds ride free |
| Deny-all test sweep to extend | `packages/core/test/authorize.test.ts:45-108` |
