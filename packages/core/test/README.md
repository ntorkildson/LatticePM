# Running the core tests

These are integration tests against a **real Postgres 16**. There is no in-memory substitute and
there deliberately isn't one: the parts most worth testing are an `ltree` subtree rewrite, a
three-column foreign key, and two triggers. A fake would test the fake.

## Setup

```bash
# from the repo root
docker compose up -d
export TEST_DATABASE_URL=postgres://lattice:lattice@127.0.0.1:5433/lattice_test
pnpm --filter @lattice/core test
```

`TEST_DATABASE_URL` defaults to `postgres://postgres:postgres@127.0.0.1:5432/lattice_test`, which
is what a system-installed Postgres gives you (`apt install postgresql-16`, then
`ALTER USER postgres PASSWORD 'postgres'`). The docker-compose service publishes on **5433** so it
never fights a system Postgres on 5432, which is why that path needs the variable set.

Whatever you point it at needs the `ltree` and `pg_trgm` extensions available, and the connecting
role needs `CREATEDB` plus the right to `CREATE EXTENSION` — a superuser, or the `postgres`
superuser inside the compose container.

The named database is **dropped and recreated on every run**. Point it somewhere disposable.

## How isolation works

- **Global setup** (`test/global-setup.ts`) drops the test database, recreates it, and migrates.
  So every run re-proves that migrations apply cleanly from empty; if that ever stops being true,
  the suite fails at startup rather than months later on a fresh deploy.
- **`beforeEach`** truncates every table, including the registry, then re-applies migration
  `0002_core_registry.sql`. Registry rows are truncated too because tests _edit workflows_ — that
  is what D2 is for — and a test that recategorises `in_review` must not leak that into the next.
- **`fileParallelism: false`**, since all files share one database.

## What each file covers

| File                | Covers                                                                     |
| ------------------- | -------------------------------------------------------------------------- |
| `units.test.ts`     | Path arithmetic, slug rules, fractional sort keys. No database.            |
| `schema.test.ts`    | Extensions, the ltree column, every index the doc names, migration guards. |
| `nodes.test.ts`     | Create, atomic node+channel+event, duplicate slugs, roots, archive.        |
| `move.test.ts`      | Deep moves, alias resolution, cycles, and randomised move sequences.       |
| `state.test.ts`     | Workflows, the state/category invariant, transitions, subtree rollups.     |
| `facets.test.ts`    | Registry validation, negation, survival across moves.                      |
| `edges.test.ts`     | Typed edges and `blocks` acyclicity, in the service and in the trigger.    |
| `events.test.ts`    | `seq` monotonicity, cursoring, attribution, append-only behaviour.         |
| `authorize.test.ts` | That every read and write really does go through the one seam.             |
| `template.test.ts`  | Starter templates: idempotent, additive, never applied by default.         |

## Notes

`move.test.ts` includes a seeded randomised suite: 120 random moves over a 21-node tree, asserting
after every one that each node's stored path equals its parent's path plus its slug, that no node
is orphaned, and that no node lost its channel. The design doc names silent partial path rewrites
as the top risk for this workstream, and this is what would catch one. The seed is fixed, so a
failure reproduces.

Several tests go through `h.pool.query` rather than Drizzle. Drizzle wraps driver errors and
replaces the message with the failed SQL, so assertions about _what Postgres said_ — a constraint
name, a trigger's `RAISE` message — have to read the driver error directly.
