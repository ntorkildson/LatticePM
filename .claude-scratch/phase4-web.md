# M2 phase 4 — the web UI

Branch `m2-chat-auth`, on top of phase 3 (`87a835a`). Real sign-in and registration, the channel
surface built into the node pane beside the always-mounted tree, `#path` mentions with autocomplete
over the local corpus, inbound references, Decisions, the descendant digest, unread, message search
in the palette, the eight new event kinds wired through `live-plan`, and the `z.coerce.boolean()`
defect phase 3 left behind.

Everything below was run in this container. Nothing here is aspirational.

---

## 1. What was built, and where

| File | What |
| --- | --- |
| `apps/web/src/api/auth.ts` (new) | `sessionQueryOptions` / `authStatusQueryOptions`. `/auth/session` resolves to `null` on a 401 rather than rejecting, which is what gives the gate three states instead of two. |
| `apps/web/src/api/chat.ts` (new, ~430 lines) | Every chat read and write. Keyset `useInfiniteQuery` for a channel, optimistic edit/delete/decide/digest with rollback, `useMessageSearch` for the palette. |
| `apps/web/src/components/AuthGate.tsx` (rewritten) | Sign in / register / first-run, the session-ended notice, and the two secondary doors behind a disclosure. |
| `apps/web/src/components/Identity.tsx` (new) | Who you are, your role, sign out, sign out everywhere. |
| `apps/web/src/components/channel/ChannelPanel.tsx` (new) | The three views — Channel, Mentions, Digest — plus mark-read. |
| `apps/web/src/components/channel/MessageList.tsx` (new) | The paged list, scroll anchoring, threads, and the message writes. |
| `apps/web/src/components/channel/MessageView.tsx` (new) | One message and its affordances. |
| `apps/web/src/components/channel/Composer.tsx` (new) | The textarea and the `#` menu. |
| `apps/web/src/components/channel/Decisions.tsx` (new) | The pinned strip above the conversation. |
| `apps/web/src/components/channel/InboundReferences.tsx` (new) | What the rest of the tree said about this node. |
| `apps/web/src/components/channel/DigestView.tsx` (new) | The opt-in read over descendants. |
| `apps/web/src/components/channel/MentionWatch.tsx` (new) | A mention arriving, as a toast, off the one socket. |
| `apps/web/src/components/channel/format.tsx` (new) | Author lookup, timestamps, and `MessageText` — the `#path` renderer. |
| `apps/web/src/lib/mentions.ts` (new) | Resolution, segmentation, the `#` token scanner, candidates. Pure. |
| `apps/web/src/lib/message-body.ts` (new) | Text ⇄ block array, with a startup assertion that the composer's field is still a registered one. |
| `apps/web/src/lib/live-plan.ts` | Eight new event kinds, six new invalidation kinds. |
| `apps/web/src/lib/router.ts` | `#/n/<ref>/mentions`, `/digest`, `/m/<id>`. |
| `apps/web/src/lib/tree.ts` | `indexUnread` — own vs below. |
| `apps/web/src/state/lattice.tsx` | Owns the session; gates the socket on it; fans event frames out to non-cache listeners. |
| `apps/web/src/main.tsx` | One 401 anywhere sets the cached session to `null`. |
| `packages/vcs/src/references.ts` | `scanInlineReferences` — the same acceptance rule, with offsets. §7.1. |
| `packages/schema/src/{api,auth}.ts` | The three `z.coerce.boolean()` flags. §6. |
| `docs/local-setup.md` | `LATTICE_CORS_ORIGINS`, and what the sign-in screen now looks like. |

New tests: `apps/web/test/{auth-gate,channel,mentions}.test.tsx|ts`, plus additions to
`live-plan`, `router`, `tree`, `search-palette`, `errors`, `node-page`,
`packages/vcs/test/references.test.ts`, and `apps/server/test/auth-routes.test.ts`.

---

## 2. How the channel fits the tree without breaking it

**The tree is not touched by any of this.** It is still one always-mounted `TreeView`, still
virtualised at a fixed 26px row with no measurement pass, still one `tree(id, {depth:1})` per
expanded branch. The route continues to change only what sits *beside* it, so opening a channel,
switching to Mentions, and coming back keeps scroll position, expansion, and every loaded level.

The channel lives **inside `NodePage`**, which was already the thing beside the tree:

```
<article h-full overflow-hidden>          NodePage
  <header shrink-0>                       breadcrumb, title, state/kind/slug/assignee
  <div grid flex-1 min-h-0 [1fr 320px]>
    <div flex-col min-h-0>
      <div max-h-38% shrink-0 overflow-auto>   Objective + Notes, scrolling on their own
      <ChannelPanel flex-1 min-h-0 />          the conversation takes the rest
    <aside overflow-auto>                      facets, edges, recent activity
```

Three things this arrangement buys:

- **`NodePage` is keyed on the ref alone**, not on the view. Switching Channel → Mentions → Digest
  is a state change inside one mounted page, so the details above do not reload and a half-typed
  message in the composer survives. `App.tsx` passes `view` and `highlightMessageId` as props.
- **The details block scrolls independently**, capped at 38% of the pane. A long objective cannot
  squeeze the conversation out; a long conversation cannot push the title off screen.
- **The channel's own scroller is the message list**, so infinite scroll upward has one owner and
  the page never has two competing scroll positions.

The one change to the tree is additive: `TreeRowView` gained two badges (own unread, and unread
below a collapsed row). Rows stay single-line and fixed-height, so the virtualiser is unaffected.

### The unread rollup, and why it exists

`GET /unread` answers per channel, and a channel is a node — but **a tree row only exists for a node
whose ancestors are expanded, and most of them are not.** The first version keyed the badge on the
node id alone and it was invisible in exactly the case that matters: somebody talking six levels
down a branch nobody has opened. That was caught by driving the real app, not by a test.

`indexUnread` therefore produces two maps: `own` (node id → this channel's unread) and `below`
(node path → everything strictly beneath it, by walking each unread channel's ancestor paths — a
path carries its own ancestry, so this costs nothing and touches neither the tree nor the server).
A collapsed row shows both, drawn differently, **never summed**: solid for this node's own channel,
outlined for conversation below. That is the same rule the digest follows — a parent's channel is
only ever its own.

Verified in the browser, with a second account that has read nothing:

```
unread badges with the tree collapsed: [{"path":"Game","own":null,"below":"2"}]
unread badges once expanded:           [{"path":"Game.Combat.HUD","own":"2","below":null}]
unread cleared on read
```

---

## 3. How `#` autocomplete reuses the local corpus

It is the same `LocalNodeProvider` the ⌘K palette searches, reached the same way, with **zero
network per keystroke and no second index**.

`LatticeProvider` already holds exactly one provider, kept current by `SnapshotSync` plus the
socket's `nodeDelta` frames. The composer reads it out of context and calls `querySync` — the same
synchronous scan, on the same corpus, with the same `corpusVersion` counter as the memo dependency
(the provider is mutable and never changes identity, so the counter is the only honest signal that
the corpus moved; a node created in another window appears in an *open* `#` menu).

The query is built as an **AST, not a string**:

```ts
const query: Query = { op: 'field', field: 'path', cmp: 'contains', value: token };
```

Composing `parseQuery(\`path:${token}\`)` would have made user text into query source — the query
language has its own metacharacters, and that is the client's own little injection bug. `path:` is
a contains match, which is what an autocomplete wants; **exact** resolution for rendering filters
the candidates down to `result.path === path` afterwards.

`mentionTokenAt(text, caret)` scans backwards from the caret over path characters and requires a
boundary before the `#`, so `C#` and `rgb(#fff` never open the menu. `applyMention` replaces the
token with the full path and reports where the caret goes.

**Rendering uses the server's own acceptance rule.** `scanInlineReferences` was added to
`packages/vcs/src/references.ts` and `parseInline` was rewritten in terms of it, so there is still
one regex, one code-fence masking pass, and one `#1234` rejection — and the browser cannot draw a
link over something the server did not record as a `message_reference`. `packages/core` already
uses the same module.

Live, in the browser, on a fresh tree:

```
autocomplete offered: ["#Game.Inventory.Persistence Inventory persistence",
                       "#Game.Inventory.UI Inventory UI",
                       "#Game.Inventory Inventory"]
composed: "the ammo readout is blocked on #Game.Inventory.UI and #Game.Nowhere does not exist"
mention rendered as a link to: Game.Inventory.UI
unresolvable token rendered as plain text: ["#Game.Nowhere"]
```

**The one honest divergence:** a *stale* path resolves server-side through `path_alias`; the corpus
holds only current paths, so a mention typed against an old address renders as plain text in the
client while the server has recorded the reference correctly. The failure direction is the safe one
— text rather than a link to the wrong place — and the mention still appears on the target node's
Mentions view, which is where it matters. Documented at the top of `lib/mentions.ts`.

---

## 4. What I did with the dev door

**Kept it, and made it conditional on the server.**

M1's button was unconditional: the client offered "Continue without a token (dev mode)" whether or
not the server had a dev mode, and found out it was wrong by failing afterwards. Phase 2 had already
added `GET /auth/status` → `{ instanceClaimed, devMode }` as a **public** probe for exactly this.

So now:

- The dev button renders **only when `status.devMode === true`**, i.e. only when the server is
  actually running `LATTICE_AUTH_MODE=dev`. A test asserts both directions.
- It sits under an **"Other ways in"** disclosure, in an amber-bordered box, whose text names
  `LATTICE_AUTH_MODE=dev`, says it grants an admin principal to unauthenticated requests, and says
  it is refused under `NODE_ENV=production` (phase 2's fatal startup guard).
- When it is in use the **header keeps saying `dev mode · <handle>` in amber** for as long as the
  session lasts. An anonymous session must never look like a signed-in one.
- The bearer `api_token` form is in the same disclosure but is **not** a dev hatch — it is a real,
  hashed, revocable credential and the way an agent or a script authenticates. It is tucked away
  because a person signing in should reach for a password.

The primary surface is handle + password, with registration beside it, and the first-run case is
stated on screen rather than being a secret:

> **Nobody has claimed this instance yet.** The first account needs no invite and becomes the
> admin — everyone after it registers with an invite that admin issues.

On a fresh instance the **Register tab is the default and the Sign in tab is disabled**, because
there is nothing to sign in to; the invite field is hidden entirely, because the first account does
not need one.

### Sessions ending

`AuthGate` has three states, not two: `checking` renders "Checking your session…" so a reload does
not flash the sign-in screen at somebody whose cookie is fine (the cookie is httpOnly — "am I signed
in" is a question only the server can answer, and there is a round trip).

A 401 from **any** query or mutation sets the cached session to `null` through a `QueryCache` /
`MutationCache` `onError` in `main.tsx` (`setQueryData`, not `invalidateQueries` — invalidating
would refetch, get another 401, and loop). The gate then takes over. **It swaps what is rendered
and never navigates**, so the hash is untouched and signing back in lands on the same node; the
screen says so by name. Verified in the browser:

```
signed out; hash preserved as #/n/Game.Combat.HUD
signed back in and landed on  #/n/Game.Combat.HUD
```

---

## 5. Realtime

No new socket and no new frame type. `LatticeProvider` still opens exactly one
`client.subscribe()`; `planInvalidation` learned the eight new kinds and `applyInvalidation`
learned six new invalidation kinds (`messages`, `decisions`, `references`, `channelSettings`,
`digests`, `unread`, plus `principals`).

Two facts the planner encodes, both from phase 3:

- **A message event names the channel, and `channel.id IS node.id`** — so `event.node_id` is
  already the id the message queries are keyed by. No lookup.
- **A reference event names the TARGET, not the source channel.** `reference.created` /
  `reference.removed` invalidate the *referenced* node's panes. Getting that backwards would leave
  the mentioned node stale, which is the exact failure the whole design avoids. There is a test
  asserting the source's panes are *not* invalidated.

`MentionWatch` needed the frame itself rather than a cache key, and a second `client.subscribe()`
would have been a second WebSocket running reconnect and catch-up against its own cursor. So the
provider gained `onEvent(listener)` — a fan-out over the one socket, invoked *after*
`applyInvalidation`, so a toast that offers to navigate somewhere is never raised before the data
behind it is on its way.

Mutations follow the existing pattern: optimistic with rollback, `Idempotency-Key` on every write,
**no invalidation on success** — the write's own event comes back over the socket and refetches
exactly what changed. `markChannelRead` is the single exception and says why: there is no
`channel.read` event by design (phase 1 §6), so nothing comes back to do it.

Confirmed with two browser contexts:

```
realtime: nate saw the message go 1 -> 2 without a reload (sentinel intact)
mention toast on nate: "Mentioned in Game.Inventory.Persistence: pinging #Tech.Build about the pipeline  [Open]"
```

The sentinel is a `window` value set before the other context posts and read afterwards; unchanged
means nothing reloaded.

---

## 6. The `z.coerce.boolean()` defect

`Boolean('false')` is `true`, so `?includeRevoked=false` turned the flag **on** and returned a 200.
Phase 3 fixed its own six flags with `queryFlagSchema` and flagged three it did not own. All three
now use the same helper:

| Flag | Where | Reachable as |
| --- | --- | --- |
| `includeArchived` | `packages/schema/src/api.ts` `searchQuerySchema` | `GET /search?includeArchived=false` |
| `includeDisabled` | `packages/schema/src/auth.ts` `listPrincipalsQuerySchema` | contract only — `GET /principals` takes no query |
| `includeRevoked` | `packages/schema/src/auth.ts` `listPathGrantsQuerySchema` | `GET /grants?includeRevoked=false` |

A test per flag, in `apps/server/test/auth-routes.test.ts` (`describe('a query-string \`false\`
means false')`): the two that are reachable over HTTP are driven over HTTP against a real revoked
grant and a real archived node; `includeDisabled` is asserted against the schema, because no route
exposes it and a test that pretended otherwise would be testing nothing.

The `includeArchived` case is worth noting: it is on `/search`, so the bug meant *a search that
asked to exclude archived work silently got more of it*.

`apps/server/src/routes/nodes.ts` has its own local `z.enum(['true','false'])` query schemas. Those
are correct (they reject `false` → true) and I left them alone; unifying them on `queryFlagSchema`
would widen them to accept `1`/`0` and change the OpenAPI document for no defect. Noted as a
follow-up, not done.

---

## 7. Deviations, and things that surprised me

1. **`packages/vcs` gained `scanInlineReferences`, and `apps/web` gained a dependency on
   `@lattice/vcs`.** Rendering `#path` needs the *offsets* the parser computes and throws away, and
   the alternative was a second regex in the browser that would eventually disagree with the server
   about what is a reference. `parseInline` was rewritten in terms of the new function, so there is
   still exactly one acceptance rule. `vcs` depends on `@lattice/schema` and zod alone, so it is
   browser-safe and adds no cycle. The vcs suite went 169 → 175 and nothing in it changed meaning.

2. **`describeError` no longer flattens a 403.** It said "This token is not allowed to do that."
   Phase 2's denials say `write denied: dana is a contractor with no path grants, so write on
   'Game.Combat.HUD' is not permitted` — every part of which is actionable. It now prefers the
   server's message. This is why the **decide** button is shown to everyone rather than hidden from
   contractors: deciding is `write` and posting is `post`, and "why can I not do this" with a real
   answer beats "where did that option go". Editing is different and *is* hidden, because it is
   about identity rather than power — no role may edit somebody else's message, including admin.

3. **`LatticeProvider` now owns the session.** Several components ask who is signed in — the gate,
   the header, the message list deciding which messages are yours to edit — and each asking the
   server would be several answers that can disagree. Same reasoning as the socket and the index
   being singletons. It also means the socket is gated on `signedIn` rather than on
   "is there a token in localStorage", which is the right question now that the credential is an
   httpOnly cookie this code cannot read.

4. **The unread badge had to be rolled up, and I only found that by driving the real app.** §2. A
   component test would have rendered an expanded tree and passed.

5. **The digest toggle needed to be optimistic.** Without it the checkbox does not move until the
   socket frame comes back, which reads as broken rather than as slow and makes people click twice.
   Caught the same way — Playwright's `check()` refused because the state had not changed yet.

6. **Threads cannot advertise themselves.** A message carries no reply count in the API, so an
   unopened thread cannot say it has replies; the "reply" affordance opens it and fetches on demand.
   This is a real gap and it belongs to the backend contract, not to this phase — a `replyCount` on
   `messageSchema`, or a `threadTs` rollup on the page envelope, would close it. Noted rather than
   worked around.

7. **The router grew node views, and old URLs still mean what they meant.** `channel` is the default
   and is never written into the hash, so `#/n/Game` is unchanged and every existing test still
   passes untouched. `#/n/<ref>/mentions`, `/digest`, and `/m/<id>` are addressable because a
   mention and a search hit are things you send somebody. An unknown suffix is `not-found` rather
   than silently opening the channel.

8. **Headless Chromium throttles timers in a backgrounded page**, so toasts that dismiss after 8s
   stacked up during the scripted run and covered the pane being screenshotted. That cost about
   twenty minutes of chasing a "mention toast never arrived" that was really a Playwright
   strict-mode violation over four stacked toasts. Not a product bug; the drive script now clears
   toasts before a screenshot.

9. **A message posted while a page is reloading is not seen by that page.** A fresh load has no
   `lastSeq` to replay from, so `subscribe()` starts listening at now. Inherent, and correct — the
   affected queries refetch on mount anyway. The drive script waits for the badge to read `live`
   before the other context posts.

10. **No boards, sprints, epics, kanban, or lanes.** A channel is a node's conversation: one list,
    one composer, threads one level deep, and three read-only views beside it. There is no status on
    a message, no ordering anybody can drag, and no column anywhere. The work already has a shape and
    it is the tree on the left.

---

## 8. Verification — verbatim

```
$ pnpm typecheck
packages/cli typecheck: no sources yet
plugins/git typecheck: no sources yet
plugins/perforce typecheck: no sources yet
plugins/perforce typecheck: Done
plugins/git typecheck: Done
packages/cli typecheck: Done
packages/schema typecheck: Done
packages/sdk typecheck: Done
packages/vcs typecheck: Done
packages/db typecheck: Done
packages/search typecheck: Done
packages/core typecheck: Done
apps/mcp typecheck: Done
apps/server typecheck: Done
apps/web typecheck: Done
exit=0

$ pnpm lint
> lattice@ lint /workspace/latticepm
> eslint .
                                   (no output, exit 0)

$ pnpm test
packages/vcs test:  Test Files  5 passed (5)
packages/vcs test:       Tests  175 passed (175)
packages/search test:  Test Files  6 passed (6)
packages/search test:       Tests  156 passed (156)
packages/core test:  Test Files  13 passed (13)
packages/core test:       Tests  239 passed (239)
apps/mcp test:  Test Files  8 passed (8)
apps/mcp test:       Tests  49 passed (49)
apps/server test:  Test Files  11 passed (11)
apps/server test:       Tests  133 passed (133)
apps/web test:  Test Files  11 passed (11)
apps/web test:       Tests  148 passed (148)
exit=0
```

175 + 156 + 239 + 49 + 133 + 148 = **900**, up from 819 (**+81**).

| Suite | Before | After | Added |
| --- | --- | --- | --- |
| `packages/vcs` | 169 | **175** | `scanInlineReferences` (6) |
| `packages/search` | 156 | 156 | — |
| `packages/core` | 239 | 239 | — |
| `apps/mcp` | 49 | 49 | — |
| `apps/server` | 130 | **133** | one per query flag (3) |
| `apps/web` | 76 | **148** | auth screens (13), channel surface (17), mentions (19), live-plan chat (9), router views (5), unread rollup (4), palette messages (4), a 403 message (1) |

`pnpm format:check` reports only the seven files that were already unformatted before this phase
(`.claude-scratch/*.md`, `docs/design-v1.md`, `docs/local-setup.md`).

### Migrations

**None.** Phase 1's `0005_chat.sql` was sufficient for phases 3 and 4 both; `0006_*.sql` does not
exist. On a database created from nothing:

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

### The app, driven in a real browser

Chromium via Playwright, two browser contexts, against a running API (`:4400`, database
`lattice_p4`, seeded) and the Vite dev server (`:5173`), on a database nobody had registered
against. Verbatim:

```
• sign-in screen, first-run banner visible
• registered and landed in the tree
• identity reads: "nateadmin▾"
• index phase: live
• channel open on Game.Combat.HUD
• autocomplete offered: ["#Game.Inventory.PersistenceInventory persistence","#Game.Inventory.UIInventory UI","#Game.InventoryInventory"]
• composed: "the ammo readout is blocked on #Game.Inventory.UI and #Game.Nowhere does not exist"
• mention rendered as a link to: Game.Inventory.UI
• unresolvable token rendered as plain text: ["#Game.Nowhere"]
• promoted to a Decision, pinned strip visible
• threaded reply posted
• inbound mention on Game.Inventory.UI, from: Game.Combat.HUD
• digest toggle false -> true; child activity from: Game.Combat.HUD
• Game's own channel is still empty: the digest never merged into it
• invite minted: lti_ol4zSvUg…
• dana registered from the invite and landed in the tree
• unread badges with the tree collapsed: [{"path":"Game","own":null,"below":"2"}]
• unread badges once expanded: [{"path":"Game.Combat.HUD","own":"2","below":null}]
• unread cleared on read
• realtime: nate saw the message go 1 -> 2 without a reload (sentinel intact)
• mention toast on nate: "Mentioned in Game.Inventory.Persistence: pinging #Tech.Build about the pipelineOpen×"
• palette message hit: "Game.Combat.HUDCombat HUD39the ammo readout is blocked on #Game.Inventory.UI and #Game.Nowh…"
• palette navigated to: #/n/30bde51c-a0c4-4794-8586-3c9a4bec03be/m/a4e102cd-e9df-4b8d-b712-f7b7ae02d607
• signed out; hash preserved as #/n/Game.Combat.HUD
• signed back in and landed on #/n/Game.Combat.HUD
• after edit: "nate now edited decision … the ammo readout is blocked on #Game.Inventory.Persistence now"
• done
```

The event log Postgres actually holds after that run, which is the same story from the other side:

```
 seq |          kind          |         event_node
-----+------------------------+----------------------------
  23 | principal.registered   |
  24 | message.posted         | Game.Combat.HUD
  25 | reference.created      | Game.Inventory.UI          <- the TARGET, not the poster
  26 | message.decided        | Game.Combat.HUD
  27 | message.posted         | Game.Combat.HUD            (the threaded reply)
  28 | channel.digest.changed | Game
  29 | invite.created         |
  30 | principal.registered   |
  31 | invite.accepted        |
  32 | message.posted         | Game.Combat.HUD            (dana, over the socket)
  33 | message.posted         | Game.Inventory.Persistence
  34 | reference.created      | Tech.Build                 <- the mention toast
  35 | message.edited         | Game.Combat.HUD
  36 | reference.removed      | Game.Inventory.UI          <- reconciled by the edit
  37 | reference.created      | Game.Inventory.Persistence
```

### Screenshots

`/workspace/latticepm/.claude-scratch/screenshots/`

| File | What |
| --- | --- |
| `01-sign-in-first-run.png` | The sign-in screen on an unclaimed instance — the first-run banner, the Register default |
| `02-composer-mention-autocomplete.png` | The `#` menu open over the composer |
| `03-channel-with-decision.png` | The channel surface: pinned Decision, message with a link and an unresolved token, tree intact |
| `04-inbound-references.png` | The Mentions view on `Game.Inventory.UI`, with the source channel named |
| `05-digest.png` | The digest on `Game`, on, showing child activity |
| `06-unread-second-account.png` | Dana's tree with the unread badge on `Combat HUD` |
| `07-realtime-channel.png` | Nate's channel after a message arrived from the other context |
| `08-mention-arrives.png` | The mention toast |
| `09-palette-messages.png` | The palette with node hits above and message hits below |
| `10-signed-out.png` | The session-ended notice |

### CORS — the thing that silently breaks the cookie

With `LATTICE_CORS_ORIGINS=http://127.0.0.1:5173`:

```
$ curl -si -X OPTIONS http://127.0.0.1:4400/auth/login -H "Origin: http://127.0.0.1:5173" ...
HTTP/1.1 204 No Content
access-control-allow-origin: http://127.0.0.1:5173
access-control-allow-credentials: true
...
$ curl -si -X POST http://127.0.0.1:4400/auth/login -H "Origin: http://127.0.0.1:5173" ...
HTTP/1.1 200 OK
access-control-allow-origin: http://127.0.0.1:5173
access-control-allow-credentials: true
set-cookie: lattice_session=lts_jFc1…; Max-Age=2591999; Path=/; HttpOnly; SameSite=Lax
```

Without it, on the same server binary and the same database:

```
HTTP/1.1 204 No Content
access-control-allow-origin: http://127.0.0.1:5173
access-control-expose-headers: location, lattice-node-id, idempotency-replay
access-control-allow-methods: GET, POST, PATCH, PUT, DELETE, OPTIONS
```

— **no `access-control-allow-credentials`**, so the browser drops the cookie, the app appears to
sign in, and the next request comes back 401. Documented in `docs/local-setup.md` §7 with its own
callout and in the summary table.

---

## 9. For phase 5

- **`replyCount` is the gap.** A message carries none, so a thread cannot advertise itself before it
  is opened (§7.6). Adding it to `messageSchema` and the page envelope is a small backend change
  that would visibly improve the channel.
- **`apps/web/e2e/` was not updated.** The five M1 Playwright specs still seed
  `localStorage['lattice.devMode'] = 'true'` and start their API with `authMode: 'dev'`, which still
  works — the dev door is offered when the server reports it, and `devMode` in storage still bypasses
  the form. They were not extended to cover chat; the drive above did that work outside the committed
  suite. If phase 5 wants them, `e2e/fixtures.ts`'s `open()` is where a real registration would go,
  and `GRAPH_TABLES` there does not yet truncate `message_reference` or `channel_read` (it does
  truncate `message`, which cascades to both — worth confirming rather than assuming).
- **The client resolves `#path` against current paths only**, so a mention typed at a stale address
  renders as text (§3). If that starts to matter, the fix is to ship `path_alias` into the corpus
  snapshot, not to add a request per message.
- `apps/server/src/routes/nodes.ts` still has three local `z.enum(['true','false'])` query schemas.
  Correct, but not `queryFlagSchema` (§6).
