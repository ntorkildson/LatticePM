# @lattice/core

The domain service. Every capability in Lattice is a method here, and every adapter — HTTP,
WebSocket, MCP, CLI — is a translation layer over it.

**This package imports no transport.** No Fastify, no MCP SDK, no request or response objects, no
sockets. Enforced by an eslint rule in the repo root config, because when core _cannot_ import
transport, the only place to put business logic is core.

## Using it

```ts
import { connect } from '@lattice/db';
import { LatticeService, getPrincipalByHandle } from '@lattice/core';

const { db } = connect({ connectionString: process.env.DATABASE_URL! });
const service = new LatticeService({ db });
const nate = await getPrincipalByHandle(db, 'nate');

const { node, channelId } = await service.createNode(nate, {
  parent: { path: 'Game.Inventory' },
  title: 'Icon set',
  kind: 'task',
});

await service.setState(nate, { node: { id: node.id }, state: 'in_progress' });
await service.moveNode(nate, { node: { path: 'Game.Inventory' }, newParent: { path: 'Tech' } });

// The old path still resolves, and says so.
const stale = await service.getNode(nate, { path: 'Game.Inventory.IconSet' });
stale.viaAlias; // true  -> the HTTP adapter turns this into a 308
```

Every method takes a `Principal` first. That is not ceremony: it means the authorization seam and
the event log both have a real actor at the point of every write, with nowhere to get a null from.

## Shape

| File           | Responsibility                                                           |
| -------------- | ------------------------------------------------------------------------ |
| `service.ts`   | The facade. Owns transaction boundaries and input parsing, nothing else. |
| `authorize.ts` | The permission seam. The only place permission logic will ever live.     |
| `nodes.ts`     | Create, read, subtree with rollups, move, rename, archive, set state.    |
| `facets.ts`    | Authored facets against the registry.                                    |
| `edges.ts`     | Typed edges and `blocks` acyclicity.                                     |
| `events.ts`    | The append-only log and its cursor.                                      |
| `workflows.ts` | Workflow reads, state validation, optional transition enforcement.       |
| `paths.ts`     | Path arithmetic and slug rules. Pure.                                    |
| `sort-key.ts`  | Fractional indexing for sibling order. Pure.                             |
| `templates.ts` | Applying a starter template through the ordinary createNode path.        |
| `errors.ts`    | Domain errors with stable codes for adapters to map.                     |

Operation functions take an `Executor` and never open a transaction; `service.ts` does. That is
what lets a future caller compose several operations into one unit without any of them changing.

## Seams left for the next workstreams

- **HTTP / MCP**: every method already returns plain data and throws typed errors with stable
  `code` values. `ResolvedNode.viaAlias` is the 308 signal. Nothing needs to change in core.
- **Realtime**: `listEvents({ afterSeq })` is the replay path. `LISTEN/NOTIFY` should fire from a
  trigger on `event` insert so it stays in the same transaction as the write.
- **Search**: `node.path`, `node.title`, `node.state`, `node.state_category`, and `node.facets_resolved`
  are the snapshot columns. `event.seq` is the snapshot version.
- **Permissions**: one function, `authorize()`. Path prefix and capability scoping goes there and
  nowhere else; the `node` argument is already threaded through every call site.

Tests: [`test/README.md`](./test/README.md).
