# @lattice/mcp

The MCP server. Tools and resources over `@lattice/core`, for agents. Milestone 1.

It calls `packages/core` **directly**. It is a sibling of the HTTP server, not a client of it: no
loopback through Fastify, no `@lattice/sdk`, no second copy of any rule. That is design doc §7.1,
and it is the reason this server was cheap to ship at all — it is tool registration over service
methods that already exist and are already tested.

**No domain logic here, ever.** If a tool needs to compute a rollup, a brief, or a ranking, that
computation is a service method in `packages/core` with a name and a test, and the REST API can
expose it too. `node_brief` is exactly that: `packages/core/src/brief.ts` builds it, this package
serialises it. The moment an agent can do something a human cannot because it was implemented in
the wrong file, there are two behaviours to debug instead of one.

## The design constraint everything here answers to

An agent must be able to orient on a node in **two or three calls** (§8.1). The failure mode this
exists to avoid is the file-based tracker, where an agent burns thousands of tokens grepping
directories to reconstruct what a human sees in a glance. So every tool returns shaped, summarised
data — rollups, counts, one-line event summaries, top-N — and never a raw dump. If a tool's
natural response is "here are 400 rows", the tool is wrong.

Three rules, applied everywhere in `src/format.ts`:

1. **Omit what is empty.** No key means nothing there. `"blockers": []` costs tokens to say
   nothing.
2. **Summarise rather than dump.** An event payload is eight fields; `"state todo -> in_progress"`
   is the part a reader needs. The full payload is one `changelog` call away.
3. **Outline where a human would draw a tree.** `tree` returns indented text, not nested JSON,
   because the JSON spends half its bytes on braces and field names repeated per node.

JSON goes out minified. Whitespace in a machine-to-machine payload is tokens spent on nothing.

## Running it

```bash
export DATABASE_URL=postgres://lattice:lattice@127.0.0.1:5433/lattice
pnpm db:migrate
pnpm --filter @lattice/server token -- --handle inv-pm --kind agent --name claude   # once
export LATTICE_MCP_TOKEN=lat_...
pnpm --silent --filter @lattice/mcp start
```

`--silent` is not decoration. In stdio mode the protocol owns stdout and pnpm prints its own
`> @lattice/mcp@0.1.0 start` banner there, which puts two non-JSON lines ahead of the first
JSON-RPC frame. Keep the flag anywhere an MCP client launches this.

The token is the same credential the HTTP server takes, from the same `api_token` table, hashed
the same way. One token type to mint; revoking it closes both doors.

For local poking before any token exists, `LATTICE_AUTH_MODE=dev` acts as the agent principal
named by `LATTICE_MCP_PRINCIPAL` (default `mcp-agent`), created on demand. It warns on stderr
every start. Writes made that way are still attributed to that principal in the event log — dev
mode is a shortcut past authentication, not past attribution.

### Configuration

| Variable                       | Default              | Meaning                                           |
| ------------------------------ | -------------------- | ------------------------------------------------- |
| `DATABASE_URL`                 | —                    | Required. Falls back to `TEST_DATABASE_URL`.      |
| `LATTICE_MCP_TOKEN`            | —                    | Scoped API token. Also read from `LATTICE_TOKEN`. |
| `LATTICE_AUTH_MODE`            | `token`              | `token` or `dev`.                                 |
| `LATTICE_MCP_PRINCIPAL`        | `mcp-agent`          | Handle used by `dev` mode.                        |
| `LATTICE_MCP_TRANSPORT`        | `stdio`              | `stdio` or `http`.                                |
| `HOST` / `PORT`                | `127.0.0.1` / `4100` | Listen address for the `http` transport.          |
| `LATTICE_STATEMENT_TIMEOUT_MS` | `30000`              | Guards a runaway subtree query.                   |

### Transports

**stdio** (default) is how local MCP clients start a server: no port, no token in a URL, no
network exposure. **Streamable HTTP** is available with `LATTICE_MCP_TRANSPORT=http`, stateless, at
`POST /mcp` — a fresh server and transport per request, so there is no session table to keep and
nothing for two concurrent clients to share.

In stdio mode the protocol owns stdout. Every diagnostic in this package writes to stderr; a stray
`console.log` anywhere in the process corrupts the JSON-RPC stream and looks like a client bug.

## Pointing Claude at it

**Claude Code**, from the repo root:

```bash
claude mcp add lattice \
  --env DATABASE_URL=postgres://lattice:lattice@127.0.0.1:5433/lattice \
  --env LATTICE_MCP_TOKEN=lat_... \
  -- pnpm --silent --filter @lattice/mcp start
```

**Claude Desktop**, in `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "lattice": {
      "command": "pnpm",
      "args": ["--silent", "--filter", "@lattice/mcp", "start"],
      "cwd": "/absolute/path/to/lattice",
      "env": {
        "DATABASE_URL": "postgres://lattice:lattice@127.0.0.1:5433/lattice",
        "LATTICE_MCP_TOKEN": "lat_..."
      }
    }
  }
}
```

Three things a human has to do, and nothing else: have Postgres up with the migrations applied,
mint a token for an **agent** principal, and put both in the environment of the command above.
The server resolves the principal at startup and refuses to start if the token is unknown,
revoked, expired, or belongs to a disabled principal.

## Tools

| Tool          | Arguments                                                                                  | Returns                                                                         |
| ------------- | ------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------- |
| `tree`        | `root?` (path or id, omit for all roots), `depth` (0–12, default 2), `includeArchived?`    | Indented outline; kind/state, assignee, title, and a descendant rollup per line |
| `node_get`    | `node` (path or id)                                                                        | The full node record including `ext`, as JSON                                   |
| `node_brief`  | `node`, `activityLimit?` (0–50, default 5), `notableLimit?` (0–25, default 5)              | The orienting read. See below                                                   |
| `node_create` | `parent?`, `title`, `kind`, `slug?`, `objective?`, `body?`, `state?`, `assignee?` (handle) | `{id, path, kind, state, category, channelId, eventSeq}`                        |
| `search`      | `q` (§6.4 query), `limit?` (1–200, default 25), `cursor?`, `includeArchived?`              | One line per hit plus a `-- N of M via <provider>` footer                       |
| `changelog`   | `cursor?` (event seq), `scope?` (node; includes its subtree), `limit?` (1–500, default 50) | `{events: [{seq, at, kind, path, actor, what, payload}], cursor, more}`         |

Every `node`/`root`/`scope`/`parent` argument takes a dot path (`Game.Inventory.UI`) or a UUID,
interchangeably. A UUID has hyphens and no dots and a path segment may not start with a hyphen, so
no string is both. Stale paths resolve through the alias table and the response says
`resolvedFromAlias`, which is what makes an agent's six-month-old standing instruction still land
on the right node.

A failed call comes back as `isError` with `{error: <code>, message, details}` — the domain code
from `packages/core` verbatim (`not_found`, `conflict`, `validation`, `forbidden`, `cycle`,
`invalid_state`, `invalid_transition`), with the structured details attached. "State 'approved' is
not in workflow 'engineering'; valid states are todo, in_progress, ..." is a message an agent
recovers from without a human.

### Not in the M1 tool set

`node_update`, `node_move`, `link`, `facet_set`, `assign`, `channel_read`, `channel_post`,
`lens_eval`, `lens_create`, `whats_next`. The chat tools are blocked by D3 (no chat in M1); the
rest are worth building against real data rather than ahead of it (§8.6). Nothing is stubbed: a
tool that exists and does nothing is worse than a tool that does not exist.

### When destructive operations arrive — read this first

Archive, subtree move, and bulk state changes are **out of the M1 tool set entirely**, which is
why nothing here asks for confirmation: there is nothing yet to confirm. Do not read that as
permission to expose them directly.

§8.5 says what happens when they land: an agent principal calling one gets back a **proposal** — a
persisted object describing the exact operation, posted into the relevant channel, with an id — and
a human confirms it in the client or CLI before the service layer executes it. Everything else an
agent does lands immediately. That is the right amount of ceremony for three people: gate the
operations that are hard to notice and annoying to undo, and nothing else.

The gate belongs in **the service layer**, keyed on the principal's kind, so the CLI and every
future adapter inherit it. An MCP-only confirmation prompt would be a second behaviour and a
bypass waiting to happen.

## `node_brief`

One call, everything needed to act on a node: objective, state (the literal state _and_ its
category _and_ the workflow it comes from), assignee, facets, children summarised by category with
the notable ones named, open blockers from the edge graph, and recent activity from the event log.
It ends with a `cursor` so the agent can call `changelog` later instead of re-reading the brief.

Real output, from `apps/mcp/test/helpers/fixture.ts` (shown formatted; the wire form is minified):

```json
{
  "id": "d3d86416-f88c-4a6c-bb10-9b110479caa8",
  "path": "Game.Inventory.UI",
  "title": "UI",
  "kind": "task",
  "state": { "key": "active", "label": "Active", "category": "active", "workflow": "basic" },
  "progress": 60,
  "objective": "Grid inventory with drag-drop, controller nav, and switch-safe text sizes.",
  "assignee": { "handle": "dana", "name": "Dana", "kind": "human" },
  "parent": "Game.Inventory",
  "facets": { "direct": { "milestone": ["vertical-slice"], "system": ["ui"] } },
  "children": {
    "count": 3,
    "byCategory": { "blocked": 1, "active": 1, "done": 1, "total": 3 },
    "notable": [
      {
        "path": "Game.Inventory.UI.DragDrop",
        "state": "blocked",
        "category": "blocked",
        "assignee": "dana"
      },
      { "path": "Game.Inventory.UI.ControllerNav", "state": "active", "category": "active" },
      { "path": "Game.Inventory.UI.IconSet", "state": "done", "category": "done" }
    ]
  },
  "descendants": { "blocked": 1, "active": 1, "done": 1, "total": 3 },
  "blockers": [
    {
      "path": "Tech.Pipeline.AssetImport",
      "title": "AssetImport",
      "state": "active",
      "category": "active",
      "note": "controller nav needs SVG import"
    }
  ],
  "resolvedBlockers": 1,
  "relatedEdges": { "relates-to": 1 },
  "activity": {
    "events7d": 14,
    "lastAt": "2026-08-10T20:22:17.808Z",
    "recent": [
      {
        "seq": "22",
        "at": "2026-08-10T20:22:17.797Z",
        "kind": "facet.set",
        "path": "Game.Inventory.UI.IconSet",
        "actor": "nate",
        "what": "facet discipline=art"
      },
      {
        "seq": "23",
        "at": "2026-08-10T20:22:17.801Z",
        "kind": "edge.created",
        "path": "Game.Inventory.UI",
        "actor": "nate",
        "what": "blocks: Tech.Pipeline.AssetImport -> Game.Inventory.UI"
      },
      {
        "seq": "24",
        "at": "2026-08-10T20:22:17.808Z",
        "kind": "edge.created",
        "path": "Game.Inventory.UI",
        "actor": "nate",
        "what": "blocks: Tech.Pipeline.Retired -> Game.Inventory.UI"
      }
    ]
  },
  "cursor": "25"
}
```

**What it costs.** That brief is 1,608 characters on the wire, roughly **450–500 tokens**. With
the default `activityLimit` of 5 it is about 1,850 characters (~520 tokens); with
`activityLimit: 0` — counts kept, detail dropped — about 1,110 (~310 tokens); a leaf node with no
children, facets, or blockers is about 700 (~200 tokens). A `tree` outline of a ten-node subtree is
300 characters, under 100 tokens. Budget three or four hundred tokens for orienting on a node, and
call it every time rather than rationing it. That is the whole point.

**What is deliberately absent.** No `pinnedDecisions`, no message digest. Chat is not in Milestone
1 (D3), so there is nothing to pin and nothing to digest — and `"pinnedDecisions": []` would tell
an agent that nobody has decided anything, which is a claim about the studio rather than about the
milestone. Inherited facets are absent for the same reason: resolution is M2, so `facets.direct` is
the whole truth and an `inherited` key would be a guess.

Blockers are the _open_ ones: an incoming `blocks` edge whose source is done or dropped is counted
in `resolvedBlockers`, not listed. A resolved obstacle in front of an agent looking for what to do
next is worse than no obstacle at all.

## Resources

Tools are for actions and for answers that change as work happens. Resources are the stable
documents an agent reads once and caches.

| URI                         | What                                                                      |
| --------------------------- | ------------------------------------------------------------------------- |
| `lattice://registry`        | Workflows and their states, node kinds, and the facet vocabulary          |
| `lattice://query-reference` | The §6.4 query language, plus which clauses the mounted provider supports |
| `lattice://node/{path}`     | A node brief, addressable — same bytes as `node_brief`                    |

### The registry is the one that matters

**Everything a node can be is user-defined.** Workflows and their states (D2), node kinds, and the
facet vocabulary (D1) are rows the studio wrote, not constants in the code. `blockout`,
`in_review`, `awaiting_vo`, `merged` — an agent cannot guess any of them, and two studios share
none of them.

Without this resource, an agent invents. It writes `discipline:artwork` on Monday,
`discipline:Art` on Tuesday, and `state: "in progress"` against a workflow whose state is
`in_progress`. The facet writes are rejected — `setFacet` validates against the registry and
returns the list of valid values — but every invented value costs a round trip, and any that a
permissive path lets through is a permanent hole in every query anyone writes afterwards (§8.3).

So: **read `lattice://registry` before creating a node, setting a state, or naming a facet.** The
server's `instructions` say so too, which is the one place every client shows an agent before it
starts.

The design doc calls this resource `lattice://taxonomy` and scopes it to facets. It is
`lattice://registry` here and covers workflows and kinds as well, because D2 made states
user-defined too and an agent that can enumerate facet values but not state keys is still guessing
half the time.

## Search

`search` speaks the query language of §6.4 — the same one the search box, lens definitions, and
`GET /search` take. One language, four surfaces: a query an agent writes can be pasted into the UI
unchanged.

"The same" is literal, and it took a correction to become so. This package shipped an **interim
parser and provider** while `@lattice/search` was being built on another branch, and by the time
the two met they disagreed: the interim parser read `is:open` as "not done and not dropped", while
`@lattice/search`, `apps/server`, `docs/`, and the root README read it as the `open` **category**.
Both are now deleted (`src/search/parse.ts`, `src/search/core-provider.ts`), and the parser, the
AST, the matcher, and the ranking all come from `@lattice/search`.

**Read `is:open` as the `open` category.** "Still live work" is `is:live` — open, active, or
blocked — and `is:closed` is its complement. `state:` is always a literal workflow state key and
is never checked against the category list; the category is what `is:` is for. A wildcard-free
`path:` is a substring of the whole path (`path:Contro` finds `ControllerNav`); the subtree
operator is `in:`.

What is mounted: `SearchService` over a `LocalNodeProvider` fed from `LatticeService.readNodeCorpus`
(`src/search/engine.ts`). §6.2 puts node search in an in-memory index rather than in SQL, and that
decision is about the index, not about the browser — an MCP server next to the database is as
entitled to it as a browser is, and it gets a real JavaScript `RegExp` for free. The corpus is
re-read on every query, so a node an agent created in the previous tool call is findable in this
one, and the read goes through `authorize()` like every other.

The rule that keeps it honest: **a clause the engine cannot evaluate is refused, never dropped.**
`@lattice/search` reports such clauses on the batch; there is nothing beside a tool result to
render a warning into, so the tool turns them into an error naming the clause. A term the parser
could not read is refused for the same reason — dropping it widens the query, and a wider answer
looks exactly like a correct one. An empty result therefore always means "nothing matched".

Not evaluable over the node corpus today, and refused rather than guessed at: `body:` and
`has:body` (node bodies are unbounded and excluded from the corpus, §6.3) and `has:blocker`
(`blocks` edges are not in the corpus). `node_brief` lists a node's live blockers, which is the
better read anyway. Message clauses — `is:system`, `is:user`, `has:decision`, `has:thread` —
match no nodes, because chat is out of M1 (D3) and this engine returns node results only.

## Additions to `packages/core`

Reads that did not exist and belong in the service layer rather than here:

- `getNodeBrief(ctx, ref, options)` — `packages/core/src/brief.ts`. The §8.4 brief, now also
  served as `GET /nodes/:ref/brief` and by `LatticeClient.nodes.brief()`.
- `readNodeCorpus(ctx)` — `packages/core/src/corpus.ts`. Every node as a search index wants it,
  plus the `event.seq` it was read at, from one statement. `apps/server` builds
  `GET /search/snapshot` from the same projection, so the client index and the MCP index cannot
  disagree about what a node looks like.

`queryNodes` (`packages/core/src/query.ts`) was the third, and it is **deleted**. It existed only
to back the interim provider; with `@lattice/search` mounted, nothing called it, and a second way
to ask the database which nodes match is exactly the thing that drifts.

## Testing

```bash
export TEST_DATABASE_URL=postgres://lattice:lattice@127.0.0.1:5433/lattice_mcp_test
pnpm --filter @lattice/mcp test
```

See [`test/README.md`](./test/README.md). A real MCP client talks to a real MCP server over a real
transport against a real Postgres; nothing is mocked and no handler is called directly.
