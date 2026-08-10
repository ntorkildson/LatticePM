# @lattice/web

React, Vite, TypeScript, TanStack Query, Tailwind. The tree, the node page, and the search box.
Milestone 1, workstream 5.

Two rules shape everything here.

**Every call goes through `@lattice/sdk`.** There is no `fetch` in this application. The SDK
decodes `Date` and `bigint`, owns the WebSocket's reconnect and catch-up, and turns a stale path
into data rather than an error — re-deriving any of that in a component would be a second, worse
client.

**Every search goes through `@lattice/search`.** The parser, the matcher, and the ranking model
live there; this app renders their output, including the parts they refuse to answer.

## Running it

```bash
export DATABASE_URL=postgres://lattice:lattice@127.0.0.1:5433/lattice   # docker compose up -d
pnpm db:migrate
LATTICE_AUTH_MODE=dev pnpm --filter @lattice/server dev   # or issue a token
pnpm --filter @lattice/web dev
```

Then `http://127.0.0.1:5173`. The API address is resolved at runtime, not baked into the bundle:
`?api=http://host:port` wins, then whatever was stored last, then `VITE_LATTICE_API`, then
`http://127.0.0.1:4000`. One build, many servers — which is also how the end-to-end run points a
production bundle at a server on a random port.

## What is here

| Area           | Where                              | The thing worth knowing                                                                                 |
| -------------- | ---------------------------------- | ------------------------------------------------------------------------------------------------------- |
| Tree           | `src/components/tree/`             | Virtualised, one level loaded per expanded node, rollups on collapsed rows                              |
| Node page      | `src/components/node/`             | State picker built from the node's own workflow; title and slug are separate because only one is a move |
| Search palette | `src/components/search/`           | Synchronous, over the in-browser corpus; underlines parse errors in place                               |
| Registry       | `src/components/admin/`            | Workflows, node kinds, facet vocabulary — without these you cannot build your own taxonomy              |
| Live           | `src/state/lattice.tsx`            | One client, one socket, one index, for the whole app                                                    |
| Cache plumbing | `src/api/`, `src/lib/live-plan.ts` | An event becomes the smallest set of stale queries, not a full reload                                   |

### The tree

Virtualised with fixed-height rows, because the corpus is tens of thousands of nodes and the
flattened visible list is thousands even with most branches shut. Expanding a node fetches
`tree(id, { depth: 1 })`, which carries each child's own `childCount` and `rollup` — so a
collapsed branch still says "12 done, 3 blocked" and nothing ever asks for a subtree nobody is
looking at.

Keyboard: arrows move and open, `Enter` opens a node, `n` adds a child, `shift+N` adds a root,
`r` renames in place, `⌫` archives with an undo. Drag a row onto another to reparent it, or onto
the gap between two rows to reorder — the sort key for the drop is computed with
`sortKeyBetween`, so a reorder writes one row instead of renumbering a branch.

### Search

`parseQuery` on every keystroke — the forgiving entry point, never `parseQueryStrict`. A term the
parser cannot understand is dropped and reported with a `[start, end)` range, so the bad token is
underlined in place and the results for everything else stay on screen. `querySync` with a limit
always set, because the provider then selects the top N rather than sorting the whole corpus.

Three kinds of honesty the box owes you:

- Clauses the local index cannot evaluate are listed as "this part was not applied" rather than
  folded into the answer. `has:blocker` and body clauses are the current ones.
- `facet:` matches the facets authored on a node — the snapshot carries each node's `node_facet`
  rows. What it cannot do is inherit: a child does not match a facet its parent carries, because
  `facets_resolved` is M2 and `{}` on every row. The box says which half is missing rather than
  leaving the gap to be discovered.
- Every result shows its score components on hover. The ranking model's justification is that it
  can be argued with, which requires showing it.

### Live

One `subscribe()` for the whole app. Its `event` frames drive cache invalidation and its
`nodeDelta` frames feed `SnapshotSync`, on the same socket. The connection badge shows the SDK's
own six statuses rather than a green dot, and the index's phase beside them — a live socket with a
resyncing corpus is a real state, and it means the tree is current while the search box is not.

### Writes

Every write carries an idempotency key, minted at the click so a retry presents the same one.
Every write is optimistic and snapshots the caches it touches so a failure rolls back. Nothing
invalidates on success: the write's own event comes back over the socket and invalidates exactly
what changed, which is also what makes a broken socket visible instead of hidden behind a UI that
still looks live.

### Auth

A scoped bearer token in `localStorage`, or a deliberate dev mode for a server started with
`LATTICE_AUTH_MODE=dev`. Dev mode is stored separately from "no token yet", so an empty credential
never silently becomes an anonymous session, and the header says `dev mode` out loud when it is on.

## Tests

```bash
pnpm --filter @lattice/web test      # vitest + Testing Library
pnpm --filter @lattice/web e2e       # playwright, against a real server and Postgres
```

The unit and component suites run the real modules underneath: a palette test uses a real
`LocalNodeProvider` loaded from a real snapshot, so it exercises the actual parser, matcher, and
ranking model. Only the network is stubbed, at the SDK seam.

The end-to-end suite starts its own API — which resets and migrates `lattice_web_e2e` before
opening its port, so ordering is not a question — and serves a production build. It proves the
four M1 acceptance criteria: a node created in the UI has its channel row and appears without a
reload; a rename rewrites every descendant path while the old path still resolves; typing returns
hits instantly including a regex; and a change made through the API reaches the open browser over
the socket. Where a claim is about a row, the test asks Postgres directly rather than asking the
API whether it did its job.

Screenshots in `docs/screenshots/` are produced by `e2e/screenshots.spec.ts`, from the same stack.
