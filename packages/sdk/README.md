# @lattice/sdk

The typed HTTP client for the Lattice API. Used by the web app, the CLI, and the MCP server, so
its ergonomics matter more than its cleverness.

Types come from `@lattice/schema` — the same Zod schemas the server validates with — so there is
no hand-maintained client model to drift.

```ts
import { LatticeClient } from '@lattice/sdk';

const client = new LatticeClient({
  baseUrl: 'http://127.0.0.1:4000',
  token: process.env.LATTICE_TOKEN,
});

const { node } = await client.nodes.create({
  parent: { path: 'Game.Inventory' },
  title: 'Icon set',
  kind: 'task',
});

await client.nodes.patch(node.id, { state: 'active', assigneeId: me.id });
```

## Five things to know

**Anything that takes a node takes a UUID, a dot path, or a `NodeRef`.** `client.nodes.get('Game.Inventory')`
and `client.nodes.get(id)` are the same call. Paths are what humans and agents type; UUIDs are
what you store.

**Dates are `Date` and `event.seq` is `bigint`.** The wire carries ISO strings and decimal
strings; the SDK decodes on arrival. No caller parses a timestamp, and no cursor is a string
sometimes and a number other times.

**A stale path is data, not an error.** `client.nodes.getByPath(old)` follows the server's `308`
and returns `{ node, viaAlias: true, requestedPath }`. If you store paths, write the canonical
one back when you see `viaAlias`.

**Every write takes an idempotency key.**

```ts
await client.nodes.create(input, { idempotencyKey: `import-${row.id}` });
```

A repeat with the same key returns the first response and performs no second write. A repeat with
a _different_ body is a `409` rather than a silent no-op.

**Errors are `LatticeApiError`** with the domain `code` on them (`conflict`, `not_found`,
`invalid_state`, `invalid_transition`, `cycle`, `forbidden`, `validation`, `unauthenticated`,
`transport`), the `status`, and structured `details`. Switch on `code`, not on the status.

```ts
try {
  await client.nodes.patch(id, { state: 'approved' });
} catch (error) {
  if (error instanceof LatticeApiError && error.code === 'invalid_state') {
    showStatePicker(error.details.validStates as string[]);
  }
}
```

`error.retryable` is true for transport failures and 5xx, false for every 4xx.

## Realtime

`subscribe()` wraps the WebSocket and owns the reconnect logic, so three workstreams do not each
write their own version and get the edge cases differently wrong.

```ts
const subscription = client.subscribe({
  scope: { mode: 'subtree', path: 'Game.Inventory' }, // or { mode: 'node', nodeId }, or omit for all
  afterSeq: cursorFromLastRun, // resume where you left off
  onEvent: (event) => apply(event),
  onStatus: (status) => setBadge(status), // connecting | catching-up | live | reconnecting | closed
});

await subscription.ready();
// ... later
persist(subscription.lastSeq);
subscription.close();
```

What it guarantees:

- `onEvent` fires **exactly once** per event, across reconnects and catch-up.
- On reconnect it resubscribes from `lastSeq`; if the server's replay is truncated (more than a
  page of missed events) it continues over `GET /events` while buffering live arrivals, then
  flushes them in order.
- A **gap** in `seq` is never treated as a lost event. `event.seq` is monotonic but not gapless —
  a rolled-back write burns a value — so the cursor is "the highest I have seen", never "the next
  one I expect".
- `lastSeq` is safe to persist and pass as `afterSeq` on the next run.

The events on the socket are byte-for-byte the objects `client.events.list()` returns, so a
polling path and a streaming path can share one handler.

Node 22 and every browser supply a global `WebSocket`. Pass `webSocket: (url) => new WS(url)` to
use the `ws` package or a test double.

## Surface

| Group        | Methods                                                                                                |
| ------------ | ------------------------------------------------------------------------------------------------------ |
| `nodes`      | `listRoots` `get` `getByPath` `children` `tree` `create` `patch` `move` `rename` `archive` `unarchive` |
| `principals` | `me` `list`                                                                                            |
| `facets`     | `list` `set` `remove` `vocabulary` `createKey` `addValues`                                             |
| `edges`      | `create` `delete` `listForNode`                                                                        |
| `workflows`  | `list` `get` `create` `update`                                                                         |
| `nodeKinds`  | `list` `create`                                                                                        |
| `events`     | `list`                                                                                                 |
| top level    | `health` `ready` `search` `searchSnapshot` `searchDeltas` `openApi` `subscribe` `setToken`             |

`nodes.move()` also takes a `sortKey`, which is where a dragged row goes among its siblings.
Compute it with `sortKeyBetween(keyAbove, keyBelow)`, exported from this package — the same
fractional-index function the server uses to append a new last child, so a key a browser
computes and a key Postgres computes are the same kind of value. A move with only a `sortKey` is
a reorder: no alias, no path rewrite.

`search` runs the §6.4 query language server-side, over messages. A term the parser cannot
understand is dropped and reported in `errors` rather than failing the request, so a typo narrows
the results instead of erasing them. `unavailable: true` means the server was built without a
search engine at all, which stays distinguishable from "no results".

Node hits come from a client-side index, which is the hybrid of §6.2 — the node corpus is small
enough to ship, and searching it locally costs no round trip:

```ts
import { LocalNodeProvider, SnapshotSync } from '@lattice/search';

const provider = new LocalNodeProvider();
const sync = new SnapshotSync(provider, {
  fetchSnapshot: () => client.searchSnapshot(),
  fetchDeltas: (after, limit) => client.searchDeltas(after, { limit }),
  subscribe: (onDelta) => client.subscribe({ onEvent: () => {}, onNodeDelta: onDelta }).close,
});
await sync.start();
```

`subscribe()` carries `nodeDelta` frames alongside the event frames on the socket it already has.
Omit `onNodeDelta` and they are ignored.
