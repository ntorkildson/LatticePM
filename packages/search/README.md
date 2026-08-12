# @lattice/search

Everything-class search for Lattice. Literal substring by default, real regular expressions,
path globs, and structured filters — over a node corpus held in the browser and a message corpus
held in Postgres, behind one interface.

The rule this package exists to enforce: **nothing outside it issues a raw text query, and no
route handler builds a `to_tsquery` string.** One parser produces the AST; every provider
consumes the same AST; a provider that cannot express a clause declares it rather than silently
returning wrong results.

## What is here

| Piece               | File           | What it is                                                     |
| ------------------- | -------------- | -------------------------------------------------------------- |
| The AST             | `src/ast.ts`   | The contract every provider consumes                           |
| `SearchProvider`    | `src/types.ts` | The interface, and the deliverable                             |
| The parser          | `src/parse/`   | The query language of §6.4, with structured diagnostics        |
| `LocalNodeProvider` | `src/local/`   | In-memory node index; real `RegExp`, incremental deltas        |
| `PgMessageProvider` | `src/pg/`      | Postgres `tsvector` + `pg_trgm` over `message`                 |
| Ranking             | `src/rank.ts`  | The additive model, with every component exposed               |
| `SnapshotSync`      | `src/sync/`    | Snapshot fetch and delta application, against a transport seam |
| `SearchService`     | `src/merge.ts` | Runs providers concurrently and merges their batches           |

## Query syntax

Default semantics are **literal, case-insensitive substring, not word-tokenised**. Typing `inven`
matches `Inventory`. A space means AND, `|` means OR, `-` negates, `(…)` groups, and quotes make
a phrase.

| Form                                  | Meaning                                                                                                              |
| ------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `inven`                               | Substring of path, title, objective, or facet value                                                                  |
| `inven ui`                            | Both, in any order, anywhere                                                                                         |
| `inven \| combat`                     | Either                                                                                                               |
| `-done`                               | Everything that does not match `done`                                                                                |
| `(a \| b) c`                          | Grouping; `-` binds tightest, then AND, then `\|`                                                                    |
| `"drop shadow"`                       | The exact phrase, spaces included                                                                                    |
| `/FX_[A-Z]{2,}_\d{3}/`                | Real JavaScript `RegExp`, case-sensitive                                                                             |
| `/hud/i`                              | …with flags. `i m s u v` are honoured; `g y d` are stripped                                                          |
| `path:Game.Inventory.**`              | Path glob; `**` spans segments and includes the subtree root                                                         |
| `path:Game.*.UI`                      | `*` stays inside one segment                                                                                         |
| `path:Inventory`                      | Without a `*`, a substring of the whole path                                                                         |
| `in:Game.Audio`                       | Subtree containment (ltree `<@`), including the named node                                                           |
| `from:nate`                           | Message author, or node creator                                                                                      |
| `assignee:dana`                       | Assignee (owner) handle                                                                                              |
| `pm:dana`                             | PM handle — who is driving a node, as against who owns it                                                            |
| `facet:discipline=art`                | A specific facet value                                                                                               |
| `facet:platform`                      | Any value of that key                                                                                                |
| `state:approved`                      | A **literal workflow state**, exactly as the studio defined it                                                       |
| `is:blocked`                          | A **fixed state category**: `open` `active` `blocked` `done` `dropped`                                               |
| `is:live` / `is:closed`               | The two useful unions of those categories                                                                            |
| `is:system` / `is:user`               | Message class                                                                                                        |
| `is:archived`                         | Shorthand for `has:archived`                                                                                         |
| `has:assignee`                        | Existence: `assignee` `pm` `objective` `body` `children` `decision` `thread` `progress` `facet` `archived` `blocker` |
| `kind:bug`                            | Node kind                                                                                                            |
| `title:grid`, `body:x`, `objective:x` | Substring scoped to one field                                                                                        |
| `after:2026-07-01`, `before:2026-07`  | Last activity bounds; `YYYY`, `YYYY-MM`, `YYYY-MM-DD`, or full ISO                                                   |

### The two state filters

`state:` and `is:` are different filters and neither substitutes for the other.

`state:` matches the **literal** state a node holds. States are rows the studio writes — `blockout`,
`awaiting_vo`, `merged` — so nothing in this package validates the value or knows the set. A
state key that no workflow defines simply matches nothing; it is not an error.

`is:` matches the **fixed category** that every state rolls up to. There are exactly five, they
are defined once in `@lattice/schema`, and they are the only vocabulary any generic code may
reason about. Passing a workflow state to `is:` is a diagnostic that points you at `state:`.

One divergence from the design doc, settled. §6.4 writes `is:open` as "not done, not dropped".
Under D2 there is a category _named_ `open`, and a filter whose name is a category but whose
meaning is a different set is a trap — `is:open` returning nodes in `blocked` is the kind of
thing somebody debugs for an afternoon and then never trusts again. So the rule is the boring
one: **`is:<category>` always means exactly that category**, for all five of them, and the doc's
"not done, not dropped" is spelled `is:live`.

`is:live` is exactly `LIVE_CATEGORIES` from `@lattice/schema`, and `is:closed` is exactly
`CLOSED_CATEGORIES`, so "still live" has one definition in the codebase and the comment on that
constant says the same thing this paragraph does.

### Things that are literal text, not syntax

`content/characters/*.fbx` is one substring term — globs only apply after `path:`.
`vertical-slice` is one term; `-` only negates at the start of a term. `Sprite(Idle)` is one term;
`(` groups only where a group can start. `/usr/local/bin` is one term; a leading `/` starts a
regex only when the term also _ends_ with `/` plus valid flags.

### Diagnostics

`parseQuery` never throws and always returns a usable `Query`. A term it cannot understand is
dropped from the tree and reported with a `[start, end)` range into the source, so the UI
underlines the bad token and keeps showing results for the rest. `parseQueryStrict` throws
instead, for callers such as lens compilation that want all or nothing.

```ts
const { query, errors } = parseQuery('inven colour:red is:open');
// query  → and(substr 'inven', stateCategory = open)   ← the `open` category, not `live`
// errors → [{ code: 'unknown-field', start: 6, end: 13, message: "unknown filter 'colour:'", hint: … }]
```

## Ranking

Additive, ordered, and fully exposed. Every result carries `components`, and they sum to `score`.

```
exact path segment (100)  >  segment prefix (60)  >  title (40 + up to 10 for earliness)
  >  path substring (20)  >  facet value (15)  >  objective (12)  >  body (8)
```

plus two boosts: **recency**, a log decay worth up to 15 (full today, half at nine days, a third
at ninety-nine), and **open state**, a flat 8 for anything in a live category. Structural filters
contribute zero and appear as `filter` components, so a filtered query is ordered by the boosts
alone. Ties break by kind (nodes above messages), then path, then id — a total order, so the same
query twice cannot reshuffle the list.

## Providers

### `LocalNodeProvider`

The whole node corpus, in memory, scanned linearly over pre-lowercased columnar arrays. This is
what makes results redraw before the next frame, and what gives real `RegExp` with lookarounds
and backreferences instead of a translation layer onto POSIX.

Use `querySync` from a UI — as-you-type has to be synchronous. `query` wraps it for interface
compatibility.

`applyDelta` is the incremental path. It keys on `prevSeq`, not on `seq` arithmetic, because
`event.seq` is monotonic but _not gapless_ (a rolled-back write burns a value — see
`docs/decisions.md`), so `seq === version + 1` is not a test for "nothing was missed" and a
client using it would resync constantly. Three outcomes: `applied`, `stale` (redelivery, harmless),
`gap` (replay or re-snapshot).

### `PgMessageProvider`

Messages over Postgres, streamed in batches. `writable` is false: messages are written by the chat
service and `search_tsv` is a generated column, so there is no indexing step for this module.

The planner pushes what SQL can express and re-checks the rest in JavaScript. AND pushes what it
can and keeps a residual; OR pushes only if _every_ branch pushes; NOT pushes only if its subject
pushes completely. `regex` never pushes — Postgres regular expressions are POSIX and this language
is JavaScript's — so candidates come back and the real `RegExp` runs here, with the clause
reported on the batch.

Text matching is a choice, not a blend:

- `textMode: 'substring'` (default) — `ILIKE '%…%'` on `jsonb_block_text(body)`, backed by
  `message_trgm_idx`. This is the query language's actual semantics.
- `textMode: 'fts'` — `search_tsv @@ websearch_to_tsquery`, backed by `message_tsv_idx`. Stemmed
  word search: `runs` finds `running`, and `inven` finds nothing.

They are not combined. AND-ing them would drop rows that literally contain the typed text whenever
the stemmer disagreed, which is the exact failure the literal default exists to avoid.

## Snapshot sync — what the server must provide

`SnapshotSync` is written against `SnapshotTransport`, not against HTTP. The routes it expects are
specified in `src/sync/contract.ts`; the wire schemas are in `@lattice/schema` (`src/search.ts`).

| Route                                      | Returns                    | Notes                                                                                                           |
| ------------------------------------------ | -------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `GET /search/snapshot`                     | `nodeSnapshotSchema`       | Columnar corpus plus the `event.seq` it was built at. Include archived nodes; the client filters them per query |
| `GET /search/deltas?after=<seq>&limit=<n>` | `nodeDeltaPageSchema`      | Deltas with `prevSeq >= after`, in order. Set `resyncRequired` when `after` predates what can be replayed       |
| `WS /ws`                                   | `nodeDeltaSchema` payloads | Same delta shape as the HTTP replay — one vocabulary, no separate sync protocol                                 |

The one invariant the client relies on: **a delta's `prevSeq` equals the `seq` of the delta before
it.** `encodeSnapshot` in `src/local/snapshot.ts` builds the snapshot body; the handler is one call
to it.

## Running things

```
pnpm --filter @lattice/search test        # vitest; needs Postgres for test/pg.test.ts
pnpm --filter @lattice/search bench       # latency over a synthetic 20,000-node tree
pnpm --filter @lattice/search typecheck
```

The Postgres suite creates and migrates its own database, `lattice_search_test`. Host and
credentials come from `SEARCH_TEST_DATABASE_URL`, or from `TEST_DATABASE_URL` with the database
name replaced. It has its own database on purpose: several workstreams run against the same
server, and a shared one turns truncation into a race.

## Extension path

Both extensions the design doc pre-plans are provider swaps, not rewrites (§6.6). A Tantivy or
Meilisearch backend implements `SearchProvider` against the same AST and no caller changes; run it
alongside the current one behind `SearchService` to compare before cutting over. A semantic
provider merges into the list as an additional band rather than replacing it — the literal search
must never get fuzzier, because the moment exact queries start returning approximate answers,
people stop typing into the box.
