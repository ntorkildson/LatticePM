# Workflows and states

A node's state is drawn from a **workflow**: a named, user-editable, ordered list of states. Art
assets and engineering tasks do not share a vocabulary, and pretending they do produces a state
set that fits nobody.

```
art-asset      requested → blockout → first_pass → final → approved
engineering    todo → in_progress → in_review → merged
design         idea → drafting → reviewed → locked
```

**No state key appears anywhere in the codebase.** `approved`, `merged`, and `locked` are rows in
`workflow_state`. Nothing branches on them. You can rename every one of them and nothing breaks.

## The fixed part: categories

Every state maps to exactly one of five categories:

| Category  | Means                     |
| --------- | ------------------------- |
| `open`    | Filed, not started        |
| `active`  | Someone is working on it  |
| `blocked` | Cannot proceed            |
| `done`    | Finished                  |
| `dropped` | Deliberately not doing it |

This list is fixed, in the schema package and in a CHECK constraint, and it is the only state
vocabulary any generic code may use.

That is what makes cross-discipline questions answerable. "Is it still live" has to mean something
when an art node is in `first_pass` and an engineering node is in `in_review`; the literal keys
have nothing in common, the categories do. **Subtree progress rollups use categories only** — a subtree
spans disciplines by construction, so counting literal states there would produce a histogram with
one bar per discipline and no total.

Queries can use either:

```
state:approved          # this exact state
is:done                 # anything whose category is done
is:open                 # anything whose category is open — the category, nothing wider
is:live                 # not done, not dropped: open, active, or blocked
facet:discipline=art is:blocked
```

## The invariant

A node carries both `state` (the literal key) and `state_category` (the rollup). They cannot
disagree, and not by convention:

```sql
CONSTRAINT node_state_matches_workflow
  FOREIGN KEY (workflow_id, state, state_category)
  REFERENCES workflow_state (workflow_id, key, category)
  ON UPDATE CASCADE
```

Three columns against one referenced unique key. The state must exist in the node's workflow _and_
the category must be the one the workflow assigns it, checked by Postgres on every write from any
client — the service layer, `psql`, a future migration, a plugin.

A trigger fills `state_category` in automatically, so callers only ever write `state`. And
`ON UPDATE CASCADE` means that deciding `in_review` should count as blocked rather than active is
one `UPDATE` to `workflow_state`; every node holding that state follows.

## How a node gets its workflow

1. `node_kind.workflow_id` — a `bug` gets the engineering workflow, an `art-asset` the art one.
2. An explicit `workflowId` on the create call overrides it.

The resolved workflow is then **stored on the node** and held fixed, rather than re-derived on
every read. Re-pointing a kind at a different workflow later therefore cannot strand existing
nodes on states their workflow no longer contains.

A node starts in its workflow's initial state (`is_initial`, or the first by position).

## Defining your own

Workflows are ordinary rows. Insert them directly, or ship them in a starter template:

```json
{
  "key": "vo-line",
  "label": "VO line",
  "enforceTransitions": false,
  "states": [
    { "key": "script_locked", "label": "Script locked", "category": "open", "color": "#94a3b8" },
    { "key": "awaiting_vo", "label": "Awaiting VO", "category": "blocked", "color": "#f97316" },
    { "key": "recorded", "label": "Recorded", "category": "active", "color": "#3b82f6" },
    {
      "key": "cut_and_mastered",
      "label": "Cut and mastered",
      "category": "done",
      "color": "#22c55e"
    },
    { "key": "cut_for_scope", "label": "Cut for scope", "category": "dropped", "color": "#6b7280" }
  ],
  "transitions": [
    ["script_locked", "awaiting_vo"],
    ["awaiting_vo", "recorded"],
    ["recorded", "cut_and_mastered"]
  ]
}
```

Two things to get right when you write one:

- **Cover the categories you need.** A workflow with no `blocked` state cannot express a blocked
  node. A workflow whose first state is already `active` gives you nowhere to put work you have
  not started, so the backlog stops being visible.
- **Order matters.** `position` drives the display order and the default adjacency of the
  transition graph.

## Transitions

`workflow_transition` records which moves are allowed. **It is not enforced unless the workflow
sets `enforce_transitions = true`**, and none of the shipped workflows do.

This is deliberate. A studio discovers its real transition graph by using the tool for a while. A
workflow that rejects moves on day one gets worked around rather than corrected, and then the
graph is both wrong and unused. Record it, watch it, turn enforcement on per workflow once it has
settled.

Setting a node to the state it is already in is always allowed, enforcement or not.

## The shipped examples

`basic`, `engineering`, `art-asset`, and `design` are seeded by migration `0002`. They are
examples, not defaults with special status — edit them, delete them, or ignore them.

Where an example sequence had no state in a given category, the minimum extra states were added so
that category is reachable at all; those additions are marked inline in the migration. `art-asset`
gained `requested` ahead of `blockout`, because blockout is already work in progress.
