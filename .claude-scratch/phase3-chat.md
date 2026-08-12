# M2 phase 3 — the chat backend

Branch `m2-chat-auth`, on top of phase 2 (`bb3765b`). Messages, threads, `#path` references,
pinned Decisions, the descendant digest, read state, the HTTP surface, the SDK, and the proof that
`/search` finds a message the chat service wrote.

**No migration was needed.** Phase 1's `0005_chat.sql` was sufficient; `0006_*.sql` does not exist.
`apps/web` was not touched.

---

## 1. What was built, and where

| File | What |
| --- | --- |
| `packages/core/src/messages.ts` (new, 930 lines) | post / edit / delete / decide / undecide, `#path` extraction and reconciliation, and the four message reads. |
| `packages/core/src/channels.ts` (new, 400 lines) | channel settings, the descendant digest, mark-read, unread counts. |
| `packages/core/src/pagination.ts` (new) | the keyset half of phase 1's cursor convention: `pagePosition`, `keysetAnchor`, `pageFetchLimit`, `toPage`. |
| `packages/core/src/brief.ts` | pinned Decisions wired into the brief. |
| `packages/core/src/service.ts` | 15 chat methods, each one transaction. |
| `apps/server/src/routes/chat.ts` (new, 14 routes) | the HTTP surface, `RouteSpec` pattern, handlers 3–5 lines. |
| `packages/sdk/src/client.ts` | the `client.chat.*` namespace, 15 methods. |
| `packages/core/test/chat.test.ts` (new, 50 tests) | chat behaviour against a real database. |
| `apps/server/test/chat-routes.test.ts` (new, 15 tests) | HTTP, search-over-HTTP, SDK end to end. |
| `packages/core/test/authorize.test.ts` | the deny-all sweep, 38 → 53 methods. |
| `apps/server/test/realtime.test.ts` | +1: a mention reaching the referenced node's subscriber. |

Small edits elsewhere: `packages/schema/src/{message,primitives,wire}.ts` (§6), `apps/mcp/src/format.ts`
and `tools/node.ts` (the brief now carries decisions), `apps/server/src/{app,http/openapi}.ts`
(route registration and a `chat` tag), `packages/core/package.json` (a dependency on
`@lattice/vcs`, so the reference parser is used rather than re-written).

---

## 2. The rules I chose, and why

### Edit: the author's, and only the author's — including against an admin

An edit keeps `author_id`, and the message keeps the author's name on it in a log everyone else
treats as a record of who said what. An admin editing somebody else's message would put words in
their mouth. An admin who disagrees deletes it or replies to it. This is enforced as an ownership
check that throws `ForbiddenError` directly rather than as an authorizer decision, because it is
not about power — no role may do it.

### Delete: the author's, or an admin's

Deletion removes rather than rewrites, and moderation has to be possible. Non-author deletion is
routed through the seam as `authorize(ctx, 'admin', null)` rather than compared against
`principal.role` inline, so there stays exactly one place that decides what a role may do — and the
deny-all sweep therefore covers it. A second delete of an already-deleted message is a
`ValidationError`, not a silent success: there is no earlier `eventSeq` to hand back and a second
`message.deleted` would be a lie about what happened.

A delete keeps the body. `deleted_at` is what every read filters on. Destroying the text would make
a thread hanging off a deleted parent unreadable and would erase the argument above a Decision,
which 0005's own comment names as part of how the Decision was reached.

### The verbs

| operation | verb | node |
| --- | --- | --- |
| post | `post` | the channel's node |
| edit (own), delete (own) | `post` | the channel's node |
| delete (someone else's) | `post`, then `admin` | channel node, then `null` |
| **decide / undecide** | **`write`** | the channel's node |
| set the digest flag | `write` | the node |
| every read, including mark-read | `read` | the channel's node (`null` for `/unread`) |

**Editing your own message is `post`, not `write`,** and that is a deliberate departure from phase
1's mapping (which put edit/delete under `write`). Under `write`, a contractor could post in a
subtree and then be unable to fix a typo in what they had just posted — which makes the post/write
asymmetry absurd rather than intentional. Saying a thing and correcting what you said are the same
act.

**Promoting a Decision is `write`.** A Decision is not a thing said; it is the studio's record of
what has been settled. It is pinned, it surfaces in the node's brief, and an agent orienting on the
node reads it as fact. Declaring what has been decided about a branch of the work is the same class
of act as changing the node's state. So a contractor may argue in a channel they hold no grant on
and may not declare the outcome there — which is precisely the asymmetry `post` and `write` exist
to express. Verified live:

```
$ curl -b dana.txt -X POST /messages -d '{"channel":{"path":"Game.Combat.HUD"},...}'   -> 201
$ curl -b dana.txt -X POST /messages/293f…/undecide -d '{}'
{"error":{"code":"forbidden","message":"write denied: dana is a contractor with no path grants,
 so write on 'Game.Combat.HUD' is not permitted", ...}}
```

`authorize.ts` needed **no change at all**: phase 2's policy already grants `post` to every role
everywhere and gates `write` behind a grant for contractors.

---

## 3. How references work

`parseNodeReferences()` from `@lattice/vcs` is the only parser, as instructed. `packages/core` now
depends on `@lattice/vcs` (which depends on `@lattice/schema` and zod alone, so no cycle and no
transport). Two details of the wiring:

- **A body is blocks, and the parser takes a string.** `collectBlockText()` in `messages.ts` is the
  JS twin of `jsonb_block_text()`, walking every object at any depth and taking a key from a fixed
  list. For *reference extraction* the list is narrower than the search registry —
  `text, alt, caption, title, label`, dropping `code` and `src` — and any block whose `type` is
  `code` is skipped whole. A `#` in source is a comment marker, never a mention. Inside a text
  field, `maskCodeRegions()` already handles fences and inline spans, and both cases are tested.
- **`trailerKeys: []`.** The `Lattice: Game.Inventory.UI` trailer form is disabled for chat. It is a
  commit-message convention; in chat a line beginning "Lattice: " is a sentence, and every word
  after the colon parses as a plausible one-segment path.

Each parsed path goes through `resolveNodeRef`, so a stale path lands on the node via `path_alias`
(and the event records `via_alias: true`). Unresolvable tokens are **not** an error — they come back
in `unresolvedReferences` so the composer can render them as plain text. Duplicates collapse by
target node id; the first spelling is kept, matching `UNIQUE (message_id, target_node_id)`.

`reference.created` carries the **target** as `event.node_id`. That is the whole cross-channel
attention mechanism, and it needed no new fanout rule — proved over a live socket in
`realtime.test.ts`: a subscriber scoped to `Game.Inventory` receives the mention made in
`Game.Combat`, and receives *only* that (`message.posted` went to the poster's channel).

### Reconciliation on edit

An edit recomputes the whole set from the body being stored and diffs it against the rows:

- a target still mentioned **keeps its row, its id, and its `created_at`, and emits nothing**.
  Re-inserting it would make an unrelated edit look, on the event log and in any UI driven by it,
  exactly like a fresh mention — which is how a notification becomes noise;
- a target no longer mentioned is deleted and emits `reference.removed` (node = target);
- a newly mentioned target is inserted and emits `reference.created` (node = target);
- a kept target whose **spelling** changed (a stale path retyped as the current one, both resolving
  to the same node) has `ref_text` updated in place and still emits nothing. The reference did not
  appear or disappear; only the words did.

Verified live — one edit swapping one mention for another emitted exactly three events:

```
33 message.edited     -> Game.Combat.HUD
34 reference.removed  -> Game.Inventory.UI
35 reference.created  -> Game.Inventory.Persistence
```

and an edit that changed only prose emitted one.

A reference survives a move of its target because the row stores the node id. After
`Game.Inventory.Persistence` moved to `Tech.Persistence`, the outbound list reads
`refText: "#Game.Inventory.Persistence", targetNow: "Tech.Persistence"` and the inbound read at
the new address still finds it.

---

## 4. Decisions in the brief

`NodeBrief` gained `decisions: BriefDecision[]` — `{ messageId, decidedBy (handle), decidedAt,
note, excerpt }`, most recently decided first, capped by a new `decisionLimit` (default **5**,
clamped 0–25). Superseded and deleted decisions are excluded: the question a brief answers is what
holds now.

Token cost was the constraint. It is deliberately **not** a `Message`: no block body, no ids the
reader cannot use. The excerpt is cut in SQL with `left(jsonb_block_text(m.body), 280)` — the same
function the search index uses, so the brief and search agree about what a message says without a
second definition of "the text of a block array". The query is served by 0001's
`message_decision_idx (channel_id, decided_at DESC) WHERE is_decision AND deleted_at IS NULL`,
which 0005 deliberately left alone.

M1's comment said decisions were "absent rather than empty" because `[]` would have been a claim
about the studio rather than about the milestone. Chat exists now, so the array means what it says;
that comment is rewritten rather than deleted. The MCP `node_brief` tool omits the key when empty,
matching how it treats every other optional section, and its description was updated.

**A message digest is still not in the brief**, and that is a decision. Descendant activity is
opt-in and unbounded; folding it into the one call an agent makes to orient is how a brief stops
being cheap. It is `GET /nodes/:ref/digest`.

---

## 5. The digest, and how it performs

One statement, no writes ever:

```sql
SELECT m.*, n.id, n.path, n.title
  FROM message m JOIN node n ON n.id = m.channel_id
 WHERE n.path <@ :root AND m.deleted_at IS NULL
 ORDER BY m.created_at DESC, m.id DESC LIMIT :n+1
```

Nothing copies or mirrors a message into an ancestor's channel. `listChannelMessages` on the parent
returns the parent's own messages and only those, whether or not the digest is on — asserted in both
suites and in the curl transcript.

**Measured on the seeded `game-studio` tree** (15 nodes), loaded to 48,003 messages across 12
channels, `ANALYZE`d:

```
subtree = Game.Combat.HUD   Execution 0.6 ms   31 buffers   Index Scan using message_recent_idx
subtree = Game (root)       Execution 0.2 ms   16 buffers   Index Scan using message_recent_idx
```

Both plans drive from the message side through `message_recent_idx (created_at DESC) WHERE
deleted_at IS NULL` — the index 0005 added for exactly this — with `node` as the inner side, because
15 nodes is one page. On a large tree the planner has the `node_path_gist` route available for a
narrow subtree; the important thing is that the root-level case, which has no leading equality
column to use, is served at all. Before 0005 it was not.

---

## 6. Read state

One row per `(channel, principal)`, no per-message table. **Your own messages never count** — you
have seen what you wrote, and a badge that lights up because you posted is a badge people learn to
ignore.

`markChannelRead` with no `messageId` lands the cursor on the newest live message rather than on
`now()`, so a message that arrives during the round trip stays unread. Supplying an older message
moves the cursor backwards on purpose: that is "mark unread from here".

`listUnread` cost two rewrites and both are worth recording, on the same 48k-message tree:

| shape | caught-up reader |
| --- | --- |
| CTE `SELECT channel_id, max(created_at) FROM message GROUP BY 1` | 48 ms, 19,349 buffers |
| driven from `node`, `(cr.last_read_at IS NULL OR m.created_at > cr.last_read_at)` | 26 ms, 17,904 buffers |
| driven from `node`, `m.created_at > COALESCE(cr.last_read_at, '-infinity')` | **0.3 ms, 38 buffers** |

Two lessons. Driving from `message` reads the whole live table every call and grows without bound;
driving from `node` costs one index probe per node, and the node count is the number of things a
studio made on purpose. And an **`OR` over an outer reference is not an index condition** — the
planner bitmap-scanned every message in each channel and filtered, spending 26 ms to answer
"nothing". The `COALESCE` is a plain comparison the index range can start at. Same result, two
orders of magnitude.

What stays honestly expensive: a principal who has **never** opened a busy channel — no cursor to
start the range at, so the count is the channel. Twelve channels of four thousand is 69 ms. That is
the cost of the true answer; the fix when it matters is a cap that renders `99+`, not a different
query.

No `channel.read` event, following phase 1 §6: a read cursor is per-principal noise on a broadcast
log.

---

## 7. Search

**It already worked and it now works over messages this codebase actually wrote.** `/search` needed
no fix: `createSearchEngine(pool)` wires `PgMessageProvider`, and `search_tsv` is a generated
column, so a message posted through the chat service is indexed by Postgres on write with no
indexing step for anyone to forget. The gap was that every existing test inserted message rows
directly into the table, so nothing proved the chat service produced a body the provider could read.
Three tests now close that: a posted message is found, a deleted one stops being found, and an
edited one is found by its new words and not its old.

No query parsing was added outside `packages/search`, and there is no `LIKE '%q%'` anywhere. Live:

```
$ curl -G --data-urlencode 'q=ammo readout' /search
{"results":[{"kind":"message","id":"293f46d5-…","path":"Game.Combat.HUD","title":"Combat HUD",
  "score":38.99,"providerId":"messages-pg","channelId":"ac8c3637-…",
  "snippet":"the ammo readout is blocked on #Game.Inventory.UI, and #Game.Now…"}],
 "providers":["messages-pg"],"unavailable":false,"errors":[],"unsupported":[]}
```

---

## 8. The HTTP surface

14 routes, one `RouteSpec` each, handlers 3–5 lines, registered in `app.ts` between edges and
events. New `chat` tag in the OpenAPI document.

```
POST   /messages                     postMessage             201 postedMessage
PATCH  /messages/:id                 editMessage             200 editedMessage
DELETE /messages/:id                 deleteMessage           200 eventAck
POST   /messages/:id/decide          decideMessage           200 decidedMessage
POST   /messages/:id/undecide        undecideMessage         200 decidedMessage
GET    /messages/:id                 getMessage              200 message
GET    /messages/:id/references      listMessageReferences   200 outboundReferenceList
GET    /nodes/:ref/messages          listChannelMessages     200 messagePage
GET    /nodes/:ref/decisions         listDecisions           200 decisionPage
GET    /nodes/:ref/references        listNodeReferences      200 inboundReferencePage
GET    /nodes/:ref/digest            getChannelDigest        200 digestPage
GET    /nodes/:ref/channel           getChannelSettings      200 channelSettings
POST   /channels/digest              setChannelDigest        200 channelSettingsChange
POST   /channels/read                markChannelRead         200 readReceipt
GET    /unread                       listUnread              200 unreadList
```

Node-scoped reads hang off `/nodes/:ref/...` beside `brief`, `facets`, and `edges`, and take a UUID
or a dot path through the same `nodeRefFromParam`. There is no `/channels/:id` because there is no
channel identifier to put in one. The two writes whose input shape already carries a `NodeRef` sit
under `/channels/` rather than duplicating the ref in the path, where the two could disagree.

Every message list is keyset-paged. Every write is `idempotent: true`. None is `isPublic` — a test
asserts 401 on all nine unauthenticated entry points, and `PUBLIC_OPERATIONS` would have refused
registration anyway.

New events ride the existing `LISTEN/NOTIFY` → `/ws` path unchanged, as the same event objects
`GET /events` returns. A realtime test asserts the byte-for-byte sameness by replaying the frame
over HTTP and comparing.

---

## 9. SDK

`client.chat.*`: `post`, `edit`, `delete`, `get`, `decide`, `undecide`, `messages`, `decisions`,
`inboundReferences`, `outboundReferences`, `digest`, `channelSettings`, `setDigest`, `markRead`,
`unread`. Dates decode to `Date` and `eventSeq` to `bigint` on arrival, as everywhere else.

The three methods whose body carries a node (`post`, `setDigest`, `markRead`) take a `NodeRefLike`
— a UUID string, a dot path, or a `NodeRef` — and a new `toNodeRef()` discriminates by the same rule
the server uses. Without it the client would have been the one place in the SDK where you had to
know the shape.

---

## 10. Tests — 819 total, up from 753 (+66)

| Suite | Before | After |
| --- | --- | --- |
| `packages/vcs` | 169 | 169 |
| `packages/search` | 156 | 156 |
| `packages/core` | 189 | **239** |
| `apps/server` | 114 | **130** |
| `apps/web` | 76 | 76 |
| `apps/mcp` | 49 | 49 |

`packages/core/test/chat.test.ts` (50) covers posting/editing/deleting; the admin-vs-author rules;
soft delete keeping the body; threads including a refused reply-to-a-reply; reference extraction
with fenced blocks, inline spans, whole code blocks, `#1234`, duplicates, unresolvable tokens,
reconciliation on edit, an edit that churns nothing, a target that moves, and a path resolved
through an alias; Decisions in the brief, superseding, demotion un-superseding, subtree rollup, the
`write`-not-`post` refusal for a contractor, and a deleted decision leaving both the list and the
brief; the digest's opt-in, its subtree boundary, `descendantsOnly`, soft deletes, and the fact that
it never merges; keyset pagination in both directions including a write interleaved between two
pages; and read cursors, unread counts, per-principal isolation, and subtree scoping.

`apps/server/test/chat-routes.test.ts` (15) covers the routes, the OpenAPI document, 401 on
everything, the `?includeDeleted=false` trap (§11), search end to end, and one long SDK test that
drives the whole surface.

`packages/core/test/authorize.test.ts`'s sweep went from 38 methods to **53**. The message-id
methods are given a **real message**, for the same reason phase 2 gave `deleteEdge` a real edge: a
bogus id would 404 before reaching the seam and the sweep would pass without proving anything.

---

## 11. Deviations, and things that surprised me

1. **`packages/core` now depends on `@lattice/vcs`.** A new edge in the dependency graph, taken
   because the brief said to use `parseNodeReferences` and not write a second parser. `vcs` depends
   on `@lattice/schema` and zod alone, so there is no cycle and no transport; the eslint boundary
   rule is untouched and still passes.

2. **`z.coerce.boolean()` is a live bug and I replaced it on my surface.** `Boolean('false')` is
   `true`, so every `?includeDeleted=false` a client sent in good faith would have turned the flag
   **on**, silently, with a 200. `queryFlagSchema` in `primitives.ts` enumerates the accepted forms
   instead, and the six query flags in `message.ts` use it. There is a test.
   **Follow-up, not mine:** `listPrincipalsQuerySchema.includeDisabled`,
   `listPathGrantsQuerySchema.includeRevoked` (phase 2/1) and `api.ts`'s `includeArchived` have the
   same defect — `GET /grants?includeRevoked=false` currently returns revoked grants.

3. **The keyset cursor loses microseconds, and that overlapped pages by one message.** A
   `PagePosition` carries a JavaScript `Date` (millisecond) and a Postgres `timestamptz` is
   microsecond, so `encodePageCursor` writes the *floor* of the row's real timestamp and
   `created_at > cursor` matches the row the cursor came from. Truncating the comparison to
   milliseconds would fix it and throw away the index. `keysetAnchor()` instead looks the anchor
   row's exact timestamp up by its id — one scalar subquery, evaluated once, leaving the outer
   comparison a plain row constructor the planner can still drive an index with. The same trap bit
   `markChannelRead`, where the fix is to copy the timestamp between rows *inside* Postgres and
   never let it through JavaScript.

4. **`digestPageSchema` gained one field, `digestDescendants`.** Phase 1's contract says the digest
   answers for any branch and that the flag governs whether a client *merges*, which conflicts with
   the brief's "for a node with `digest_descendants` enabled". I followed phase 1 and made the
   response self-describing: the entries are identical either way and the page reports the flag, so
   a client knows whether to merge without a second request. `channelSettingsChangeWireSchema` and
   `decodeChannelSettings` were added for the same reason.

5. **`nodeBriefWireSchema` gained `decisions`.** Unavoidable: wiring Decisions into `brief.ts` has to
   reach the wire. Additive, and `NodeBriefDecoded` decodes `decidedAt` to a `Date` like every other
   timestamp.

6. **Editing is `post`, not `write`** — see §2. This is the one place I departed from phase 1's
   verb mapping, and the reason is in the module comment.

7. **The `OR` in the unread count cost 26 ms to answer "nothing".** §6. I would not have found it
   without running `EXPLAIN (ANALYZE, BUFFERS)` on a loaded tree, and the plan looked reasonable
   until the `Rows Removed by Filter: 3200` line.

8. **No `0006_*.sql`.** Everything chat needed was in phase 1's `0005`, including the two indexes I
   would otherwise have had to add.

---

## 12. Verification — verbatim

```
$ pnpm typecheck
packages/schema typecheck: Done
packages/db typecheck: Done
packages/sdk typecheck: Done
packages/vcs typecheck: Done
packages/search typecheck: Done
packages/core typecheck: Done
apps/mcp typecheck: Done
apps/server typecheck: Done
apps/web typecheck: Done          (all 12 projects Done, exit 0)

$ pnpm lint
> eslint .
                                  (no output, exit 0)

$ pnpm test
packages/vcs test:  Test Files  5 passed (5)
packages/vcs test:       Tests  169 passed (169)
packages/search test:  Test Files  6 passed (6)
packages/search test:       Tests  156 passed (156)
packages/core test:  Test Files  13 passed (13)
packages/core test:       Tests  239 passed (239)
apps/mcp test:  Test Files  8 passed (8)
apps/mcp test:       Tests  49 passed (49)
apps/server test:  Test Files  11 passed (11)
apps/server test:       Tests  130 passed (130)
apps/web test:  Test Files  8 passed (8)
apps/web test:       Tests  76 passed (76)
```

169 + 156 + 239 + 49 + 130 + 76 = **819**.

`pnpm format:check` reports only the six files that were already unformatted before this phase
(`.claude-scratch/*.md`, `docs/design-v1.md`, `docs/local-setup.md`).

### Migrations

Fresh database (`lattice_p3`, created from nothing):

```
applied 0001_init.sql
applied 0002_core_registry.sql
applied 0003_api_realtime.sql
applied 0004_auth.sql
applied 0005_chat.sql
applied 5 migration(s)

$ pnpm db:template game-studio
workflows created:   audio-asset
node kinds created:  art-asset, audio-asset, epic
facet keys created:  discipline, platform, milestone, system, risk
facet values added:  24
nodes created:       15
```

Incrementally on the dev database:

```
$ pnpm db:migrate
up to date (5 migrations)
$ pnpm db:template game-studio
nodes created:       0
nodes already present: Game, Game.Inventory, ... Ops.Release.Steam     (idempotent)
```

### End to end, curl against a running server (port 4321, `lattice_p3`, seeded)

```
### POST /auth/register  (first account on a fresh instance -> admin + session cookie)
HTTP/1.1 201 Created
set-cookie: lattice_session=lts_PRYVKosstn6wCUeWVM1vB6huuLxF7bQDCk_tEFR2VtE; Max-Age=2591999; Path=/; HttpOnly; SameSite=Lax
{"principal":{"id":"9a884a29-…","kind":"human","handle":"nate","displayName":"Nate","role":"admin",…},"claimedInstance":true,"eventSeq":"23"}

### POST /messages  — in Game.Combat.HUD, referencing #Game.Inventory.UI and a path that does not exist
{
    "message": {
        "id": "293f46d5-402e-4304-a69a-550b50f8e2f3",
        "channelId": "ac8c3637-44d5-4120-94fd-c7ce8c4f993e",
        "authorId": "9a884a29-15fe-4642-a925-7c0e132948f2",
        "class": "user",
        "body": [{"type":"text","spans":[{"text":"the ammo readout is blocked on #Game.Inventory.UI, and #Game.Nowhere does not exist"}]}],
        "threadTs": null, "revision": 0, "isDecision": false, "supersededBy": null,
        "createdAt": "2026-08-12T08:14:50.345Z", "editedAt": null, "deletedAt": null
    },
    "references": [
        {
            "reference": {
                "id": "20d61508-487e-4ace-a70a-3076914f4080",
                "messageId": "293f46d5-402e-4304-a69a-550b50f8e2f3",
                "sourceChannelId": "ac8c3637-44d5-4120-94fd-c7ce8c4f993e",
                "targetNodeId": "99a43851-7674-4fad-8d32-9dfab612d532",
                "refText": "#Game.Inventory.UI",
                "createdAt": "2026-08-12T08:14:50.345Z"
            },
            "target": {"id": "99a43851-…", "path": "Game.Inventory.UI", "title": "Inventory UI"}
        }
    ],
    "unresolvedReferences": ["#Game.Nowhere"],
    "eventSeq": "24"
}

### the reference row, straight from Postgres
      ref_text      |     source      |      target
--------------------+-----------------+-------------------
 #Game.Inventory.UI | Game.Combat.HUD | Game.Inventory.UI
(1 row)

### GET /events?nodeId=<Game.Inventory.UI>  — the reference.created event is on the TARGET
{
    "seq": "25", "kind": "reference.created", "nodeId": "99a43851-7674-4fad-8d32-9dfab612d532",
    "payload": {
        "excerpt": "the ammo readout is blocked on #Game.Inventory.UI, and #Game.Nowhere does not exist",
        "ref_text": "#Game.Inventory.UI", "via_alias": false,
        "message_id": "293f46d5-…", "source_path": "Game.Combat.HUD",
        "reference_id": "20d61508-…", "target_node_id": "99a43851-…",
        "source_channel_id": "ac8c3637-…"
    }
}

### GET /nodes/Game.Inventory.UI/references  — inbound, read from the referenced node
[
  {
    "refText": "#Game.Inventory.UI",
    "source": "Game.Combat.HUD",
    "said": "the ammo readout is blocked on #Game.Inventory.UI, and #Game.Nowhere does not exist"
  }
]

### POST /messages/:id/decide
{"isDecision": true, "decidedAt": "2026-08-12T08:15:10.387Z",
 "decisionNote": "agreed in the Thursday review", "eventSeq": "26"}

### GET /nodes/Game.Combat.HUD/brief  — the decisions section
[
  {
    "messageId": "293f46d5-402e-4304-a69a-550b50f8e2f3",
    "decidedBy": "nate",
    "decidedAt": "2026-08-12T08:15:10.387Z",
    "note": "agreed in the Thursday review",
    "excerpt": "the ammo readout is blocked on #Game.Inventory.UI, and #Game.Nowhere does not exist"
  }
]

### the ancestor Game has NOT opted in: its own channel is empty, and the digest says so
GET /nodes/Game/messages   -> {"messages": [], "nextCursor": null, "hasMore": false}
GET /nodes/Game/digest     -> {"digestDescendants": false, "entries": ["Game.Combat.HUD"]}

### POST /channels/digest  — opt Game in
{"settings": {"channelId": "50e6d13c-…", "digestDescendants": true,
              "createdAt": "2026-08-12T08:13:39.015Z"}, "eventSeq": "27"}

### GET /nodes/Game/digest?descendantsOnly=true  — the child activity, seen from an ancestor
{"digestDescendants": true, "hasMore": false,
 "entries": [{"channel": "Game.Combat.HUD", "said": "the ammo readout is blocked on #Game.Inv"}]}

### and Game's own channel is still exactly its own — the digest is a read, never a merge
GET /nodes/Game/messages   -> {"messages": [], "nextCursor": null, "hasMore": false}

### GET /search?q=ammo readout  — the message the chat service wrote, via the one search module
{"results":[{"kind":"message","id":"293f46d5-…","path":"Game.Combat.HUD","title":"Combat HUD",
  "score":38.99719864472663,"providerId":"messages-pg","channelId":"ac8c3637-…",
  "snippet":"the ammo readout is blocked on #Game.Inventory.UI, and #Game.Now…"}],
 "providers":["messages-pg"],"unavailable":false,"errors":[],"unsupported":[]}

### unread, as a second real account (dana, a contractor registered from an invite)
GET /unread (dana)   -> [{"channelId":"ac8c3637-…","path":"Game.Combat.HUD","title":"Combat HUD",
                          "lastReadAt":null,"lastReadMessageId":null,"unread":1,
                          "lastMessageAt":"2026-08-12T08:14:50.345Z"}]
POST /messages (dana) in Game.Combat.HUD                       -> 201        (post is ungated)
POST /messages/293f…/undecide (dana)                           -> 403 forbidden
    "write denied: dana is a contractor with no path grants, so write on 'Game.Combat.HUD'
     is not permitted"
POST /channels/read (dana) -> {"channelId":"ac8c3637-…","lastReadAt":"2026-08-12T08:15:39.703Z",
                               "lastReadMessageId":"4f2477a4-…","unread":0}
GET /unread (dana)   -> {"channels": []}
### nate replies; dana is behind again by exactly one
GET /unread (dana)   -> {"unread": 1, "lastMessageAt": "2026-08-12T08:15:49.229Z", …}

### PATCH /messages/:id — swap one mention for another; the reference set reconciles
{"revision": 1, "references": ["Game.Inventory.Persistence"], "unresolved": [],
 "eventSeqs": ["33","34","35"]}
33 message.edited     -> Game.Combat.HUD
34 reference.removed  -> Game.Inventory.UI
35 reference.created  -> Game.Inventory.Persistence

### move the target; the reference follows the NODE, not the path
POST /nodes/Game.Inventory.Persistence/move  -> Game.Inventory.Persistence -> Tech.Persistence
GET  /messages/:id/references  -> [{"refText":"#Game.Inventory.Persistence","targetNow":"Tech.Persistence"}]
GET  /nodes/Tech.Persistence/references  -> inbound at the new address: 1
```

### Digest and unread plans, on the seeded tree at 48,003 messages

```
digest, subtree = Game.Combat.HUD:  0.6 ms,    31 buffers, Index Scan using message_recent_idx
digest, subtree = Game (root):      0.2 ms,    16 buffers, Index Scan using message_recent_idx
/unread, CTE shape:                48   ms, 19,349 buffers
/unread, node-driven + OR:         26   ms, 17,904 buffers
/unread, node-driven + COALESCE:    0.3 ms,    38 buffers   <- shipped
/unread, reader who has read none: 69   ms, 22,754 buffers  (counts every message; §6)
```

### MCP still starts and answers a tool call, with decisions in the brief

```
$ LATTICE_MCP_TOKEN=lat_UziRA-… pnpm --silent --filter @lattice/mcp start
[lattice-mcp] acting as agent 'mcp-agent' (mcp-agent)
[lattice-mcp] listening on stdio

-> {"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"node_brief","arguments":{"node":"Game.Combat.HUD"}}}
<- {"id":"ac8c3637-…","path":"Game.Combat.HUD","title":"Combat HUD","kind":"feature",
    "state":{"key":"idea","label":"Idea","category":"open","workflow":"basic"},
    "parent":"Game.Combat","facets":{"direct":{"system":["ui"]}},
    "decisions":[{"at":"2026-08-12T08:15:10.387Z","by":"nate","note":"agreed in the Thursday review",
                  "said":"the ammo readout is blocked on #Game.Inventory.Persistence now",
                  "messageId":"293f46d5-…"}],
    "activity":{"events7d":7,"lastAt":"2026-08-12T08:16:02.581Z","recent":[
       {"seq":"24","kind":"message.posted","actor":"nate"},
       {"seq":"26","kind":"message.decided","actor":"nate"},
       {"seq":"31","kind":"message.posted","actor":"dana"},
       {"seq":"32","kind":"message.posted","actor":"nate"},
       {"seq":"33","kind":"message.edited","actor":"nate"}]},
    "cursor":"36"}
```

---

## 13. For the phases that come next

- **Phase 4 (web):** `client.chat.*` is the whole surface. Teach `lib/live-plan.ts` the eight new
  event kinds; note that `reference.created`/`reference.removed` carry the **target** node, so they
  invalidate the referenced node's panes, not the poster's. `digestDescendants` on a digest page is
  what says whether to merge the rollup into a channel view by default. `nextCursor` is opaque.
- A composer must put its text under a key in `MESSAGE_TEXT_FIELDS` (re-exported from
  `@lattice/sdk`) or the message will be unfindable, silently — and under one of `text`, `alt`,
  `caption`, `title`, `label` for a `#path` in it to become a mention.
- Not built, deliberately: `system`-class messages (nothing writes one yet), message reactions,
  attachments, and any notion of channel membership. And no boards, sprints, or epics — a channel
  is a node's channel.
