# Running the MCP tests

Integration tests against a **real Postgres 16** and a **real MCP client talking to a real MCP
server over a real transport**. Nothing is mocked and no tool handler is called directly: the
properties worth testing here — a brief that arrives complete in one call, a depth limit that does
not make a rollup lie, a cursor that survives a subtree move, an unauthorised principal that is
refused — all live in the seams between the MCP SDK, `packages/core`, and Postgres, and a fake at
any of those seams would test the fake.

```bash
export TEST_DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5432/lattice_mcp_test
pnpm --filter @lattice/mcp test
```

`TEST_DATABASE_URL` defaults to that value. The database is **dropped and recreated on every
run**, so point it somewhere disposable — and note the name differs from the core and API suites'
on purpose, so all three can run against the same server without deleting each other's schema.

The transport is `InMemoryTransport`: the same `Client`/`Server` machinery, the same JSON-RPC
framing and schema validation as stdio, without a child process to reap.

## What each file covers

| File                | Covers                                                                             |
| ------------------- | ---------------------------------------------------------------------------------- |
| `brief.test.ts`     | `node_brief` on a node with children, facets, and a blocking edge; what it omits.  |
| `tree.test.ts`      | Depth limit, category rollups past it, two workflows in one rollup, the outline.   |
| `refs.test.ts`      | Paths and UUIDs interchangeable on every tool; alias resolution after a move.      |
| `create.test.ts`    | Workflow-derived initial state, overrides, unregistered kinds, slug collisions.    |
| `search.test.ts`    | Query-language semantics, paging, and the refusal of clauses it cannot evaluate.   |
| `changelog.test.ts` | Cursoring across a subtree move, monotonic-not-gapless seq, paging, raw payloads.  |
| `auth.test.ts`      | A token minted by the HTTP server, refusals, and a principal disabled mid-session. |
| `resources.test.ts` | The registry's contents, the query reference, and `lattice://node/<path>`.         |

## Notes

`fileParallelism: false`: every file builds its own server against one shared database and
truncates between tests, so running them in parallel would make that truncation a race.

`auth.test.ts` mints its token with `issueToken` from `@lattice/core`. The claim that the MCP
server takes the same credential as the HTTP server is worth proving rather than commenting, and
it is now true by construction: hashing, minting, and verification live in one place
(`packages/core/src/tokens.ts`) rather than once per adapter. This package has no dependency on
`@lattice/server`, in `src` or in `test` — an MCP adapter that depends on the HTTP one is the
loop §7.1 forbids.

The fixture in `helpers/fixture.ts` is built through `LatticeService`, not through SQL. Every node
in it has a real creation event, a real channel, and a real workflow-derived state, so the tests
that read activity and rollups read data the system produced rather than data a fixture asserted
into existence.
