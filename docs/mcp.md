# The MCP layer: decisions and divergences

Workstream: `apps/mcp`, Milestone 1. What departs from §8 of the v1 design doc and what the
earlier workstreams' handovers implied, in the same spirit as [`decisions.md`](./decisions.md) and
[`api.md`](./api.md) — merge them when the branches land together.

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

`queryNodes` (`packages/core/src/query.ts`) was added for the same reason: `search` needs a
structured read, and a read that lives in the adapter is a read the REST API cannot have.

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

### `path:` with no wildcard means the subtree

§6.4 shows `path:Game.Inventory.**` and `path:Game.*.UI`, and says nothing about a wildcard-free
`path:`. An agent that writes `path:Game.Inventory` means the inventory work, not one row, so it
is treated as subtree containment — the same as `in:`. `path:Game.Inventory.*` is how to ask for
the children alone. Documented in `lattice://query-reference` so the behaviour is discoverable
rather than folkloric.

### `state:` accepts a category name

§6.4's `state:done` predates D2, where `done` is a _category_ and the literal state might be
`merged` or `approved`. So `state:X` matches a category when `X` is one of the five, and a literal
state key otherwise. Without this, a query written by anyone who has not read that studio's
workflows matches nothing.

### Authentication happens once, at startup

§8.1 says the server authenticates as an agent principal using a scoped API token, which it does —
but an MCP session is a process started with a credential in its environment, not a stream of
requests each carrying one. There is no second identity to discover mid-session, so the token is
resolved at boot and the process refuses to start if it is bad. Authorisation is still per call:
every tool passes the principal to a service method and every service method calls `authorize()`.
A principal disabled mid-session is refused on its next call, which `test/auth.test.ts` proves.

`hashToken` is duplicated from `apps/server/src/auth.ts` rather than imported, because an MCP
adapter that depends on the HTTP adapter is the loop §7.1 forbids. The two must stay
byte-compatible; the MCP test suite mints its token with the HTTP server's `issueToken` so that
they cannot silently diverge. If a third adapter needs it — the CLI — extract a `packages/auth`
instead of copying it again.

### Search: an interim provider, not an honest empty answer

`apps/server` mounts `emptySearchProvider` and reports `unavailable` while `@lattice/search` is on
another branch, which is right for an HTTP endpoint a client can feature-detect. It is wrong for an
agent: a tool that returns nothing is a tool the agent stops calling, and it will never find out
that the tool started working.

So this package mounts an interim provider over `LatticeService.queryNodes`, behind the identical
§6.1 interface, with the rule that makes it safe: **a clause it cannot evaluate is refused with a
message naming it, never dropped.** `/regex/`, `|`, `has:decision`, `from:`, `after:`, `before:`
all error. An empty result therefore always means "nothing matched", which is the property an agent
has no way to verify for itself.

It is a provider, not an engine: no index, no ranking (§6.5 belongs to `@lattice/search`; results
come back in path order and claim no relevance), no message corpus. Swapping it out is
`createMcpServer({ search, parseQuery })` plus deleting two files.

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
