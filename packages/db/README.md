# @lattice/db

Drizzle schema, hand-written SQL migrations, and the starter template data.

## Running migrations

```bash
export DATABASE_URL=postgres://lattice:lattice@127.0.0.1:5433/lattice
pnpm db:migrate      # apply pending migrations
pnpm db:reset        # drop schema public and re-apply from empty
```

Migrations are plain `.sql` files in `migrations/`, applied in filename order, each in its own
transaction, recorded in `lattice_migration` with a SHA-256 checksum. Editing a migration that
has already been applied is an error on the next run — add a new file instead.

They are hand-written rather than generated because this schema depends on things a schema
differ does not model: an `ltree` column with a GIST index, a three-column foreign key, a
generated `tsvector` column, and two triggers. `src/schema.ts` is the typed query layer and
mirrors the SQL; the SQL is the authority.

## Tables

| Table                                               | Notes                                                                 |
| --------------------------------------------------- | --------------------------------------------------------------------- |
| `principal`                                         | human / agent / service. Contractors are humans with narrower tokens. |
| `workflow`, `workflow_state`, `workflow_transition` | User-defined state machines. See below.                               |
| `node_kind`                                         | Registry, not an enum. Each kind names a default workflow.            |
| `node`                                              | `path` is `ltree`; `id` is identity. Roots have `parent_id IS NULL`.  |
| `channel`                                           | `channel.id = node.id`. Created in the same transaction as the node.  |
| `facet_key`, `facet_value`, `node_facet`            | Authored facets, negations included. The effective set is `node.facets_resolved`, maintained by `0007`'s triggers. |
| `edge`                                              | Overlay graph. `blocks` kept acyclic by trigger.                      |
| `path_alias`                                        | One row per move, resolved by prefix.                                 |
| `event`                                             | Append-only, `seq` is the cursor everything resumes from.             |
| `message`                                           | Shape reserved; no behaviour in M1.                                   |
| `lens`                                              | Shape reserved; M2.                                                   |

## The state / state_category invariant

A node's `state` is a free-form key belonging to its workflow — `blockout`, `in_review`,
`awaiting_vo`. `state_category` is one of five fixed values and is what every rollup, filter, and
badge reads.

These cannot disagree, and not by convention:

```sql
CONSTRAINT node_state_matches_workflow
  FOREIGN KEY (workflow_id, state, state_category)
  REFERENCES workflow_state (workflow_id, key, category)
  ON UPDATE CASCADE
```

Three columns, one referenced unique key. The state must exist in the node's workflow _and_ the
category must be the one that workflow assigns it — checked by Postgres on every write, from any
client. A `BEFORE INSERT OR UPDATE OF state, workflow_id` trigger fills `state_category` in so
callers only ever write one column, and `ON UPDATE CASCADE` means recategorising a state in
`workflow_state` rewrites every node holding it.

The trigger is scoped to the two columns on purpose: a move rewrites the path of every descendant
in a single statement, and a per-row workflow lookup there would make the cheapest operation in
the system the most expensive one.

## What is deliberately not seeded

No nodes, no roots, no facet vocabulary. Migration `0002` inserts workflows and node kinds only —
the minimum for `createNode` to have something to resolve. Starter content is in `templates/` and
is applied only when someone asks for it. See [`templates/README.md`](./templates/README.md).
