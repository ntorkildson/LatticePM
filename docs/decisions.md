# Decisions and divergences from the v1 design doc

Where this repo departs from the design doc, here is what changed and why. Three of these came
from the studio after the doc was written and override it outright; the rest are reconciliations
found while building.

## Studio deltas (these win over the doc)

### D1 — the taxonomy is user-defined

The doc proposed four fixed roots: `Game`, `Tech`, `Ops`, `Meta`. Rejected: _"not really how I
think of the taxonomy, also we should allow people to build it how they want, not fit them into
our style."_

What that means in the code:

- No migration creates a node. A fresh install has an empty tree.
- `parent_id IS NULL` means root, and there may be any number of roots.
- Nothing in the schema or the service assumes a particular root, branch, or depth.
- Root slugs needed their own partial unique index, because a plain `UNIQUE (parent_id, slug)`
  never collides when `parent_id` is `NULL` — and under D1 roots are ordinary nodes people create
  by the handful, not a fixed set of four.
- The level-versus-facet advice survives, in `docs/taxonomy.md`, clearly marked as advice.
- Starter content ships as JSON under `packages/db/templates/` and is applied only on request.

### D2 — states are per-discipline, not one flat set

The doc's `idea / active / blocked / done / dropped` on a CHECK constraint is replaced by
user-defined workflows plus a fixed five-value **category** that every bespoke state rolls up to.
Full treatment in [`workflows.md`](./workflows.md).

The load-bearing implementation choice: `state_category` is guaranteed by a three-column foreign
key rather than by service-layer care, so no write path can produce a disagreement. See that doc
for the constraint.

### D3 — chat is not in Milestone 1

The `message` table exists and `channel` is still created in the same transaction as its node with
`channel.id = node.id`, because the invariant costs nothing now and would be expensive to
retrofit. No chat UI, no message endpoints, no effort spent past the schema.

## Reconciliations found while building

### The doc's move SQL is wrong for renames

The doc gives:

```sql
UPDATE node
   SET path = :new_parent || subpath(path, nlevel(:old) - 1)
 WHERE path <@ :old;
```

Two problems. First, `subpath(path, nlevel(old) - 1)` keeps the moved node's _old_ last segment,
so it is correct for a pure move and silently wrong for a rename — and the doc elsewhere insists a
rename and a move are the same operation. Second, the natural fix (`subpath(path, nlevel(old))`)
raises `invalid positions` on the moved node itself, because ltree rejects an offset equal to the
path's own depth rather than returning an empty path.

What we ship:

```sql
UPDATE node
   SET path = CASE
                WHEN node.path = :old THEN :new
                ELSE :new || subpath(node.path, nlevel(:old))
              END,
       updated_at = now()
 WHERE node.path <@ :old;
```

One statement, handles move and rename identically, correct for the moved node and every
descendant.

### Alias resolution needs more than one retry

The doc says "exact `path` hit, else longest matching alias prefix, rewrite, retry once". One
retry covers one displaced ancestor. A path invalidated by moves at several depths needs one hop
per level, so resolution is a bounded loop (8 hops) instead. Each hop resolves through a node's
_current_ path, so chained moves of the same node collapse into one hop and the bound is never
approached in practice.

Also worth stating: a live node always beats an alias. If a freed path is later reoccupied, the
new occupant wins, which is what anyone typing that path means.

### `message` is not range-partitioned in M1

The doc calls for range partitioning on `created_at` "from the first migration", and in the same
DDL sketch gives `message.thread_ts` and `message.superseded_by` as self-referencing foreign keys.
Those are incompatible: a foreign key must reference a complete unique key, and a partitioned
table's primary key has to include the partition column, so `REFERENCES message(id)` cannot exist.

M1 ships `message` unpartitioned and keeps the foreign keys. The chat workstream should make this
call deliberately — partitioning means dropping those two constraints and enforcing threading in
the service layer. Nothing in M1 depends on the answer.

### Migrations are hand-written SQL, not generated

The doc specifies Drizzle, whose "migration story is plain SQL files we can read and edit". This
schema needs an ltree column with a GIST index, a three-column foreign key, a generated `tsvector`
column, and two triggers — none of which a schema differ produces faithfully. So `packages/db/src/schema.ts`
is the typed query layer and `packages/db/migrations/*.sql` is the authority, with a small runner
that applies files in order and checksums them.

### The `blocks` cycle check exists twice

The doc specifies a trigger. We ship the trigger _and_ an explicit check in `createEdge`. The
trigger is the invariant — it holds for writes that never pass through `packages/core`. The
service check exists to produce `'A' blocks 'B' would create a cycle: A -> B -> C -> D -> E`
instead of a constraint name, which is the difference between an actionable error and a support
question.

### `node_open` index, twice

The doc names `CREATE INDEX node_open ON node (state) WHERE archived_at IS NULL`. Under D2 the
literal state is the _less_ commonly filtered column — `is:open` and every rollup read the
category. Both indexes ship: `node_open` on `state` with the doc's exact name and definition, and
`node_category` on `state_category`.

### Event kinds

The doc's comment lists `node.created | node.moved | state.changed | facet.set | edge.created |
message.posted`. Those names are used verbatim. Three more were needed and follow the same
convention: `node.updated`, `node.archived`, `facet.removed`.

A rename emits `node.moved`, not a separate kind, because the doc is right that a rename and a
move are one operation. The payload carries `renamed` and `reparented` booleans so a consumer can
tell them apart without diffing paths.

### `event.seq` is monotonic, not gapless

`GENERATED ALWAYS AS IDENTITY` is not transactional, so a rolled-back write burns a sequence
value. Cursoring depends on monotonicity, not density, and the tests assert the former. Worth
knowing before someone treats a gap as a lost event.

### Facet vocabulary is not seeded

The doc's examples (`discipline:art`, `platform:switch`) are in the starter template rather than in
a migration. Seeding a vocabulary is a milder version of seeding a taxonomy, and D1 is the reason
to leave it to the studio. Migration `0002` seeds workflows and node kinds only, because
`createNode` needs a kind to resolve a workflow from.

## Open questions the doc raised that this workstream did not answer

- **"lore"** in "Git/lore/perforce" — still unidentified. Nothing in M1 is blocked by it.
- **Perforce trigger versus polling** — an integration question, untouched here.
- **The codename** — `lattice` is baked into package names and the `lattice://` MCP resource
  scheme. Renaming gets more expensive with each workstream.
