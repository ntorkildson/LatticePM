# Milestone 4

Facets that flow, and lenses. What this milestone delivers, whether it meets its acceptance
criteria, what is deliberately not in it, and what is rough — the same shape as
[`milestone-1.md`](./milestone-1.md), [`milestone-2.md`](./milestone-2.md) and
[`milestone-3.md`](./milestone-3.md), which are still the state of everything M4 did not touch.

## What M4 delivers

The bet the README makes is that place, aspect, and dependency get three mechanisms and no
mechanism answers two. Until this milestone only the first of the three actually worked. The tree
carried place. `facets` carried aspect on exactly the node somebody typed them on, which is a
label, not an aspect. And `edges` carried dependency into a table that no view read back.

Before this milestone `node.facets_resolved` was a column that was `{}` on every row, the `lens`
table was empty and unreferenced, and every surface that mentioned facets carried a sentence
apologising for it. After it a facet set on `Game.Inventory.UI` applies to everything beneath it
without re-tagging; a saved query is a node with a path, a channel, and a conversation; and there
is a page that answers "how is all UI work going, everywhere" with a number before it shows a
list.

| Area                     | What is in it                                                                                                                                                                                                                              |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Facet inheritance**    | `node.facets_resolved` is real, trigger-maintained, and GIN-indexed. `resolved(n)` is the parent's resolved set restricted to inheritable keys, plus this node's own facets, minus its own negations. A move re-resolves the moved subtree. |
| **One column, one meaning** | The SQL push-down, the client-side index, the corpus projection, and `GET /nodes/:ref/facets` all read `facets_resolved`. Before this they read two different sources and disagreed about what `facet:` means.                          |
| **Facet provenance**     | Every entry from `GET /nodes/:ref/facets` carries an `origin` — `authored`, `inherited`, or `negated` — and an inherited one names the ancestor it came from in `source`.                                                                   |
| **Lenses**               | A lens IS a node of kind `lens`: `lens.id REFERENCES node(id)`. It has a path, a channel, an inbox, a state, facets of its own, and the proposal gate — because it is a node, not because this milestone re-implemented any of that.        |
| **`lens:` in the language** | One more entry in the `FILTERS` table, so it appears in the completion list, in `lattice://query-reference`, and in the palette's "known filters" line without any of them being edited. `lens:Lens.UI is:blocked` narrows a lens rather than re-typing it. |
| **Evaluation**           | `GET /lenses/:ref/evaluate` returns one page of rows, counts by state category over the **whole** match set, per-group counts when the lens groups, and each row's typed edges — in one request.                                            |
| **HTTP**                 | `GET/POST /lenses`, `GET/PATCH/DELETE /lenses/:ref`, `GET /lenses/:ref/evaluate`, with generated OpenAPI operations, plus `client.lenses.*` in the SDK.                                                                                     |
| **MCP**                  | `lens_create` and `lens_eval`, taking the agent surface from 20 tools to 22. `node_brief` now lists non-`blocks` edges rather than only counting them.                                                                                      |
| **Web**                  | A lens view with the rollup above the list, grouping, live edits, a `save as lens` button in ⌘K, pinned lenses above the tree, and a facet panel that distinguishes authored from inherited from negated.                                   |

One migration, `0007_facet_inheritance.sql`, which applies cleanly to an M3 database. Lenses
needed none: the `lens` table has existed since `0001_init.sql` and the `lens` node kind since
`0002_core_registry.sql`.

1,192 unit and integration tests, up from 1,076 — core 354, web 216, server 186, vcs 175, search
173, mcp 88 — plus 25 Playwright specs against a real browser (4 M1, 5 M2, 2 M3, 12 M4, 2
screenshot capture).

## The design, in four decisions

**Resolution is a database trigger, not service-layer code.** `facets_resolved` is derived, and
after this milestone it is derived by the database alone: `packages/core/src/facets.ts` writes
authored rows and never touches the column. There are already three writers of this graph — the
HTTP server, the MCP server, and the template and migration scripts — and a derived column
maintained by application code is correct exactly as long as every writer remembers. A resolved
set that is silently stale is worse than one that is empty, because search reads it and returns a
confident wrong answer.

The triggers are statement-level with transition tables, because `moveNode` rewrites a whole
subtree's paths in one statement and a per-row trigger would make that quadratic. The sweep walks
the affected subtrees one ltree level at a time, shallowest first, so every node's parent is
already correct when its turn comes — which is what makes inheritance transitive without a
recursive CTE, and it has to be non-recursive because the rule needs both an aggregate and an
`EXCEPT` and a recursive term may contain neither. Rows whose answer did not change are skipped,
so a move that lands somewhere inheriting the same set writes nothing at all.

Negation is total downward, and that falls out of the same shape rather than being a rule on top
of it: inheritance chains through `resolved`, not through authored rows, so a value negated
halfway up is simply absent from everything below. A descendant that re-authors it starts a new
chain from there.

**One column, or the filter means two things.** The bug this milestone is really about is one
query language with two backing stores. `facet:discipline=art` used to read `node_facet` in the
browser and over MCP, and `node.facets_resolved` in the SQL planner — so the same string was right
on two surfaces and empty on the third, and the fix committed in M1 was to point both at
`node_facet`, which was correct then and became the wrong half to keep. Now every surface reads
the resolved column, and the endpoint that shows a person their facets reads it too. The three
cannot disagree, because there is nothing left for them to disagree about.

One consequence reaches past the database and had to be fixed with it. The search corpus projects
`facets_resolved`, so tagging an area changes the search document of every node beneath it while
still writing one event naming only the area. `facet.set` and `facet.removed` therefore joined
`node.moved` and `node.archived` in `SUBTREE_KINDS`; without that, a synced browser would show the
ancestor gaining the facet and every descendant silently not.

**`lens:` resolves at evaluation, and the parser stays pure.** `lens:Lens.UI` compiles to a term
carrying the reference verbatim, and `evaluateLens` splices in the referenced lens's compiled AST
when the query is run. Resolving at parse time was the obvious alternative and it fails twice:
`parseQuery` runs on every keystroke in a browser against an in-memory index with no connection to
anything, so making it asynchronous and fallible for I/O reasons breaks the one property that
index exists to provide — and inlining would freeze a snapshot of the referenced lens into
`lens.compiled`, so editing "UI" would stop changing "UI, blocked", which is precisely the
staleness a reference exists to avoid.

Neither the SQL planner nor the client-side matcher may guess at an unexpanded term. The planner
returns it as a residual, the local provider declares it in `unsupported` and passes through, and
the message matcher answers `false`. A term that quietly matched everything would widen the query,
and a wider answer looks exactly like a correct one.

Cycles are caught by node identity against the expansion stack and raise a `409` naming the whole
loop in path order — `['B','A','B']` for A→B→A — rather than a hang or an arbitrary truncation.
Depth is bounded separately at eight, for a chain that is deep without being circular.

**A lens counts, so an unpushable clause is reported and never post-filtered.**
`PgMessageProvider` fetches candidates and re-checks its residual in JavaScript, which is right
for a result list a UI can annotate: the extra rows are visible and a reader can see them. A lens
does something a search result does not — it counts. The rows are one page and the rollups are
aggregates over the whole match set, so post-filtering the page in JavaScript would leave nine
rows under a heading that said twelve. That is a summary that lies, which is the one thing a
summary must not do.

So `evaluateLens` puts the clause in `unsupported` and applies neither it nor a guess, and the
rows, the rollup, and the groups all describe exactly one set. In practice the only clause that
reaches this on the node corpus is `regex`, for the reason the planner has always given: Postgres
regular expressions are POSIX and this language's are JavaScript's. The web renders the note in
`--color-danger` above the rows, in harder words than the palette uses, because a search box
showing a superset is a list with extra rows in it and a lens showing a superset is a *number*.

## Why a lens is a node, and what that saves

`lens.id REFERENCES node(id)`. That one line is the feature. A lens has a path, a channel, a
conversation, an inbox, permissions, facets, a state, and a place in the tree — because it is a
node with three extra columns rather than a saved filter in a preferences blob. "We should
standardise the icon grid metrics" gets said once in the lens channel instead of three times in
three feature channels, which is the entire reason §4 insists a lens is a real node.

`packages/core/src/lenses.ts` contains no second node-creation path, no second archive path, and
no second rename path. A lens is created by `createNode(kind: 'lens')` plus one INSERT in the same
transaction, and it is archived by `archiveNode`. It therefore inherits the channel, the
`node.created` event, the slug rules, the alias-writing move, and — checked rather than assumed —
**the proposal gate**: an agent asking to delete a lens gets a proposal, because `archiveNode`
gates unconditionally and a lens's channel is a conversation.

`updateLens` is not gated, and that is the same test applied the other way. Changing a query
changes what a view shows and no work at all; it is visible the moment anybody looks and is undone
by changing it back, which is exactly §8.5's criterion.

Two rules keep the results honest. **Results exclude lenses unless the query says `kind:lens`** —
a lens listing other lenses as work is the same category error as a folder appearing inside its
own search results — and the check runs on the *expanded* query, so a lens deliberately built over
other lenses stays one when somebody references it. And **read is not filtered per row**, which is
a decision rather than an omission: read is unrestricted everywhere in this system by design, so a
per-row filter would be dead code pretending to be a security boundary and would disagree with the
three SQL aggregates beside it. The seam is a named predicate applied identically to the page, the
rollup, and the group aggregate; it returns `TRUE`, and if read ever becomes restrictable that is
the one place all three change together.

## The acceptance criteria

Both halves are driven end to end in `apps/web/e2e/facets.spec.ts` and `apps/web/e2e/lenses.spec.ts`,
on the same footing as M1's, M2's and M3's: real Chromium, real bundle, real Fastify, real
Postgres, database consulted directly whenever the claim is about a row.

### 1. A facet set on an ancestor applies to everything beneath it — **met**

`packages/core/test/facets.test.ts` covers the rule itself: inheritance is transitive, a
non-inheritable key stops at the node that carries it, a negation removes the value from a whole
subtree, and a node that re-authors a negated value passes it on from there. `moveNode` re-resolves
the moved subtree under its new parent, and promoting a subtree to a root drops what it used to
inherit. In the browser, `facets.spec.ts` sets `discipline:art` on an area and asserts that a task
three levels below shows it — as an `inherited` chip naming the ancestor, not as one of its own.

### 2. `facet:` finds inherited values, on every surface, identically — **met**

`packages/search/test/pg-inheritance.test.ts` runs the push-down against a real Postgres and
asserts that `facet:discipline=art` returns descendants that were never tagged. The client-side
index gets the same answer for free, because `NODE_DOC_SELECT` projects the same column — pinned
by `apps/server/test/search.test.ts`, which also proves the delta path: one `facet.set` event
produces an upsert for every descendant whose resolved set changed, and a client that applies
those deltas lands on the same corpus as a fresh snapshot.

"Every surface" includes the brief, and that took a correction late in the milestone.
`NodeBrief.facets` carried `direct` — the rows authored on the node — which was right until
inheritance existed and wrong the moment it did: an agent could find a node with
`facet:discipline=art` and then read a brief for it that listed no facets at all, on §8.4's
orienting read. The key is now `resolved` and reads `node.facets_resolved`, so the brief cannot
disagree with the search that found the node. It is one key and not three: provenance needs the
ancestor, not just the word "inherited", and `GET /nodes/:ref/facets` already answers that with
`origin` and `source` on every entry. `negated` stays, because an absence somebody authored is not
derivable from the effective set. The rename is a breaking wire change and is written up in
[`api.md`](./api.md).

### 3. A lens is a node with a query, a path, and a conversation — **met**

`POST /lenses` creates the node, its channel, its `lens` row, and its events in one transaction;
`packages/core/test/lenses.test.ts` induces a failure in the second INSERT and asserts that no node
survives it. The browser test types a query in ⌘K, presses ⌘↵, and asserts that what comes back is
a node — it has a path, it appears in the tree, and one click from its results is a channel that
takes a message.

Being a node also means an agent's `DELETE /lenses/:ref` is gated and becomes a proposal, so the
proposal panel is drawn above the results as well as on the conversation face. A lens opens on its
results; drawing the panel only on the other face put the one thing waiting on the reader on the
one page they had no reason to open. It renders nothing when nothing is pending, so no lens that
has no proposal looks any different.

### 4. A lens answers across every branch, with counts over the whole set — **met**

The end-to-end lens spec builds a tree whose UI work is scattered across `Design`, `Art` and
`Engineering`, and asserts that one lens returns rows from all three with a rollup that matches
what Postgres reports for the whole match set rather than for the page. Grouping regroups the same
answer under headings without changing the total. A state change made through the API moves a
count between categories in an open browser over the socket, with no reload.

### 5. `lens:` names a lens inside another query, and stays live — **met**

A referring lens is evaluated, the base lens is then edited, and the referring lens's answer
changes — the test that pins why expansion happens at evaluation rather than at parse time. The
lens page shows the expanded query in its `ran:` line, and the ⌘K palette shows the same term as
`unsupported`, which is the contrast: the same string, answered where the row is one join away and
declared where it is not.

Declaring it has to survive a `-`, and it did not. An unsupported clause compiles to "matches
everything" so results stay a superset, and the enclosing `not` then inverted that to "matches
nothing" — so `-lens:Lens.UI` returned zero nodes beside a palette note saying the clause had not
been applied, which is the worst pairing available: a confident empty answer next to an admission
that it could not be computed. The matcher's `not` now passes its child through whenever compiling
it declared anything, and the declaration still propagates. It is the subtree and not just a bare
child, because `NOT (unsupported ∧ supported)` collapses to `NOT supported`, which is *narrower*
than the truth. This shape predated the milestone — `-has:blocker` and `-body:` had it since M1 —
and `lens:` is what made it reachable in ordinary use; all three are pinned in
`packages/search/test/local.test.ts`. The server-side evaluator never shared it: `planQuery` hands
back a `not` whose child could not be planned as a residual, so the predicate stays `TRUE` and the
clause is declared, which `packages/search/test/pg.test.ts` now asserts rather than assumes.

## Deliberately absent

- **A `GET /search` over the node corpus.** `planQuery` can now target nodes and a `PgNodeProvider`
  is a short file, but nothing asked for one and `LocalNodeProvider` serves the client path. M1's
  rough edge — a bare `curl` user gets message hits and no node hits — is unchanged. If it lands,
  `evaluateLens`'s page query is the shape to lift.
- **A `group_by` override at evaluation time.** `lens_eval` accepts one for the inline form only;
  the route does not accept one at all, so the picker writes the saved value. "Show me UI grouped
  by path just this once" is a `LensTarget` variant carrying the override, and is about five lines
  whenever somebody wants it.
- **Group-scoped paging.** Rows are ordered globally and carry their group keys, so a client
  buckets the page it holds. "Next twenty in *this* group" needs a cursor per group, which is not
  worth it for a list this size.
- **A materialised lens.** §12 says the materialisation strategy should be chosen after seeing real
  trees. A lens is three aggregates and a keyset page against an indexed column, evaluated on
  demand; nothing is cached and nothing can go stale.
- **A graph UI.** Typed edges are now visible — as chips on a lens row and with a direction in the
  node page's edge panel — and that is the whole of it. `blocks` still gets the panel it had; the
  rest read as "→ implements", not as a canvas.
- **Boards, sprints, lanes, swimlanes.** Unchanged from M1, and this is the milestone where the
  claim gets tested rather than restated: a board is a lens with a `group_by` and a sprint is a
  `milestone:` facet plus a lens, and neither needed a schema change. A lens view with columns you
  drag work between would put place, aspect, and dependency back in one container.
- **Plugins, real VCS integrations, the CLI.** Unchanged from M1 — see
  [`milestone-1.md`](./milestone-1.md).

## Known rough edges

**A lens over a large tree pays a sort.** `node.updated_at` has no index, and the page query orders
by `(updated_at DESC, id DESC)`. Fine at studio scale; that pair is the index if it ever is not.

**Flipping `facet_key.inheritable` re-resolves the whole forest, once per key.** The trigger is
row-level, so a statement that flips the flag on three keys pays three full sweeps. It is the
honest implementation of a flag whose meaning is "every descendant of every node carrying this key
gains or loses a value", and it is a flag that changes approximately never — but it is not
incremental and nothing warns you.

**`facets_resolved` has no `CHECK` constraint.** It is trigger-maintained and no application code
has a path to it, so a shape constraint would be noise today. If a future writer ever needs one,
`CHECK (jsonb_typeof(facets_resolved) = 'object')` is the cheap guard.

**The lens view asks for its maximum page and says when there is more.** 200 rows, then "Showing
the 200 most recently touched. The counts above are over all N." A lens is read by scrolling and
the rollups already describe the whole set, so this is a bounded payload rather than a navigation
gap — but there is no "next page" control, and a lens matching a thousand nodes shows you two
hundred of them.

**A lens can only be created from ⌘K.** `n` in the tree makes a node, not a lens. Making one from a
tree row would need a kind picker in the create row.

**Group totals can exceed the row count, and the UI has to explain it.** A facet is multi-valued,
so a node tagged `art` and `eng` appears under both headings and is not deduplicated — hiding it
from one would make that group's rollup disagree with the rows beneath it. There is a banner
saying so in words, which is the right answer and is still a banner.

**Running the end-to-end suite still dirties the working tree**, unchanged from M2: it regenerates
`docs/screenshots/`.

**Everything M1, M2 and M3 listed as rough is still rough**, except the facet-inheritance gaps
noted in all three, which are what this milestone was.
