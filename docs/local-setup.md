# Lattice — local setup

Verified end to end from a fresh clone: first on 2026-08-11 for M1, and re-run against a database
created from nothing on 2026-08-12 for M2 (auth and chat). Every command below was actually run.
The one exception is marked **UNVERIFIED**.

Target: macOS or Linux. Roughly 10 minutes.

**If you have done this before, the two things M2 changed are:** the server no longer needs a
token to be useful — the first `POST /auth/register` on an unclaimed instance needs no invite and
makes you the admin (§6) — and a cross-origin web client now needs `LATTICE_CORS_ORIGINS` set or
the session cookie is silently dropped (§7).

---

## 0. Prerequisites — the exact versions

| What          | Requirement                     | Where it is written                        |
| ------------- | ------------------------------- | ------------------------------------------ |
| Node          | `>=22` (verified on v22.22.2)   | `package.json` → `engines.node`             |
| pnpm          | `10.33.0`                       | `package.json` → `packageManager`           |
| Postgres      | 16 (`postgres:16-alpine`)       | `docker-compose.yml` → `image`              |
| Host DB port  | `5433` → container `5432`       | `docker-compose.yml` → `ports`              |
| DB extensions | `ltree`, `pg_trgm`              | created by `packages/db/migrations/0001_init.sql`, not by compose |

There is **no `.nvmrc`** and no `.npmrc`, so nothing enforces the Node version at install
time — `engines` is advisory. Check it yourself:

```bash
node -v          # must print v22.x or newer
corepack enable pnpm && pnpm -v   # must print 10.33.0
```

**Other Postgres major versions:** nothing in the code checks the server version. The migrations
use `gen_random_uuid()` (PG 13+), `jsonb_path_query` (PG 12+), and generated columns (PG 12+), and
contain no 15- or 16-only syntax, so they will apply on PG 13 through 18 given `ltree` and
`pg_trgm`. The version pin that actually bites is the Docker volume: `lattice-pgdata` is
initialised by PG 16, and if you later edit the image tag to another major, Postgres refuses to
start on that volume ("database files are incompatible with server"). Delete the volume, don't
fight it.

---

## 1. Clone

```bash
git clone /path/to/lattice-m1.bundle lattice
cd lattice
git checkout m1-foundation
```

> The clone lands on `m1-foundation` already — no detached HEAD, `git status` says "up to date
> with 'origin/m1-foundation'". The checkout is a no-op. `origin` is the bundle file and cannot be
> pushed to; the other five branches (`m1-api`, `m1-mcp`, `m1-search`, `m1-vcs`, `m1-web`) arrive
> as remote-tracking refs only — `git checkout -b m1-web origin/m1-web` to get one.

---

## 2. Install

```bash
pnpm install
```

> 13 workspace projects, 540 packages. Takes seconds on a warm pnpm store, a couple of minutes
> cold. npm and yarn will not work — the packages link with `workspace:*`.

---

## 3. Postgres — pick one path

### 3a. Docker Compose (the documented default) — **UNVERIFIED**

```bash
docker compose up -d                 # Postgres 16 on host port 5433
export DATABASE_URL=postgres://lattice:lattice@127.0.0.1:5433/lattice
```

> **I could not run this.** No Docker daemon in the container I tested from
> (`failed to connect to the docker API at unix:///var/run/docker.sock`). What I *did* verify is
> that `docker compose config` parses the file cleanly and resolves to `postgres:16-alpine`,
> `POSTGRES_USER/PASSWORD/DB=lattice`, published port `5433`. The compose project name comes from
> your directory name, so the volume is `<dirname>_lattice-pgdata` — clone into a different
> directory name and you get a fresh, empty database.

### 3b. A Postgres you already have (this is the path I executed)

Create the role and database once, then point at it. Any port; use your own.

```bash
psql -U postgres -c "CREATE ROLE lattice LOGIN PASSWORD 'lattice' CREATEDB;"
psql -U postgres -c "CREATE DATABASE lattice OWNER lattice;"
export DATABASE_URL=postgres://lattice:lattice@127.0.0.1:5432/lattice
```

> I ran these two statements as the `postgres` superuser (via `su postgres -c psql`, since my
> shell was root); `psql -U postgres` is the same thing on a normal machine. Everything from
> step 4 on ran as the `lattice` role over TCP on 5432.

> `CREATEDB` is not optional if you ever want to run `pnpm test` — the suites drop and create four
> databases of their own. Superuser is **not** needed: `ltree` and `pg_trgm` are trusted
> extensions in PG 13+, so the database owner can create them. I verified this with a plain
> `LOGIN CREATEDB` role and the migrations applied fine.

Confirm the extensions exist on the server before going further:

```bash
psql "$DATABASE_URL" -c "select name from pg_available_extensions where name in ('ltree','pg_trgm');"
```

```
  name
---------
 ltree
 pg_trgm
(2 rows)
```

---

## 4. Migrate

```bash
pnpm db:migrate
```

```
applied 0001_init.sql
applied 0002_core_registry.sql
applied 0003_api_realtime.sql
applied 0004_auth.sql
applied 0005_chat.sql
applied 5 migration(s)
```

> `0004_auth.sql` and `0005_chat.sql` are M2. `0004` adds `principal.role`, `instance_claim`,
> `principal_credential`, `session`, `invite`, and `path_grant`; `0005` adds `message_reference`,
> `channel_read`, and the `channel.digest_descendants` flag, and rebuilds the message search
> index. Both apply cleanly on a database that is already at `0003` — re-running `pnpm db:migrate`
> on an M1 database applies exactly those two and prints `applied 2 migration(s)`.

> **`DATABASE_URL` must be exported in your shell. Copying `.env.example` to `.env` does nothing.**
> There is no `dotenv` anywhere in this repo — no dependency, no lockfile entry, no loader. Every
> script and app reads `process.env` directly. With a `.env` file sitting right there,
> `pnpm db:migrate` still fails with `DATABASE_URL is not set. See .env.example.` Treat
> `.env.example` as a reference sheet, not a config file.

---

## 5. Seed the sample tree (optional but do it — the DB is empty otherwise)

```bash
pnpm db:template --list
pnpm db:template game-studio --dry-run
pnpm db:template game-studio
```

```
workflows created:   audio-asset
node kinds created:  art-asset, audio-asset, epic
facet keys created:  discipline, platform, milestone, system, risk
facet values added:  24
nodes created:       15
```

> Without this you get a migrated, completely empty database — no roots, no facets — and the web
> UI shows an empty tree, which looks broken but isn't.

---

## 6. Start the API, and claim the instance

```bash
export DATABASE_URL=postgres://lattice:lattice@127.0.0.1:5432/lattice
export LATTICE_CORS_ORIGINS=http://127.0.0.1:5173     # needed in §7; harmless now
pnpm --filter @lattice/server dev                     # default LATTICE_AUTH_MODE=token
```

```
{"level":30,...,"msg":"Server listening at http://127.0.0.1:4000"}
```

**Then make yourself an account.** Registration is invite-only *except* for the very first
account: while nobody has claimed the instance, `POST /auth/register` needs no invite token and
the account it creates is the admin. This is the honest path and it is no longer than the dev one.

```bash
curl -s http://127.0.0.1:4000/auth/status
# {"instanceClaimed":false,"devMode":false}

curl -s -c jar.txt -X POST http://127.0.0.1:4000/auth/register \
  -H 'content-type: application/json' \
  -d '{"handle":"nate","displayName":"Nate","password":"correct-horse-battery"}'
```

```
{"principal":{"id":"302ebefe-...","kind":"human","handle":"nate","displayName":"Nate",
 "role":"admin","createdAt":"2026-08-12T09:35:00.882Z","disabledAt":null},
 "claimedInstance":true,"eventSeq":"23"}
```

> The session token comes back as an httpOnly `Set-Cookie: lattice_session=lts_…` and **never in
> the body** — `curl -c jar.txt` is how you keep it. `claimedInstance: true` means you were first.
> Passwords are at least 12 characters and there are no composition rules; they are stored as
> scrypt with a per-account salt. From here on, everybody else needs an invite you mint:
>
> ```bash
> curl -s -b jar.txt -X POST http://127.0.0.1:4000/invites \
>   -H 'content-type: application/json' -d '{"role":"contractor","handleHint":"dana"}'
> # {"invite":{...,"role":"contractor",...},"token":"lti_…","eventSeq":"24"}
> ```
>
> That `lti_…` is shown **once** and stored only as a hash. Hand it over out of band; there is no
> mail delivery. The recipient passes it as `inviteToken` to `POST /auth/register`, and the role
> is the one you chose, not one they ask for.

Three roles, and the only one that is restricted is `contractor`: admins and members read, write,
post, and assign everywhere (only an admin gets `admin` actions — the registry, invites, roles,
grants), while a contractor reads and posts everywhere and can only **change** things inside a
subtree you grant them:

```bash
curl -s -b jar.txt -X POST http://127.0.0.1:4000/grants \
  -H 'content-type: application/json' \
  -d '{"principalId":"<dana-id>","node":{"path":"Game.Audio"},"actions":["write"]}'
```

### The dev hatch, if you want it

```bash
LATTICE_AUTH_MODE=dev pnpm --filter @lattice/server dev
```

```
{"level":40,...,"msg":"LATTICE_AUTH_MODE=dev: every unauthenticated request runs as 'dev', which is an ADMIN — ..."}
```

> Every unauthenticated request runs as a principal named `dev`, created on demand **as an
> admin** — no token to mint, no password to type. It is a shortcut past authentication, not past
> attribution: writes are still recorded against that principal in the event log. The server
> **refuses to start** in this mode under `NODE_ENV=production`. You should not need it now that
> registration exists; it stays because `apps/mcp` and the web client both have a matching door
> and removing one of three would be worse than keeping all three honest.

The bearer-token path, unchanged since M1 and still how a script or an agent authenticates:

```bash
pnpm --filter @lattice/server token -- --handle nate --name laptop
# principal : nate (human) 7c831f35-...
# token     : lat_iQZao45i0mURMXtI8y2776nlwxIMVNJFZuFc2M-0Kqg
pnpm --filter @lattice/server dev     # default LATTICE_AUTH_MODE=token
```

> Shown once, only the hash is stored. The `--` separator is optional — `pnpm --filter
> @lattice/server token --handle nate --name laptop` works identically. Add `--kind agent` for an
> agent principal (undocumented in the README, but the script supports `human|agent|service`).

Verify:

```bash
curl -s http://127.0.0.1:4000/health
curl -s http://127.0.0.1:4000/ready
```

```
{"status":"ok","version":"0.1.0"}
{"status":"ok","version":"0.1.0","database":"up","eventSeq":"22"}
```

`/health`, `/ready`, and `/auth/status` are the only reads that need no credential (plus
`/auth/register` and `/auth/login`, which produce one). Everything else is `401` without one, and
the server refuses at startup to register any other route as public.

```bash
curl -s "http://127.0.0.1:4000/nodes?limit=2"
# {"error":{"code":"unauthenticated","message":"no credential: sign in for a session cookie, or send `Authorization: Bearer <token>`",...}}

curl -s -b jar.txt "http://127.0.0.1:4000/nodes?limit=2" | head -c 120
# {"nodes":[{"id":"447bb2ae-...","parentId":null,"path":"Game","slug":"Game","title":"Game",...
```

The session cookie from §6 and an `Authorization: Bearer lat_…` token are both valid at every
route; the header wins when you send both. With `LATTICE_AUTH_MODE=dev` the unauthenticated call
succeeds too. Also live: `/docs` (200, `text/html`), `/openapi.json`, `/ws` — and `/ws` now
accepts the session cookie, so a signed-in browser no longer needs `?token=`.

Chat, end to end, with the cookie from §6:

```bash
curl -s -b jar.txt -X POST http://127.0.0.1:4000/messages \
  -H 'content-type: application/json' \
  -d '{"channel":{"path":"Game.Combat.HUD"},
       "body":[{"type":"text","spans":[{"text":"blocked on #Game.Inventory.UI"}]}]}'
# {"message":{...},"references":[{...,"refText":"#Game.Inventory.UI","target":{"path":"Game.Inventory.UI",...}}],
#  "unresolvedReferences":[],"eventSeq":"24"}

curl -s -b jar.txt -G --data-urlencode 'q=blocked' http://127.0.0.1:4000/search | head -c 160
# {"results":[{"kind":"message","path":"Game.Combat.HUD","score":...,"snippet":"blocked on #Game.Inventory.UI"}],...
```

> A `#path` that names no node is **not** an error: it comes back in `unresolvedReferences` and is
> stored as plain text, so a mention typo is visible in the composer rather than on the next page
> load.

---

## 7. Start the web client

In a second terminal, from the repo root:

```bash
pnpm --filter @lattice/web dev
```

```
  VITE v7.3.6  ready in 1430 ms
  ➜  Local:   http://localhost:5173/
```

```bash
curl -s http://127.0.0.1:5173/ | grep '<title>'
# <title>Lattice</title>
```

Open <http://127.0.0.1:5173>. On a database nobody has registered against yet, the sign-in screen
says so and offers **"Create the first account"** — the first account claims the instance, needs no
invite, and becomes its admin. Everybody after that registers with an invite token an admin issues
(`POST /invites`). If the server is running with `LATTICE_AUTH_MODE=dev`, an extra
**"Continue without signing in (dev mode)"** button appears under *Other ways in*; it is only ever
offered when `GET /auth/status` reports `devMode: true`, so the button being absent means the
server is not in dev mode. A `lat_...` API token goes in the same disclosure.

> ### `LATTICE_CORS_ORIGINS` is required for the session cookie
>
> **Set `LATTICE_CORS_ORIGINS=http://127.0.0.1:5173` on the API server**, or the web client will
> silently fall back to bearer-token behaviour and never hold a session:
>
> ```bash
> export LATTICE_CORS_ORIGINS=http://127.0.0.1:5173
> pnpm --filter @lattice/server dev
> ```
>
> M2 moved sign-in to an httpOnly `lattice_session` cookie, and a cross-origin request only carries
> a cookie when the server answers with `Access-Control-Allow-Credentials: true` **and** names the
> exact origin in `Access-Control-Allow-Origin`. The wildcard is not allowed to do both — that is a
> browser rule, not a Lattice one — so M2 flipped the default: `credentials: true` is sent **only**
> when `LATTICE_CORS_ORIGINS` is an explicit allowlist. Without it the API still answers, the app
> still loads, and sign-in appears to work right up until the next request comes back `401`. It is
> a comma-separated list, so several origins are fine:
> `LATTICE_CORS_ORIGINS=http://127.0.0.1:5173,http://localhost:5173`.
>
> Note `127.0.0.1` and `localhost` are **different origins** to a browser. Open the app at whichever
> one you put in the list.

> **How the client finds the API — this is the thing people get wrong.** There is **no Vite dev
> proxy**. The browser calls the API cross-origin. The env var is **`VITE_LATTICE_API`**, but it is
> *third* in the precedence chain, which is resolved at runtime in `apps/web/src/state/config.ts`:
>
> 1. `?api=http://host:port` in the URL — and it is **written to `localStorage`**
> 2. whatever was stored in `localStorage` last
> 3. `VITE_LATTICE_API` at build time
> 4. `http://127.0.0.1:4000`
>
> So once you have visited with `?api=`, setting `VITE_LATTICE_API` will appear to do nothing
> forever. Clear the site's `localStorage`, or just override with `?api=` again.
> `VITE_LATTICE_API` is also **not** in `.env.example`.

Verified cross-origin, exactly as the browser does it:

```bash
curl -si -X OPTIONS http://127.0.0.1:4000/nodes \
  -H "Origin: http://127.0.0.1:5173" \
  -H "Access-Control-Request-Method: GET" \
  -H "Access-Control-Request-Headers: authorization" | head -6
```

```
HTTP/1.1 204 No Content
vary: Origin
access-control-allow-origin: http://127.0.0.1:5173
access-control-expose-headers: location, lattice-node-id, idempotency-replay
access-control-allow-methods: GET, POST, PATCH, PUT, DELETE, OPTIONS
access-control-allow-headers: authorization, content-type, idempotency-key, accept
```

---

## 8. The MCP server (stdio)

```bash
export DATABASE_URL=postgres://lattice:lattice@127.0.0.1:5432/lattice
pnpm --filter @lattice/server token -- --handle mcp-agent --kind agent --name mcp
export LATTICE_MCP_TOKEN=lat_...
pnpm --silent --filter @lattice/mcp start
```

> **Use `--silent`.** Without it, pnpm prints its own two-line `> @lattice/mcp@0.1.0 start` banner
> **to stdout**, which is the JSON-RPC channel. I confirmed both: plain `pnpm --filter ... start`
> puts non-JSON lines on stdout; `pnpm --silent --filter ... start` emits exactly the JSON-RPC
> frames and nothing else. Use `--silent` in your `claude mcp add` / `claude_desktop_config.json`
> command too.
>
> `LATTICE_AUTH_MODE=dev` works here as well, and skips the token entirely.

A one-shot handshake to prove it lists tools:

```bash
{ printf '%s\n' '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"probe","version":"0"}}}'
  sleep 3
  printf '%s\n' '{"jsonrpc":"2.0","method":"notifications/initialized"}'
  printf '%s\n' '{"jsonrpc":"2.0","id":2,"method":"tools/list"}'
  sleep 3
} | pnpm --silent --filter @lattice/mcp start
```

stderr:

```
[lattice-mcp] acting as agent 'mcp-agent' (mcp-agent)
[lattice-mcp] listening on stdio
```

stdout (two JSON lines; tools extracted):

```
tools (6):
  tree        — Outline of a subtree: one indented line per node with kind, state, assignee, title
  node_get    — The full record for one node, including `ext` fields
  node_brief  — Everything needed to act on a node, in one call
  node_create — Create a node under a parent (omit `parent` to create a root)
  search      — Find nodes with the studio query language
  changelog   — Everything that changed since a cursor, oldest first
```

---

## 9. Tests (optional)

```bash
export TEST_DATABASE_URL=postgres://lattice:lattice@127.0.0.1:5432/lattice_test
pnpm test
```

Result after M2: **904 tests passed**, exit 0, in about 90 seconds
(vcs 175, search 156, core 240, server 134, mcp 49, web 150; it was 689 at the end of M1). The
role in `TEST_DATABASE_URL` needs `CREATEDB` — each suite drops and recreates its own database
(`lattice_test`, `lattice_api_test`, `lattice_mcp_test`, `lattice_search_test`).

### The browser suite is a separate command

`pnpm test` does **not** run Playwright. The end-to-end specs need a Chromium download and two
servers, so they have their own command:

```bash
pnpm --filter @lattice/web exec playwright install chromium    # once
export WEB_E2E_DATABASE_URL=postgres://lattice:lattice@127.0.0.1:5432/lattice_web_e2e
pnpm --filter @lattice/web e2e
```

Result: **10 specs passed** — 4 M1 acceptance criteria, 5 M2 ones (first-run registration and
sign-in, posting with a `#path`, the mention arriving on the node it named, promoting a Decision,
and the descendant digest), and the screenshot capture. It starts its own API on `:4010` and its
own `vite preview` on `:4173`, creates and migrates `lattice_web_e2e` itself, and — since M2 —
runs the API in `token` mode and signs in through the real form rather than with authentication
off.

> **It rewrites `docs/screenshots/*.png`,** which are committed deliverables. `git status` will
> show two modified files afterwards.

---

## 10. Starting over

```bash
pnpm db:reset
```

> **This wipes your accounts as well as your tokens.** `db:reset` drops the whole `public` schema,
> which includes `principal`, `api_token`, `principal_credential`, `session`, `invite`,
> `path_grant`, and `instance_claim`. After a reset the instance is unclaimed again, so the next
> `POST /auth/register` needs no invite and makes a new admin — which is the fastest way back to a
> working setup. Re-run `pnpm db:template game-studio` too. A server left running survives it —
> `/ready` stays `"database":"up"` with `eventSeq: null`.

---

## Every environment variable

Nothing here reads a `.env` file — there is no `dotenv` dependency anywhere in the tree. Export
these in your shell, direnv, or process manager. `.env.example` is a reference sheet.

| Variable | Who reads it | Default | Notes |
| --- | --- | --- | --- |
| `DATABASE_URL` | migrations, templates, server, MCP | none — **required** | Must be exported; a `.env` file does nothing. |
| `TEST_DATABASE_URL` | `pnpm test` | none | Each suite substitutes its own database name. Role needs `CREATEDB`. |
| `WEB_E2E_DATABASE_URL` | `pnpm --filter @lattice/web e2e` | `…/lattice_web_e2e` | Created and migrated by the suite itself. |
| `HOST` / `PORT` | server | `127.0.0.1` / `4000` | |
| `LATTICE_AUTH_MODE` | server, MCP | `token` | `token` requires a credential on every route. `dev` runs unauthenticated requests as an **admin** and is **refused under `NODE_ENV=production`**. |
| `LATTICE_DEV_PRINCIPAL` | server | `dev` | Handle of the principal `dev` mode runs as. |
| **`LATTICE_CORS_ORIGINS`** | server | unset (allow every origin, **no credentials**) | **M2, and the one that silently breaks sign-in.** Comma-separated allowlist. `Access-Control-Allow-Credentials: true` is sent *only* when this is set, so a cross-origin browser client cannot hold the session cookie without it. See §7. |
| `LATTICE_STATEMENT_TIMEOUT_MS` | server | `30000` | |
| `LOG_LEVEL` / `LATTICE_VERSION` | server | `info` / `0.1.0` | |
| `LATTICE_MCP_TOKEN` | MCP | none | A `lat_…` bearer token. Unchanged by M2. |
| `LATTICE_MCP_TRANSPORT` | MCP | `stdio` | Or `http`. |
| `VITE_LATTICE_API` | web, at build time | `http://127.0.0.1:4000` | Outranked at runtime by `?api=` and by `localStorage`. See §7. |
| `NODE_ENV` | server, MCP | unset | `production` makes `LATTICE_AUTH_MODE=dev` a fatal startup error. |

There is no variable for a session secret, a cookie signing key, or a password pepper, and that is
deliberate: the session cookie carries an opaque random secret that is looked up by sha256 hash,
so there is no key to manage and nothing to rotate.

## Cheat sheet

| | |
| --- | --- |
| API | http://127.0.0.1:4000 — `/health`, `/ready`, `/docs`, `/openapi.json`, `/ws` |
| Web | http://127.0.0.1:5173 |
| MCP (http transport) | `LATTICE_MCP_TRANSPORT=http` → http://127.0.0.1:4100/mcp (documented, not verified by me — I only ran stdio) |
| Client → API env var | `VITE_LATTICE_API` (beaten by `?api=` and by `localStorage`) |
| Session cookie cross-origin | `LATTICE_CORS_ORIGINS=http://127.0.0.1:5173` on the server — **required**, or the browser drops the cookie |
| First account | `POST /auth/register` with no invite on an unclaimed instance → admin. The sign-in screen says so. |
| Everybody after that | An admin mints `POST /invites`; the `lti_…` token is shown once. |
| A contractor's write access | `POST /grants` over a subtree. Reading and posting are never restricted. |
| Skip auth | `LATTICE_AUTH_MODE=dev` on the server + the dev-mode door in the UI (shown only when the server reports it) |
| Unit + integration tests | `pnpm test` → 904 |
| Browser tests | `pnpm --filter @lattice/web e2e` → 10 specs (separate command; rewrites `docs/screenshots`) |
