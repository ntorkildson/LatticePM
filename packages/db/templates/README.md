# Starter templates

**Nothing here is applied by default.** These are plain JSON files. Lattice ships with an empty
tree and no opinion about what your roots are called; if you want a starting point you can apply
one of these, edit it first, or ignore the directory entirely.

```bash
# see what's here
pnpm db:template --list

# look before you leap
pnpm db:template game-studio --dry-run

# apply it
pnpm db:template game-studio
```

A template may contribute any of four things, all optional:

| Section     | What it does                                                          |
| ----------- | --------------------------------------------------------------------- |
| `workflows` | Adds state machines. Existing keys are left alone, never overwritten. |
| `nodeKinds` | Adds node kinds and points each at a workflow.                        |
| `facets`    | Adds facet keys and their allowed values.                             |
| `nodes`     | Creates nodes, parents before children, by full path.                 |

Applying a template goes through the ordinary `createNode` service path, so the result is
indistinguishable from a tree someone typed in by hand. Re-applying is safe: rows that already
exist are skipped rather than duplicated or overwritten.

## A note on what belongs in `nodes`

`game-studio.json` uses `Game` / `Tech` / `Ops` as roots because they are a _familiar_ split, not
because they are correct. Read [`docs/taxonomy.md`](../../../docs/taxonomy.md) before keeping
them. The short version: path segments should name deliverables, and discipline, platform, phase,
and milestone should be facets — but "deliverable" is your word to define, and if your studio
thinks in pillars, or in areas of the map, or in one root per shipping product, those are all
fine and the code does not care.

## Writing your own

Copy any file here, change it, and pass a path instead of a name:

```bash
pnpm db:template ./my-studio.json
```

The format is validated by `templateSchema` in `@lattice/schema`, so a malformed file fails
before it writes anything.
