# Running the API tests

Integration tests against a **real Postgres 16** and a **real server on a real port**. Nothing is
mocked: the properties worth testing here — a `308` from an alias hit, a `NOTIFY` arriving over a
WebSocket, an idempotent replay that does not write twice — all live in the seams between
Fastify, `packages/core`, and Postgres, and a fake at any of those seams would test the fake.

```bash
export TEST_DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5432/lattice_api_test
pnpm --filter @lattice/server test
```

`TEST_DATABASE_URL` defaults to that value. The database is **dropped and recreated on every
run**, so point it somewhere disposable — and note the name differs from the core suite's
(`lattice_test`) on purpose, so the two can run against the same server without deleting each
other's schema.

## What each file covers

| File                   | Covers                                                                        |
| ---------------------- | ----------------------------------------------------------------------------- |
| `nodes.test.ts`        | Create, read, patch, move, rename, archive, subtree, and the alias `308`.     |
| `auth.test.ts`         | Unauthenticated rejection everywhere, revoked and expired tokens, dev mode.   |
| `idempotency.test.ts`  | Replay without a second write, `409` on a changed body, per-principal keys.   |
| `registry.test.ts`     | Workflows, state reordering, transition enforcement, kinds, facet vocabulary. |
| `edges-events.test.ts` | Typed edges, `blocks` cycles, and the cursored change feed.                   |
| `realtime.test.ts`     | `LISTEN/NOTIFY`, subtree scoping, replay, and reconnect catch-up by `seq`.    |
| `openapi.test.ts`      | Every registered route is in the document; the docs page is self-contained.   |
| `search.test.ts`       | The seam's honest empty answer, and an injected provider.                     |
| `sdk.test.ts`          | One script driving every M1 operation through `@lattice/sdk`.                 |

## Notes

`fileParallelism: false`: every file builds its own server against one shared database and
truncates between tests, so running them in parallel would make that truncation a race.

The realtime tests are the only ones with time in them. They poll for a condition with a deadline
rather than sleeping a fixed interval, and they assert on `seq` ordering rather than on arrival
order, because the second would be a flake generator.
