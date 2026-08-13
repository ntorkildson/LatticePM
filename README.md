# Lattice

Lattice is hierarchical task management for a small game studio: one tree of work in one Postgres
database, where every unit of work is also a place you can talk in. The API is the product — the
web client, the MCP server for agents, and every future integration are clients of the same
service layer, so an agent cannot do anything a person cannot. This repository is Milestones 1
through 4: the schema, the domain service, the HTTP and WebSocket API, the search module, the
typed SDK, the web client, and the MCP server — plus real accounts, a permission policy with
teeth, a working conversation on every node, agents that hold attenuated credentials and ask
before doing anything irreversible, and cross-cutting views over the whole tree.

The bet is that three questions get three mechanisms and no mechanism answers two:

- the **tree** carries _place_ — where the work lives,
- **facets** carry _aspect_ — what kind of thing it is, cutting across the tree,
- **edges** carry _dependency_ — what is waiting on what.

Boards, sprints, and epics feel rigid because each one fuses all three into a single container
you have to physically move work into. Decompose them and a sprint is a `milestone:` facet plus a
saved query, a board is a saved query with a `group_by`, and an epic is just a node with children.
None of those need a schema change, which matters when the container will be wrong within a month.

That is now a claim the code has to answer for rather than an argument. A facet set on a node
applies to everything beneath it, so "all UI work" is a tag on three places rather than a fourth
branch; a saved query is a **lens**, which is a real node with a path and a channel, so the
cross-cutting concern has somewhere to be discussed; and `group_by` is a dropdown on it. No
schema changed to get any of that.

What each milestone does and does not deliver, criterion by criterion, is in
[`docs/milestone-1.md`](docs/milestone-1.md),
[`docs/milestone-2.md`](docs/milestone-2.md),
[`docs/milestone-3.md`](docs/milestone-3.md), and
[`docs/milestone-4.md`](docs/milestone-4.md).

Setting this up locally: the quickstart below is the short path. For a longer walkthrough —
verified command by command from a fresh clone, with the version pins, the Postgres alternatives,
and the places people get stuck — see [`docs/local-setup.md`](docs/local-setup.md).

## Prerequisites

- **Node 22 or newer** (`node -v`) — the repo is ESM throughout and runs TypeScript directly
  through `tsx`.
- **pnpm 10** (`corepack enable pnpm`, or see <https://pnpm.io/installation>). This is a pnpm
  workspace; npm and yarn will not resolve the `workspace:*` links.
- **Postgres 16**, with the `ltree` and `pg_trgm` extensions available. `docker compose up -d`
  below provides one; the migrations create the extensions themselves. Pointing at a Postgres you
  already have works too — the role only needs to own its database, since `ltree` and `pg_trgm`
  are trusted extensions from Postgres 13 on, plus `CREATEDB` if you want to run the test suites,
  which create and drop databases of their own.
- **Chromium for Playwright**, only if you want to run the end-to-end suite:
  `pnpm --filter @lattice/web exec playwright install chromium`.

There is no in-memory or SQLite substitute anywhere, including in the tests. The parts most worth
testing are ltree path rewriting, a three-column foreign key, and two triggers.

## Getting it running

```bash
pnpm install

docker compose up -d                # Postgres 16 on host port 5433

export DATABASE_URL=postgres://lattice:lattice@127.0.0.1:5433/lattice
pnpm db:migrate
```

Port 5433 so this never fights a system Postgres on 5432. If you would rather point at a Postgres
you already have, set `DATABASE_URL` to it and skip the compose step — nothing else assumes the
container.

Nothing here loads a `.env` file. There is no `dotenv` in this repo; every script and every app
reads `process.env` directly, so these variables have to be exported in the shell you run the
commands from. `.env.example` is a reference sheet for what exists and what it defaults to — copy
it into your shell profile, a `direnv` file, or your process manager, but copying it to `.env`
does nothing on its own.

That gives you a migrated and **empty** database: no tree, no roots, no facet vocabulary. That is
deliberate (`docs/decisions.md`, D1 — your taxonomy is yours), but it does mean there is nothing
to look at yet. To seed a sample studio:

```bash
pnpm db:template --list
pnpm db:template game-studio --dry-run   # prints the 15 nodes it would create
pnpm db:template game-studio
```

Templates are optional data, not defaults; nothing applies one for you and no code assumes one was
applied. See [`packages/db/templates/README.md`](packages/db/templates/README.md).

`pnpm db:reset` drops the schema and re-migrates, for when you want to start over. It drops
_everything_ in `public`, principals and API tokens included, so a token minted before a reset
comes back `401` afterwards and has to be reissued.

### The API server

```bash
export DATABASE_URL=postgres://lattice:lattice@127.0.0.1:5433/lattice
export LATTICE_CORS_ORIGINS=http://127.0.0.1:5173   # needed for the web client's session cookie

pnpm --filter @lattice/server dev     # watch mode, or `start` for a single run
```

On <http://127.0.0.1:4000>: `/health`, `/ready`, and `/auth/status` unauthenticated, `/docs` for a
browsable rendering of the OpenAPI document, `/openapi.json` for the document itself, and `/ws` for
the event socket. Everything else needs a credential, and there are two.

**A session**, which is what a person gets. Registration is invite-only _except_ for the first
account: while nobody has claimed the instance, `POST /auth/register` needs no invite and makes you
the admin. The session comes back as an httpOnly cookie and never in a response body; after that,
an admin mints `POST /invites` and the `lti_…` token is shown once. Roles are `admin`, `member`,
and `contractor` — everyone reads and posts everywhere, a contractor can only _change_ things
inside subtrees granted to them, and `admin` actions are the admin role's alone.

**A bearer token**, which is what a program gets, unchanged since M1:

```bash
pnpm --filter @lattice/server token -- --handle mcp-agent --kind agent --name mcp
```

Only the token's hash is stored, so it is shown exactly once, and it is valid at every route the
cookie is. For local poking, `LATTICE_AUTH_MODE=dev` treats unauthenticated requests as an admin
principal created on demand; it warns on every start and **refuses to start under
`NODE_ENV=production`**. Full route table, error mapping, idempotency, and realtime semantics:
[`apps/server/README.md`](apps/server/README.md).

### The web client

```bash
pnpm --filter @lattice/web dev
```

On <http://127.0.0.1:5173>. Sign in with a handle and a password; on a database nobody has
registered against, the screen says so and offers **"Create the first account"** instead. An API
token and the dev-mode door are both still there, under _Other ways in_ — and the dev button
appears only when the server actually reports `devMode`, rather than being offered and then
failing. The API address is resolved at runtime rather than baked into the bundle —
`?api=http://host:port` wins, then whatever was stored last, then `VITE_LATTICE_API`, then
`http://127.0.0.1:4000` — so one build can point at any server.
[`apps/web/README.md`](apps/web/README.md).

Three consequences worth knowing before you debug the wrong thing. `?api=` writes what it resolved
to `localStorage`, so once you have used it, `VITE_LATTICE_API` is outranked for that browser until
you clear the key or pass `?api=` again. There is no Vite dev proxy: the browser calls the API
cross-origin. And **that cross-origin call only carries the session cookie when the server sets
`LATTICE_CORS_ORIGINS` to the client's exact origin** — a wildcard is not allowed to grant
credentials, so the permissive default sends no `Access-Control-Allow-Credentials` and sign-in
appears to work right up until the next request comes back `401`.

### The MCP server

```bash
export DATABASE_URL=postgres://lattice:lattice@127.0.0.1:5433/lattice
pnpm --filter @lattice/server token -- --handle mcp-agent --kind agent --name mcp
export LATTICE_MCP_TOKEN=lat_...
pnpm --silent --filter @lattice/mcp start   # stdio, which is what MCP clients expect
```

`--silent` because in stdio mode the protocol owns stdout, and pnpm's own `> @lattice/mcp start`
banner goes there too. It is the difference between a clean JSON-RPC stream and two junk lines
ahead of the first frame, so keep the flag in whatever command you register with an MCP client.

`LATTICE_MCP_TRANSPORT=http` serves Streamable HTTP on <http://127.0.0.1:4100/mcp> instead, which
is the easier one to poke with `curl`. It calls `packages/core` directly — it is a sibling of the
HTTP server, not a client of it. Tools, resources, and how to register it with Claude Code or
Claude Desktop: [`apps/mcp/README.md`](apps/mcp/README.md).

## Tests

Everything runs against a real Postgres. Four suites each drop, create, and migrate their own
database on every run, so "the migrations apply cleanly to an empty Postgres" is re-proved
continuously rather than assumed.

```bash
export TEST_DATABASE_URL=postgres://lattice:lattice@127.0.0.1:5433/lattice_test
pnpm test              # 1,192 tests: vcs, search, core, server, mcp, web
```

One variable configures the whole workspace. Each suite substitutes its own database name into it
— `lattice_test`, `lattice_api_test`, `lattice_mcp_test`, `lattice_search_test` — because they run
concurrently and each one drops what it is pointed at. Override an individual suite with
`API_TEST_DATABASE_URL`, `MCP_TEST_DATABASE_URL`, or `SEARCH_TEST_DATABASE_URL`.

The end-to-end suite is separate, because it needs a browser:

```bash
pnpm --filter @lattice/web exec playwright install chromium    # once
export WEB_E2E_DATABASE_URL=postgres://lattice:lattice@127.0.0.1:5433/lattice_web_e2e
pnpm --filter @lattice/web e2e                                 # 25 tests
```

It starts its own API on port 4010 and serves a production build on 4173, both torn down with it.
The twenty-five specs are the Milestone 1 through 4 acceptance criteria driven through a real
Chromium — including first-run registration and sign-in, so the suite exercises the real door
rather than running with authentication off — plus the screenshots in `docs/screenshots/`, which
that run regenerates, so expect them in `git status` afterwards.

Individual suites: `pnpm --filter @lattice/core test`, `--filter @lattice/server test`, and so on.

### Everything else

```bash
pnpm typecheck        # tsc --noEmit across every package
pnpm lint             # eslint, including the core-imports-no-transport boundary
pnpm format:check     # prettier
pnpm build            # tsc for packages/*; the apps run from source through tsx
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
│   └── cli/              # Not built yet — a manifest and a README
├── plugins/
│   ├── git/              # Not built yet — post-M1 webhook ingest + path rules
│   └── perforce/         # Not built yet — post-M1 trigger + polling ingest
└── docs/
    ├── design-v1.md      # The original v1 design doc, with a note on what changed since
    ├── milestone-1.md    # What M1 delivers, what it does not, and the rough edges
    ├── milestone-2.md    # The same, for M2: accounts, permissions, and chat
    ├── milestone-3.md    # The same, for M3: scoped tokens, owner/PM, the proposal gate
    ├── milestone-4.md    # The same, for M4: facet inheritance and lenses
    ├── decisions.md      # Every divergence from the v1 design doc, and why
    ├── api.md            # The API and SDK layers' divergences; a client contract
    ├── taxonomy.md       # How to decide between a level and a facet
    ├── workflows.md      # How states work, and how to define your own
    └── screenshots/      # Generated by the end-to-end run, not staged by hand
```

Where the packages sit relative to each other:

```
schema  ← the shared Zod vocabulary; depends on zod alone, runs in a browser
  ├── search   ← the query language, the providers, the ranking model; no driver
  ├── db       ← Drizzle schema, SQL migrations, the pool
  ├── sdk      ← the typed HTTP client and the reconnecting socket
  ├── vcs      ← the commit-linkage provider seam
  └── core     ← the domain service, over db and search
        ├── apps/server   ← Fastify, WebSocket, OpenAPI
        └── apps/mcp      ← MCP tools and resources

apps/web depends on sdk, search, and schema — never on core, which pulls in
Drizzle and pg and could not run in a browser if it wanted to.
```

Two rules hold the shape together. **`packages/core` imports no transport** — no Fastify, no MCP
SDK, no request or response objects, no WebSocket. It takes a principal and plain arguments and
returns plain data. That is enforced by a `no-restricted-imports` rule in `eslint.config.js`, not
by discipline, because discipline erodes under deadline: when core cannot import transport, the
only place to put business logic is core, and every adapter is forced to stay a translation layer.
**There is one search module** — nothing outside `packages/search` parses a query or decides what
matches, which is why the search box, `GET /search`, and the MCP `search` tool cannot answer the
same string differently.

## The model in one page

A **node** is the only real object: a unit of work _and_ a place, addressed by a dot-namespaced
path (`Inventory.UI.IconSet`), identified by an immutable UUID.

`id` is identity, `path` is an address. Everything durable — edges, messages, events, aliases —
references `id`; only humans and URLs reference `path`. So a move is one `UPDATE` and never breaks
a link. Old paths keep working forever through `path_alias`.

Every node owns exactly one **channel**, created in the same transaction, with `channel.id =
node.id`. There is nothing to keep in sync and no such thing as an orphan channel.

**Facets flow down the tree.** A facet set on `Game.Inventory.UI` applies to `IconSet` and
`GridLayout` without re-tagging them, and a node that genuinely does not carry it negates it
explicitly rather than the tag being quietly absent — which takes the whole subtree with it.
Resolution is a database trigger, not application code, so the effective set is one indexed column
that `facet:` search, the browser's index, and the facet panel all read. They cannot disagree
about what a facet means.

**A lens is a saved query that is a node.** `lens.id = node.id`, so it has a path, a channel, an
inbox, and a place in the tree, and "all UI work" gets a conversation instead of being a filtered
list with no comment box. Its page leads with counts by state category over the whole match set —
because a cross-cutting view is opened to find out how much and how stuck — and `group_by` turns
the same answer into headings. `lens:Lens.UI` is a term in the query language, expanded when it
runs, so a lens built on another lens keeps following it.

**Your taxonomy is yours.** Lattice ships no roots and seeds no tree. Multiple roots are normal,
depth is not capped, and no code anywhere assumes a particular branch exists. See
[`docs/taxonomy.md`](docs/taxonomy.md) for advice you are free to ignore.

**States are per-discipline.** A _workflow_ is a user-editable, ordered list of states, and an art
asset going `blockout → first_pass → final → approved` shares no state names with an engineering
task going `todo → in_progress → in_review → merged`. What they share is that every state maps to
exactly one of five fixed **categories** — `open`, `active`, `blocked`, `done`, `dropped` — which
is what makes `is:live` and subtree progress meaningful across disciplines. See
[`docs/workflows.md`](docs/workflows.md).

**Permissions are deliberately thin.** Everyone authenticated reads everything, everywhere, and
that is not a gap to be closed — read is unrestricted by design, so nothing anywhere makes what you
can see depend on which credential you presented. Writes are the part with teeth: three roles, a
contractor's changes confined to subtrees granted to them, a token that can be narrowed to reach
less than its holder does, and six destructive operations that become a proposal when an agent asks
for them and wait for a human. All of that logic lives in exactly one function, `authorize()` in
`packages/core/src/authorize.ts`, and nothing else in the codebase is allowed to decide. The job it
was built for is stopping an agent from reorganising the art pipeline when it was asked to fix an
inventory bug — not stopping a colleague from reading a design doc.

## Design doc

The full v1 design is the source for everything above and is checked in as
[`docs/design-v1.md`](docs/design-v1.md) — the original document, unedited, with a note at the top
listing the three decisions taken after it was written that the code follows instead. Where this
repo diverges from it, the divergence is deliberate and documented in
[`docs/decisions.md`](docs/decisions.md).
