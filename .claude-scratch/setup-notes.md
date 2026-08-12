# Lattice — verified local setup

Every command below was actually executed in this container on 2026-08-12 and worked.
Branch: `m2-chat-auth` (off `main` @ `bad78eb`).

## The short version (copy-paste)

```bash
# 1. Postgres 16 is preinstalled as a Debian cluster but starts DOWN.
pg_ctlcluster 16 main start
pg_isready -h 127.0.0.1 -p 5432          # -> accepting connections

# 2. Role + database (run once; already done on this box)
su postgres -c "psql -c \"CREATE ROLE lattice LOGIN PASSWORD 'lattice' CREATEDB SUPERUSER;\""
su postgres -c "psql -c \"CREATE DATABASE lattice OWNER lattice;\""

# 3. Deps
cd /workspace/latticepm && pnpm install

# 4. DATABASE_URL must be a shell `export`. There is NO dotenv in this repo;
#    copying .env.example to .env does nothing.
export DATABASE_URL=postgres://lattice:lattice@127.0.0.1:5432/lattice

# 5. Migrate + seed
pnpm db:migrate                      # applies 0001_init, 0002_core_registry, 0003_api_realtime
pnpm db:template game-studio         # 15 nodes, 5 facet keys, 24 facet values, 3 node kinds

# 6. Tests (separate variable, separate databases)
export TEST_DATABASE_URL=postgres://lattice:lattice@127.0.0.1:5432/lattice_test
pnpm test

# 7. API server (dev auth mode = no token needed)
export LATTICE_AUTH_MODE=dev
pnpm --filter @lattice/server dev     # http://127.0.0.1:4000

# 8. Web client (second terminal, repo root)
pnpm --filter @lattice/web dev        # http://127.0.0.1:5173
```

## Gotchas that cost time

- **Postgres is installed but not running.** `pg_ctlcluster 16 main start`, not `service postgresql start`
  necessarily. `pg_lsclusters` shows status. Docker is present but the compose path (port 5433) was
  not needed — a native cluster on 5432 works and is faster.
- **`DATABASE_URL` must be exported.** No `dotenv` dependency exists anywhere in the tree. Every script
  reads `process.env` directly. `.env.example` is a reference sheet, not a config file.
- **`TEST_DATABASE_URL` is a separate variable** and each suite substitutes its own DB name into it:
  `lattice_test` (core), `lattice_api_test` (server), `lattice_mcp_test` (mcp),
  `lattice_search_test` (search). Each suite **drops and recreates** its database on every run, so the
  role needs `CREATEDB`. Override an individual suite with `API_TEST_DATABASE_URL`,
  `MCP_TEST_DATABASE_URL`, `SEARCH_TEST_DATABASE_URL`.
- **The web client has no Vite dev proxy.** The browser calls the API cross-origin; server CORS
  default is allow-all. API address precedence (resolved at runtime in
  `apps/web/src/state/config.ts:11`): `?api=` in URL (and it *writes to localStorage*) →
  stored localStorage → `VITE_LATTICE_API` at build time → `http://127.0.0.1:4000`.
  Once you have used `?api=`, `VITE_LATTICE_API` is outranked for that browser forever.
- **In the UI, click "Continue without a token (dev mode)"** on the sign-in gate when the server runs
  with `LATTICE_AUTH_MODE=dev`.
- **MCP over stdio needs `pnpm --silent`** or pnpm's own banner corrupts the JSON-RPC stream.

## Verified results

```
pnpm test   ->  689 passed, exit 0, ~95s
  packages/vcs      169 passed (5 files)
  packages/search   156 passed (6 files)
  packages/core     140 passed (11 files)
  apps/server        99 passed (9 files)
  apps/web           76 passed (8 files)
  apps/mcp           49 passed (8 files)

pnpm typecheck  -> clean
pnpm lint       -> clean

curl http://127.0.0.1:4000/health  -> {"status":"ok","version":"0.1.0"}
curl http://127.0.0.1:4000/ready   -> {"status":"ok","version":"0.1.0","database":"up","eventSeq":"22"}
curl http://127.0.0.1:5173/        -> <title>Lattice</title>
```

## Running a single test file

```bash
export TEST_DATABASE_URL=postgres://lattice:lattice@127.0.0.1:5432/lattice_test
pnpm --filter @lattice/core test test/authorize.test.ts     # -> 5 passed
```

Suites are `vitest run`. `fileParallelism: false` in every DB-backed suite (one shared database per
suite, truncation between tests would otherwise race).

## Other useful commands

```bash
pnpm db:reset                                     # DROP SCHEMA public CASCADE + re-migrate. WIPES TOKENS.
pnpm db:template --list
pnpm db:template game-studio --dry-run
pnpm --filter @lattice/server token -- --handle nate --name laptop   # mints a lat_… token, shown once
pnpm --filter @lattice/server openapi                                # write the OpenAPI doc
pnpm --silent --filter @lattice/mcp start                            # MCP over stdio
pnpm build                                        # tsc for packages/*; apps run from source via tsx
```

E2E (not run here — needs a browser download):
```bash
pnpm --filter @lattice/web exec playwright install chromium
export WEB_E2E_DATABASE_URL=postgres://lattice:lattice@127.0.0.1:5432/lattice_web_e2e
pnpm --filter @lattice/web e2e     # 5 specs; REWRITES docs/screenshots/*.png
```
