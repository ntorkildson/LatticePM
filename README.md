# Lattice

Hierarchical task management for a small game studio, where every unit of work is also a place
you can talk in, and where humans and agents reach the system through the same surface.

The bet is that three questions get three mechanisms and no mechanism answers two:

- the **tree** carries _place_ — where the work lives,
- **facets** carry _aspect_ — what kind of thing it is, cutting across the tree,
- **edges** carry _dependency_ — what is waiting on what.

Boards, sprints, and epics feel rigid because each one fuses all three into a single container
you have to physically move work into. Decompose them and a sprint is a `milestone:` facet plus a
saved query, a board is a saved query with a `group_by`, and an epic is just a node with children.
None of those need a schema change, which matters when the container will be wrong within a month.

Persistence is one Postgres database. The API is the product: the web client, the CLI, the MCP
server, and future engine plugins are all clients of the same service layer.

## Status

**Milestone 1.** Every package below has code and a test suite. `apps/web` is in progress on
another branch; `packages/cli` and `plugins/*` are manifests and nothing else.

- `packages/schema` — the Zod vocabulary every layer shares: domain shapes, the wire shapes, and
  the codecs between them. `Date` and `bigint` are encoded in exactly one place, and the OpenAPI
  document is generated from these schemas rather than described beside them.
- `packages/db` — Drizzle schema, the SQL migration chain, and starter templates. ltree paths,
  the three-column facet foreign key, the `NOTIFY` trigger on `event`, and the `api_token` table.
- `packages/core` — the domain service. Nodes, channels, moves, aliases, states, facets, edges,
  events, the registry, templates, permissions, the §8.4 node brief, the node corpus a search
  index reads, and API-token minting and verification. No transport, enforced by eslint.
- `packages/search` — the query language and the search module: one parser, one AST,
  `LocalNodeProvider` over an in-memory corpus, `PgMessageProvider` over `tsvector` and
  `pg_trgm`, snapshot sync, and the ranking model with its score components.
- `packages/sdk` — the typed HTTP client, with reconnecting WebSocket subscriptions.
- `packages/vcs` — the version-control provider seam: path rules, commit linkage, and an
  in-memory provider, ahead of the Git and Perforce plugins.
- `apps/server` — Fastify. Every M1 route, the WebSocket with replay-from-cursor, bearer auth,
  idempotency keys, the generated OpenAPI document, and the node-corpus snapshot and delta feed.
- `apps/mcp` — the MCP server, over stdio and Streamable HTTP. `tree`, `node_get`, `node_brief`,
  `node_create`, `search`, `changelog`, plus the registry, node, and query-language resources. A
  sibling of `apps/server`, not a client of it: it calls `packages/core` directly, never HTTP.

Two rules hold the shape together and are worth stating on the way in. **`packages/core` imports
no transport**, enforced by an eslint rule rather than by discipline. **There is one search
module**: nothing outside `packages/search` parses a query or decides what matches, which is why
the search box, `GET /search`, and the MCP `search` tool cannot answer the same string
differently.

## Running it

Requires **Node 22** and **pnpm 10**.

```bash
pnpm install

docker compose up -d                # Postgres 16 on host port 5433
cp .env.example .env

export DATABASE_URL=postgres://lattice:lattice@127.0.0.1:5433/lattice
pnpm db:migrate
```

That gives you a migrated, **empty** database — no tree, no roots, no facet vocabulary. If you
want something to look at:

```bash
pnpm db:template --list
pnpm db:template game-studio --dry-run
pnpm db:template game-studio
```

Templates are optional data, not defaults. See [`packages/db/templates/README.md`](packages/db/templates/README.md).

### Tests

The suite runs against a real Postgres — there is no in-memory substitute, because the parts most
worth testing are ltree path rewriting, a three-column foreign key, and two triggers.

```bash
export TEST_DATABASE_URL=postgres://lattice:lattice@127.0.0.1:5433/lattice_test
pnpm test
```

The test database is dropped, recreated, and migrated on every run, so "migrations apply cleanly
to an empty Postgres" is re-checked continuously rather than assumed. Details and alternative
setups: [`packages/core/test/README.md`](packages/core/test/README.md).

### Everything else

```bash
pnpm typecheck        # tsc --noEmit across every package
pnpm lint             # eslint, including the core-imports-no-transport boundary rule
pnpm format           # prettier
```

## Layout

```
lattice/
├── apps/
│   ├── web/              # React + Vite client; talks only to packages/sdk
│   ├── server/           # Fastify: HTTP adapters, WebSocket, auth, OpenAPI
│   └── mcp/              # MCP tools and resources for agents; a sibling of server,
│                         # over packages/core directly — never through HTTP
├── packages/
│   ├── core/             # Domain services. No HTTP, no MCP, no Fastify imports.
│   ├── db/               # Drizzle schema, SQL migrations, starter templates
│   ├── schema/           # Zod types shared server/client; source of the OpenAPI spec
│   ├── search/           # The query language, the providers, and the ranking model
│   ├── vcs/              # Provider seam for commit linkage, ahead of the plugins
│   ├── sdk/              # Typed HTTP client used by web, cli, and integrations
│   └── cli/              # Scoped-token CLI; another thin adapter over the SDK
├── plugins/
│   ├── git/              # Post-M1: webhook ingest + path rules
│   └── perforce/         # Post-M1: trigger + polling ingest
└── docs/
    ├── taxonomy.md       # How to decide between a level and a facet
    └── workflows.md      # How states work, and how to define your own
```

**The rule that matters: `packages/core` imports no transport.** No Fastify, no MCP SDK, no
request or response objects, no WebSocket. It takes a principal and plain arguments and returns
plain data. This is enforced by an eslint rule in `eslint.config.js`, not by discipline, because
discipline erodes under deadline. When core cannot import transport, the only place to put
business logic is core, and every adapter is forced to stay a translation layer.

## The model in one page

A **node** is the only real object: a unit of work _and_ a place, addressed by a dot-namespaced
path (`Inventory.UI.IconSet`), identified by an immutable UUID.

`id` is identity, `path` is an address. Everything durable — edges, messages, events, aliases —
references `id`; only humans and URLs reference `path`. So a move is one `UPDATE` and never breaks
a link. Old paths keep working forever through `path_alias`.

Every node owns exactly one **channel**, created in the same transaction, with `channel.id =
node.id`. There is nothing to keep in sync and no such thing as an orphan channel. (Chat itself is
the next workstream; the table and the invariant exist now so they never have to be retrofitted.)

**Your taxonomy is yours.** Lattice ships no roots and seeds no tree. Multiple roots are normal,
depth is not capped, and no code anywhere assumes a particular branch exists. See
[`docs/taxonomy.md`](docs/taxonomy.md) for advice you are free to ignore.

**States are per-discipline.** A _workflow_ is a user-editable, ordered list of states, and an art
asset going `blockout → first_pass → final → approved` shares no state names with an engineering
task going `todo → in_progress → in_review → merged`. What they share is that every state maps to
exactly one of five fixed **categories** — `open`, `active`, `blocked`, `done`, `dropped` — which
is what makes `is:live` and subtree progress meaningful across disciplines. See
[`docs/workflows.md`](docs/workflows.md).

**Permissions are deliberately thin.** Everyone authenticated can read everything, and in M1 write
everything. All of that logic lives in exactly one function, `authorize()` in
`packages/core/src/authorize.ts`, and nothing else in the codebase is allowed to decide. The job
of that system, when it grows teeth, is to stop an agent from reorganising the art pipeline when
it was asked to fix an inventory bug — not to stop a colleague from reading a design doc.

## Design doc

The full v1 design is the source for everything above. Where this repo diverges from it, the
divergence is deliberate and documented in [`docs/decisions.md`](docs/decisions.md).
