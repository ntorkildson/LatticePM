# Decisions and divergences from the v1 design doc

Where this repo departs from the design doc, here is what changed and why. Three of these came
from the studio after the doc was written and override it outright; the rest are reconciliations
found while building.

This file covers the whole tree: the schema and the domain service, and — since the workstream
branches landed — the MCP layer that was recorded separately in `docs/mcp.md` while `apps/mcp`
was still on its own branch. The API and SDK layers keep their own file,
[`api.md`](./api.md), because it is as much a contract for the clients as a record of decisions.
Practical documentation lives with the code: [`apps/server/README.md`](../apps/server/README.md),
[`apps/mcp/README.md`](../apps/mcp/README.md), [`apps/web/README.md`](../apps/web/README.md), and
[`packages/sdk/README.md`](../packages/sdk/README.md).

A few decisions here are struck through. They were made on a branch, were correct in isolation,
and were reversed when the other branches became visible. They are recorded rather than edited
out, because "why is there no second parser" is a question the next person will ask.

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
literal state is the _less_ commonly filtered column — `is:live` and every rollup read the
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

### Sibling order lives in `@lattice/schema`, not in `packages/core`

Fractional indexing (`sortKeyBetween` and friends) started in `packages/core`, because the server
computes a key when it appends a new last child. The web client then needed the same function: a
drag computes the key for the drop position in the browser and sends it to `POST /nodes/:ref/move`.

A browser cannot import `packages/core` — it pulls in Drizzle and `pg` — and a second copy in the
SDK would be a second implementation of an invariant that has to match the server's byte for byte.
So the algorithm moved down to `packages/schema`, which is pure and dependency-free, and core
re-exports the same names so nothing that already imported them had to change.

## The MCP layer (§8)

What departs from §8 of the design doc, and from what the earlier workstreams' handovers implied.

### The M1 tool set is `tree`, `node_get`, `node_brief`, `node_create`, `search`, `changelog`

§8.6 lists `tree`, `node_get`, `node_create`, `channel_read`, `channel_post`, `search`, and defers
`node_brief`. Two swaps.

`channel_read` and `channel_post` are impossible: D3 took chat out of M1, and there are no message
endpoints to adapt. `node_brief` takes their place because it is the tool the whole §8 posture is
built around — "an agent must be able to orient on a node in two or three calls" is not achievable
with `tree` plus `node_get`, which between them answer neither "what is blocking this" nor "what
has happened here". `changelog` is added for the same reason §7.4 gives: an agent that wakes up
hourly is a client that has been disconnected for an hour, and without a cursored feed it has to
diff the world.

Everything else in §8.2 is unbuilt and unstubbed. A tool that exists and does nothing costs an
agent a call to find out.

### `node_brief` is a service method, not MCP code

§7.1 is explicit that a computation an MCP tool needs is a service method with a name and a test.
So the brief is `packages/core/src/brief.ts` and `LatticeService.getNodeBrief`, and the tool and
the `lattice://node/<path>` resource are two serialisations of it. `GET /nodes/:ref/brief` is a
route away whenever the web client wants the same summary — which it will, because "what is
blocking this and what changed" is not an agent-specific question.

It is now that route, and `LatticeClient.nodes.brief()` besides. `queryNodes`
(`packages/core/src/query.ts`) was added on this branch for the same reason — `search` needed a
structured read — and was **deleted on merge**: with `@lattice/search` mounted, nothing called it,
and two ways to ask the database which nodes match is the drift this rule exists to prevent. What
replaced it is `readNodeCorpus` (`packages/core/src/corpus.ts`), which is not a query at all: it
takes no filter and returns every node, because the thing that filters is the search module.

### The brief is camelCase, and the doc's sketch is snake_case

§8.4's example uses `by_state`, `pinned_decisions`, `last_message_at`. The wire codecs in
`@lattice/schema` are camelCase with ISO date strings, and the HTTP API and SDK already speak that.
One JSON dialect across every surface beats matching a sketch: an agent that reads a node from
`/nodes/:ref` and a brief from MCP should not have to translate between two spellings of the same
field.

`by_state` also became `byCategory`, because under D2 a rollup by literal state is meaningless
across disciplines — that is the whole reason categories exist.

### The brief has no decisions and no digest, and says nothing about them

§8.4 includes `pinned_decisions` and an activity digest built from the channel. D3 removed chat from
M1. Rather than emit empty arrays — which assert that nobody has decided anything — those keys are
absent, and `activity` is built from the event log instead: a 7-day count, the last event time, and
the last N events summarised to one line each. That is the honest version of "what has been
happening here" when there is no conversation to summarise.

Inherited facets are absent for the same reason: resolution was M2's other half, so `facets.direct`
was the whole truth. _(M4 note: resolution landed and this stopped being true. `facets.direct` is
still authored rows only, which now makes the brief the one surface that disagrees with `facet:`
about what applies to a node. It is recorded as a rough edge in
[`milestone-4.md`](./milestone-4.md) rather than fixed there, because the fix changes the wire
shape.)_

### `tree` returns text, not JSON

§8.2 describes the return as "subtree outline: path, title, state, assignee, child count, state
rollup per node" without prescribing an encoding. A fifty-node subtree as nested JSON spends most
of its bytes on braces and on field names repeated fifty times. An indented outline carries the
same information in a third of the tokens and reads correctly whether the consumer is a model or a
person tailing a log. Every other tool returns JSON, because the rest of them have structure worth
addressing.

Relatedly: no tool response carries a `structuredContent` copy alongside its text. The MCP SDK
supports it, and it would double the payload for clients that render both.

### `lattice://registry` instead of `lattice://taxonomy`

§8.3 gives `lattice://taxonomy` as the facet registry. Under D2 states are user-defined too, and an
agent that can enumerate facet values but not state keys is still guessing half the time. The
resource covers workflows and their states, node kinds, and the facet vocabulary. The doc's
argument for it is unchanged and is the reason it exists: publish the vocabulary or agents invent
one.

### ~~`path:` with no wildcard means the subtree~~ — reversed on merge

§6.4 shows `path:Game.Inventory.**` and `path:Game.*.UI`, and says nothing about a wildcard-free
`path:`. The MCP branch read it as subtree containment — the same as `in:` — on the reasoning that
an agent writing `path:Game.Inventory` means the inventory work, not one row.

`@lattice/search` had already decided otherwise: a wildcard-free `path:` is a substring of the
whole path, and `in:` is the subtree operator. That is the better split, so `apps/mcp` moved. Two
spellings of one filter is a wasted filter, the substring reading is not otherwise reachable
(`path:Contro` finds `ControllerNav`), and `in:` is one keystroke longer. The agent that writes
`path:Game.Inventory` still gets the whole subtree, because every descendant's path contains it.

### ~~`state:` accepts a category name~~ — reversed on merge

§6.4's `state:done` predates D2, where `done` is a _category_ and the literal state might be
`merged` or `approved`. The MCP branch made `state:X` match a category when `X` was one of the
five, and a literal state key otherwise.

`@lattice/search` keeps `state:` strictly literal and never validates it against any list, which
is the better rule and now the only one. A studio may legitimately name a literal state `done`;
under the interim reading there was then no way to ask for it, and one string quietly meant two
things depending on the spelling of somebody else's workflow. The category has always had its own
spelling — `is:done` — and `lattice://query-reference` now says so in the sentence next to it.

### Authentication happens once, at startup

§8.1 says the server authenticates as an agent principal using a scoped API token, which it does —
but an MCP session is a process started with a credential in its environment, not a stream of
requests each carrying one. There is no second identity to discover mid-session, so the token is
resolved at boot and the process refuses to start if it is bad. Authorisation is still per call:
every tool passes the principal to a service method and every service method calls `authorize()`.
A principal disabled mid-session is refused on its next call, which `test/auth.test.ts` proves.

`hashToken` was duplicated from `apps/server/src/auth.ts` on the MCP branch rather than imported,
because an MCP adapter that depends on the HTTP adapter is the loop §7.1 forbids, and that comment
asked for an extraction if a third adapter ever needed it.

**On merge it did not wait for a third.** Two adapters authenticating the same credential is
already one implementation too many: the token is one thing — §8.1's scoped API token, the same
row, the same digest, minted by the same script — and a security primitive that exists twice is a
primitive that gets improved once. Hashing, minting, revoking, and verification now live in
`packages/core/src/tokens.ts`, and both adapters keep only their own refusal: a 401 with the HTTP
error envelope on one side, a line on stderr and a non-zero exit on the other.

It is in `packages/core` rather than a new `packages/auth` because the `api_token` table and
`getPrincipal` are already reachable there and everything in the file is a pure function of a
string and an `Executor`. §13's boundary is untouched — a bearer header, a `?token=` parameter,
and `LATTICE_MCP_TOKEN` all reduce to an opaque string before they reach it, and no request
object, framework, or socket is involved.

### Search: an interim parser and provider, both deleted on merge

While `@lattice/search` was on another branch, `apps/mcp` shipped its own §6.4 parser
(`src/search/parse.ts`) and its own node provider over `LatticeService.queryNodes`
(`src/search/core-provider.ts`). The reasoning was sound in isolation: `apps/server` could answer
`unavailable` and let a client feature-detect, but a tool that returns nothing is a tool an agent
stops calling and never finds out has started working.

The reasoning stopped being sound the moment both branches were in one tree, and the merge proved
it with the worst possible example. **The two parsers disagreed about `is:open`.** The MCP parser
read it as "not done and not dropped"; `@lattice/search`, the HTTP server, `docs/workflows.md`,
and the root README read it as the `open` **category**, with the union spelled `is:live`. An agent
that learned the language from `lattice://query-reference` and handed a query to a colleague would
have got a different list from the same string, and neither of them could have seen why.

So both files are gone and the settled semantics are the merged repo's:

- **`is:open` is the `open` category** — filed, not started. "Still live work" is `is:live`
  (open, active, or blocked), and `is:closed` is its complement. `LIVE_CATEGORIES` in
  `@lattice/schema` is the single definition both come from.
- **`state:` is always a literal workflow state key**, never checked against the category list.
  The MCP parser mapped `state:done` onto the `done` category, which is convenient right up to
  the studio that names a literal state `done` — after which there is no way to ask for it, and
  one string means two things. `is:done` is the category, and it always was.
- **A wildcard-free `path:` is a substring of the whole path**, not a subtree. The MCP parser
  collapsed `path:X` onto `in:X`, which threw away the substring reading entirely and left two
  spellings of one filter. `path:Contro` finding `ControllerNav` is worth having, and `in:` is
  right there for subtrees.

The last two were rulings the MCP parser made that `@lattice/search` had made differently. In both
cases the search module's version is the better one, so `apps/mcp` moved rather than the module.

What is mounted now is `SearchService` over a `LocalNodeProvider` fed by
`LatticeService.readNodeCorpus` (`apps/mcp/src/search/engine.ts`). §6.2 puts node search in an
in-memory index rather than in SQL, and that is a decision about the index and not about the
browser: an MCP server beside the database is as entitled to it as a browser is, and a real
JavaScript `RegExp` comes with it. The corpus is re-read on every query so an agent finds the node
it created in the previous call, and the read is an ordinary authorised service call, so `search`
refuses a principal disabled mid-session like every other tool.

The refusal rule survives the swap, moved up one layer. `@lattice/search` reports clauses a
provider could not evaluate on the batch and keeps going, which is right for a UI that can render
a warning beside the list; there is nothing beside a tool result, so `apps/mcp` turns a non-empty
`unsupported` into an error naming the clause. Parser diagnostics get the same treatment: the
module drops an unreadable term and reports it, and the tool refuses the query instead, because a
dropped term _widens_ the result set and a wider answer looks exactly like a correct one.

What the swap cost, stated plainly: `has:blocker` and `body:`/`has:body` are no longer answerable,
because `blocks` edges and node bodies are not in the node corpus (§6.3). They are refused, not
guessed at, and `node_brief` lists a node's live blockers in one call. What it gained: `|`,
`/regex/`, `from:`, `title:`, `objective:`, `before:`/`after:`, `is:live`/`is:closed`, real
ranking, and one language.

### The node corpus projection moved into `packages/core`

`apps/server` owned the SELECT that turns nodes into search documents, because it served
`GET /search/snapshot`. `apps/mcp` needs the same documents and must not import from the HTTP
adapter (§7.1), so the projection is now `readNodeCorpus` / `readNodeDocs` in
`packages/core/src/corpus.ts` and both adapters read through it. Two SELECTs that have to agree
forever about what a node looks like to an index is exactly the shape of the bug this whole
document is about.

Moving it surfaced one: the projection read `node.facets_resolved`, which is M2 work and is `{}`
on every row today, so `facet:discipline=art` — the design's own example query — matched nothing,
silently, on the client index and then on the MCP one. The corpus now aggregates the direct facets
from `node_facet`, and inheritance will widen that rather than switch it on.

That fix landed while the web client was on its own branch, and the web branch had been built
against the broken behaviour: the search palette, the facet panel, and the registry page each said
in so many words that `facet:` was not live. Corrected on the web merge. **Direct facets work in
search — in the browser index and over MCP. Inheritance is what is missing**, so a child does not
match a facet its parent carries, and that is what the palette now says.

`packages/core` gains a dependency on `@lattice/search` for the `NodeDoc` type. That is a
vocabulary, not a transport: `@lattice/search` is a pure library over `@lattice/schema` with no
driver, no socket, and no framework, and the alternative is a second definition of an indexed node.
The eslint boundary is unchanged and still green.

### Facet resolution is a database trigger, not service-layer code (M4)

The entry above says inheritance "will widen" the direct facets the corpus reads. Migration 0007
did the opposite and better thing: `node.facets_resolved` became real, and both surfaces went back
to reading it. The rule is the doc's (§12) —
`resolved(n) = inherited(n) + own positive − own negated`, where `inherited(n)` is the parent's
_resolved_ set filtered by `facet_key.inheritable`.

Chaining through the parent's resolved set rather than through authored rows is what makes negation
total: a value struck out on a node never reaches anything beneath it, which is the only thing
"this subtree does not carry it" can usefully mean. Inheritability governs propagation only — a
node's own facets are in its own resolved set whatever the flag says, so a non-inheritable key tags
exactly the node somebody tagged.

**It lives in the database because there are already three writers of this graph** — the HTTP
server, the MCP server, and the template and migration scripts — and nothing stops a fourth from
being a psql session during an incident. A derived column maintained by application code is correct
exactly as long as every writer remembers, and a resolved set that is silently stale is worse than
one that is empty: `{}` makes a query return nothing, which somebody notices, while a stale set
makes it return the wrong rows, which nobody does. `packages/core` therefore asserts authored rows
and never writes the resolved column at all.

The recompute is a level sweep over the affected subtree — `<@` for membership, `nlevel(path)` for
order, one set-based UPDATE per level, parents before children. Not a recursive CTE, whose
recursive term may contain neither aggregates nor `EXCEPT`, and this rule needs both. The triggers
are statement-level with transition tables, because `moveNode` rewrites a whole subtree's paths in
one statement and a per-row trigger would make that quadratic.

One consequence reaches past the database. The corpus projects `facets_resolved`, so a facet set on
an ancestor changes every descendant's search document while still writing one event — which is why
`facet.set` and `facet.removed` joined `node.moved` and `node.archived` in `SUBTREE_KINDS`. Without
that, a synced browser would show the ancestor gaining the facet and every node beneath it silently
not.

`GET /nodes/:ref/facets` now returns the effective set with an `origin` on every entry —
`authored`, `inherited` (naming the nearest ancestor that authored it and still carries it), or
`negated`. The endpoint and `facet:` search read the same column, so they cannot disagree; the
previous arrangement, where one read `node_facet` and the other read `facets_resolved`, is the
mistake this whole document is about.

### `lens:` resolves at evaluation, and a lens reports what it could not apply (M4)

Two decisions in the lens work were close enough to go either way, so both are written down.

**The parser stays pure.** `lens:Lens.UI` compiles to a `field: 'lens'` term carrying the reference
verbatim; `evaluateLens` in `packages/core` splices in the referenced lens's compiled AST at
evaluation time. Resolving at parse time was the obvious alternative and it fails twice: it makes
`parseQuery` — which runs on every keystroke in a browser, against an in-memory index with no
connection to anything — asynchronous and fallible for I/O reasons, and it freezes a snapshot of
the referenced lens into `lens.compiled`, so editing "UI" would stop changing "UI, blocked". A
reference exists precisely to avoid that staleness. Neither the SQL planner nor the client-side
matcher may guess at an unexpanded term: the planner returns it as a residual and the local
provider declares it in `unsupported`, because a term that quietly matched everything would widen
the query and a wider answer looks exactly like a correct one. Cycles are caught by node identity
against the expansion stack and raise `CycleError` naming the whole loop in path order; depth is
bounded separately at eight for a chain that is deep without being circular.

**Unpushable clauses are reported, not post-filtered.** `PgMessageProvider` fetches candidates and
re-checks the residual in JavaScript, which is right for a result list a UI can annotate. A lens
does something a search result does not: it counts. The rows are one page and the rollups are
aggregates over the whole match set, so post-filtering the page in JavaScript would leave nine rows
under a heading that said twelve — a summary that lies, which is the one thing a summary must not
do. So `evaluateLens` reports the clause in `unsupported` and applies neither it nor a guess, and
the rows, the rollup, and the groups all describe exactly one set. In practice the only clause this
reaches is `regex`, for the reason the planner has always given: Postgres regular expressions are
POSIX and this language's are JavaScript's.

**Results exclude lenses unless the query says `kind:lens`.** A lens listing other lenses as work
is the same category error as a folder appearing inside its own search results. The check runs on
the EXPANDED query, so a lens deliberately built over other lenses stays one when somebody
references it.

**Read is not filtered per row, and the reason is in `packages/core/src/lenses.ts` beside the code
that does not do it.** Read is unrestricted in this system by design — `GRANTABLE_ACTIONS` has no
`read` entry and `scopedAuthorizer`'s first rule never attenuates one — so a per-row filter would
be dead code pretending to be a security boundary, and worse, it would disagree with the three SQL
aggregates beside it. The seam is a named predicate applied identically to the page, the rollup,
and the group aggregate; it returns `TRUE`, and if read ever becomes restrictable that is the one
place all three change together.

### A lens is a view of a node, so `channel` became addressable (M4)

`#/n/Lens.UI` already pointed at a lens before there was anything to show there — a lens is a node,
so it had a page from the moment the kind existed. What it needed was a *view*, not a second page,
and giving it one would have meant two places that both have to know how a node is renamed.

So `NodeView` gained `'lens'`, and **which face shows first depends on the node's kind**: a lens
opens on its results, everything else on its conversation. That resolution happens in `NodePage`,
where the kind is known, and deliberately not in the router — a router that had to know a node's
kind would have to fetch one, and parsing a URL would stop being synchronous.

That forced one change to the router worth writing down, because it altered a URL shape that had
been stable since M1. `channel` used to be dropped on the way in *and* on the way out:
`parseRoute('#/n/X/channel')` returned no view, and `nodeHref(x, { view: 'channel' })` returned
`#/n/X`, on the reasoning that `#/n/X` already said it. For a lens that reasoning fails — the
conversation would have no URL at all, because the hash would parse back to "no view", which for a
lens means the results. So a view somebody **named** now round-trips, all four of them, and only an
**absent** view is absent. `nodeHref('Game')` is unchanged, which is the form every existing caller
uses.

### A lens edit is committed, not continuous — with a local preview (M4)

A lens is a node and its edits are events on a channel, so PATCHing per keystroke would fill that
channel with `lens.updated` from somebody typing. The query field therefore parses on every
keystroke and saves on Enter, reverts on Escape.

The gap that leaves — a query box that does not answer while you type — is filled locally rather
than by relaxing the rule. The whole node corpus is already in the browser, so while the draft
differs from what is saved the field shows a match count from a synchronous scan of the client
index, labelled as a preview. The authoritative answer stays the server's, because only it can
count a set larger than the page and only it resolves `lens:`. Same components as ⌘K — literally
the same `QueryUnderlay` and `ParseErrors`, extracted rather than copied, because the promise of
one query language is that a malformed `in:Game..Audio` is explained the same way wherever it is
typed.

### The facet invalidation is broad on purpose, and the narrow one was a bug (M4)

`facet.set` names ONE node and, since migration 0007, changes the resolved set of that node's whole
subtree. The browser's invalidation planner has no ancestry — it knows a node's cached parent and
nothing above that — so "is the open node beneath the tagged one" is a question it cannot answer.
The precise-looking version, invalidating only the tagged node's facet panel, left a task showing
the facets it had before somebody tagged its area: stale, silent, and fixed only by a reload. It
was found by an end-to-end test on the first run, not by reading the code.

So `{ kind: 'facets' }` carries no node id and invalidates every open facet panel, of which there
is at most one. The same trade, for the same reason, produced `lensResults`: a lens is a query over
the whole tree, so a node created in `Art` or a state moved in `Engineering` can change its answer,
and working out *which* lenses an event touches means running every lens's query against the
changed node in the browser on every event — a matcher this planner does not have and should not
grow. It is affordable because an evaluation query is only mounted while somebody is looking at a
lens, and React Query refetches only active queries, so "every open lens evaluation" is "the one on
screen, if there is one".

### Group totals may exceed the row count, and the UI says so rather than hiding it (M4)

A facet is multi-valued, so a node tagged `art` and `eng` belongs to two groups and is rendered
under both headings. Deduplicating it into the first heading would make that group's rollup
disagree with the rows beneath it, which is the one failure a summary must not have. A group with
no rows on the current page keeps its heading, its rollup, and a "none on this page" note, for the
same reason: the rollup is over the whole match set and the rows are one globally-ordered page, so
a heading that vanished would read as zero.

`unsupported` gets harder wording on a lens than in the palette, and the twin function
(`describeEvaluatedUnsupported`) is a twin rather than a caller because the server sends formatted
source strings — a lens's compiled AST is deliberately not on the wire. A search box showing a
superset is a list with extra rows a reader can see; a lens showing a superset is a *number*, and a
wrong number is the one thing on that page nobody can see through.

## Things left undone, deliberately

### In the MCP layer

- **The mutation tools** (`node_update`, `node_move`, `link`, `facet_set`, `assign`). Worth
  building against real data (§8.6), and `node_move` in particular is a destructive operation that
  needs the proposal flow below before it is exposed at all.
- **Proposals for destructive operations.** §8.5's guardrail has nothing to guard yet, because
  archive, move, and bulk state changes are not in the M1 tool set. When they arrive, they arrive
  as human-confirmed proposals — and the gate belongs in the service layer, keyed on the
  principal's kind, so the CLI and every future adapter inherit it. An MCP-only confirmation
  prompt would be a second behaviour and a bypass waiting to happen. Written down at the top of
  `apps/mcp/src/server.ts` where the next person adding a tool will read it.
- **`whats_next`.** It is a ranking, and ranking without real data is guessing. It is also a
  service method when it lands, not an MCP tool with logic in it.
- **Idempotency keys.** §7.4 gives MCP tool calls an `idempotency_key` field. The one write in the
  M1 tool set is `node_create`, whose retry produces a slug conflict rather than a duplicate, so
  the field would be inert. The HTTP layer's `idempotency_key` table is there when the mutation
  tools land.
- **Subscriptions.** MCP resource subscriptions over the `LISTEN/NOTIFY` bus are a natural fit for
  `lattice://node/<path>`, but an agent polling `changelog` from a cursor is the same information
  with no connection to keep alive.

This list is M1's, and later milestones closed most of it — the mutation tools and the proposal
gate landed in M3, `lens_create` and `lens_eval` in M4. It is kept as written for the same reason
the struck-through decisions above are: the reasoning for deferring something is worth more than
the list is.

Things the API and SDK layers left undone are in [`api.md`](./api.md); what each milestone as a
whole does not contain is in [`milestone-1.md`](./milestone-1.md) through
[`milestone-4.md`](./milestone-4.md), each of which is the state of everything the ones after it
did not touch.

## Open questions the doc raised that this workstream did not answer

- **"lore"** in "Git/lore/perforce" — still unidentified. Nothing in M1 is blocked by it.
- **Perforce trigger versus polling** — an integration question, untouched here.
- **The codename** — `lattice` is baked into package names and the `lattice://` MCP resource
  scheme. Renaming gets more expensive with each workstream.
