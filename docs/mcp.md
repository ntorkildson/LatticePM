# The MCP layer: decisions and divergences

Workstream: `apps/mcp`, Milestone 1. What departs from §8 of the v1 design doc and what the
earlier workstreams' handovers implied, in the same spirit as [`decisions.md`](./decisions.md) and
[`api.md`](./api.md).

This branch has since been merged into the integrated tree, and three of its decisions were
reversed on the way in — the interim search parser, the interim node provider, and the duplicated
`hashToken`. Each was correct in isolation and wrong once the other branches were visible. The
reversals are recorded here rather than edited out, because "why is there no second parser" is a
question the next person will ask.

Practical documentation lives with the code: [`apps/mcp/README.md`](../apps/mcp/README.md) for the
tools, the resources, the token, and how to point a client at it.

## Divergences from the design doc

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

Inherited facets are absent for the same reason: resolution is M2, so `facets.direct` is the whole
truth.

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
`path:`. This branch read it as subtree containment — the same as `in:` — on the reasoning that an
agent writing `path:Game.Inventory` means the inventory work, not one row.

`@lattice/search` had already decided otherwise: a wildcard-free `path:` is a substring of the
whole path, and `in:` is the subtree operator. That is the better split, so `apps/mcp` moved. Two
spellings of one filter is a wasted filter, the substring reading is not otherwise reachable
(`path:Contro` finds `ControllerNav`), and `in:` is one keystroke longer. The agent that writes
`path:Game.Inventory` still gets the whole subtree, because every descendant's path contains it.

### ~~`state:` accepts a category name~~ — reversed on merge

§6.4's `state:done` predates D2, where `done` is a _category_ and the literal state might be
`merged` or `approved`. This branch made `state:X` match a category when `X` was one of the five,
and a literal state key otherwise.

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

`hashToken` was duplicated from `apps/server/src/auth.ts` on this branch rather than imported,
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

`packages/core` gains a dependency on `@lattice/search` for the `NodeDoc` type. That is a
vocabulary, not a transport: `@lattice/search` is a pure library over `@lattice/schema` with no
driver, no socket, and no framework, and the alternative is a second definition of an indexed node.
The eslint boundary is unchanged and still green.

## Things left undone, deliberately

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
