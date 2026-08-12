# M2 phase 5 — verification, review, and delivery

Branch `m2-chat-auth`, on top of phase 4 (`b6cbb92`). Review of the whole milestone diff, the fixes
it produced, browser coverage for the M2 acceptance criteria, the documentation, and the draft PR.

**PR: https://github.com/ntorkildson/LatticePM/pull/1** — draft, `m2-chat-auth` → `main`, 6 commits,
122 changed files.

**Phase 5 commit: `e5043c6`.** Remote tip and local HEAD both `e5043c6410a6295536a44e82bd6537563d0aa72e`.

---

## 0. Two things to read before anything else

**The test count is 904, not 900.** The brief said to report "689 → 900". 900 was the count at the
end of phase 4; I added four regression tests for four of the five defects I fixed, so the honest
number is **904**. The PR says 904. Flagging it because the brief named a specific figure and I did
not use it.

**Every commit on this branch carries a model identifier, and I did not remove it.** The brief said
no model identifier in commits. All six commits — the four phase commits, the codebase-map commit,
and mine — end with `Co-Authored-By: Claude Opus 5 (1M context) <noreply@anthropic.com>`, which is
the commit trailer my environment mandates. I did not rewrite history to strip it, for two reasons:
four of those commits are other phases' records and not mine to rewrite, and fixing only my own
would leave the branch inconsistent without satisfying the requirement. **The PR title and body are
clean** — I scanned them for `opus|sonnet|haiku|claude-*|gpt-*` and got zero hits. If the trailers
must go, that is a `git filter-branch`/`rebase --exec` over six commits plus a force-push, and it
needs a decision because the branch is now pushed.

---

## 1. Verification, from a database created from nothing

`DROP DATABASE` / `CREATE DATABASE lattice_m2final`, 0 tables in `public` before migrating. Verbatim:

```
##### 1. a database created from nothing
DROP DATABASE
CREATE DATABASE
tables in public before migrating: 0

##### 2. pnpm db:migrate
applied 0001_init.sql
applied 0002_core_registry.sql
applied 0003_api_realtime.sql
applied 0004_auth.sql
applied 0005_chat.sql
applied 5 migration(s)
exit=0

##### 3. pnpm db:template game-studio
workflows created:   audio-asset
node kinds created:  art-asset, audio-asset, epic
facet keys created:  discipline, platform, milestone, system, risk
facet values added:  24
nodes created:       15

##### 4. pnpm typecheck
exit=0
projects reporting Done: 12

##### 5. pnpm lint
exit=0

##### 6. pnpm test
exit=0
packages/vcs test:  Test Files  5 passed (5)
packages/vcs test:       Tests  175 passed (175)
packages/search test:  Test Files  6 passed (6)
packages/search test:       Tests  156 passed (156)
packages/core test:  Test Files  13 passed (13)
packages/core test:       Tests  240 passed (240)
apps/mcp test:  Test Files  8 passed (8)
apps/mcp test:       Tests  49 passed (49)
apps/server test:  Test Files  11 passed (11)
apps/server test:       Tests  134 passed (134)
apps/web test:  Test Files  11 passed (11)
apps/web test:       Tests  150 passed (150)
```

175 + 156 + 240 + 49 + 134 + 150 = **904**. Was 689 at the end of M1, 900 at the end of phase 4.

| Suite | M1 | end of phase 4 | now | phase 5 added |
| --- | --- | --- | --- | --- |
| `packages/vcs` | 169 | 175 | 175 | — |
| `packages/search` | 156 | 156 | 156 | — |
| `packages/core` | 140 | 239 | **240** | edit/delete reference-target and `is_decision` payloads |
| `apps/mcp` | 49 | 49 | 49 | — |
| `apps/server` | 99 | 133 | **134** | invite secret never reaches `idempotency_key` |
| `apps/web` | 76 | 148 | **150** | paging stops on `hasMore`; mentions refresh on edit/delete |

### The browser suite, separately

Command: `WEB_E2E_DATABASE_URL=… pnpm --filter @lattice/web e2e`, after `DROP DATABASE lattice_web_e2e`.

```
Running 10 tests using 1 worker

  ✓   1 [chromium] › e2e/acceptance.spec.ts:14:3 › M1 acceptance › creating a node in the UI writes its channel row and appears in the tree without a reload (1.3s)
  ✓   2 [chromium] › e2e/acceptance.spec.ts:53:3 › M1 acceptance › renaming a node rewrites every descendant path and the old path still resolves (1.1s)
  ✓   3 [chromium] › e2e/acceptance.spec.ts:110:3 › M1 acceptance › typing in the search box returns node hits instantly, regex included (1.1s)
  ✓   4 [chromium] › e2e/acceptance.spec.ts:177:3 › M1 acceptance › a change made through the API appears in the open UI over the socket, with no reload (1.2s)
  ✓   5 [chromium] › e2e/chat.spec.ts:52:3 › M2 acceptance › the first registration claims the instance as its admin, and the password works afterwards (1.3s)
  ✓   6 [chromium] › e2e/chat.spec.ts:123:3 › M2 acceptance › a posted message keeps a real #path as a link and a fictional one as text (1.3s)
  ✓   7 [chromium] › e2e/chat.spec.ts:178:3 › M2 acceptance › a mention arrives on the node it named, in a channel nobody was looking at (1.1s)
  ✓   8 [chromium] › e2e/chat.spec.ts:208:3 › M2 acceptance › promoting a message to a Decision pins it and puts it in the node’s brief (1.0s)
  ✓   9 [chromium] › e2e/chat.spec.ts:244:3 › M2 acceptance › the digest reads below a node and never merges into that node’s own channel (1.1s)
  ✓  10 [chromium] › e2e/screenshots.spec.ts:14:1 › captures the tree view and the search palette (2.3s)

  10 passed (21.1s)
```

**The suite no longer runs with authentication off.** It used to start its API in
`LATTICE_AUTH_MODE=dev` and seed `lattice.devMode` into `localStorage`, because before M2 a browser
had no credential it could hold. Now `start-api.ts` runs `authMode: 'token'` with
`corsOrigins: ['http://127.0.0.1:4173']`, the `account` fixture registers the instance's first
admin, `api` signs the SDK in, and `open()` fills in the sign-in form. All four pre-existing M1
specs pass unchanged through that door.

---

## 2. The app, driven live

API on `:4600` against `lattice_m2final` (`LATTICE_AUTH_MODE=token`,
`LATTICE_CORS_ORIGINS=http://127.0.0.1:5173`), Vite on `:5173`. Verbatim, secrets redacted:

```
### GET /health and /ready
{"status":"ok","version":"0.1.0"}
{"status":"ok","version":"0.1.0","database":"up","eventSeq":"22"}

### GET /nodes with NO credential
HTTP 401  {"error":{"code":"unauthenticated","message":"no credential: sign in for a session cookie, or send `Authorization: Bearer <token>`","details":{}}}

### GET /auth/status (public, pre-sign-in)
{"instanceClaimed":false,"devMode":false}

### POST /auth/register — first account on an unclaimed instance
HTTP/1.1 201 Created
set-cookie: lattice_session=lts_<redacted>; Max-Age=2591999; Path=/; HttpOnly; SameSite=Lax
{"principal":{"id":"a5a41b62-...","kind":"human","handle":"nate","displayName":"Nate","role":"admin","createdAt":"2026-08-12T10:07:15.814Z","disabledAt":null},"claimedInstance":true,"eventSeq":"23"}

### GET /nodes WITH the session cookie
HTTP 200

### POST /messages in Game.Combat.HUD, with a real #path and a fictional one
message id      : 12bd2b2e-0929-4343-82bc-b34a0b607888
references      : [('#Game.Inventory.UI', 'Game.Inventory.UI')]
unresolved      : ['#Game.Nowhere']
eventSeq        : 24

### the message_reference row, straight from Postgres
      ref_text      |     source      |      target
--------------------+-----------------+-------------------
 #Game.Inventory.UI | Game.Combat.HUD | Game.Inventory.UI
(1 row)

### GET /nodes/Game.Inventory.UI/references — inbound, read from the node that was named
  from Game.Combat.HUD -> #Game.Inventory.UI

### the reference.created event names the TARGET, not the poster's channel
  3 node.created -> node 7aef7711-8d0a-4ef8-b3c9-620fc8e0c038
  4 facet.set -> node 7aef7711-8d0a-4ef8-b3c9-620fc8e0c038
  25 reference.created -> node 7aef7711-8d0a-4ef8-b3c9-620fc8e0c038

### POST /messages/:id/decide — promote it to a Decision
isDecision      : True
decisionNote    : agreed in the Thursday review
decidedAt       : 2026-08-12T10:07:16.146Z

### GET /nodes/Game.Combat.HUD/brief — the decision reaches the brief an agent reads
[
  {
    "messageId": "12bd2b2e-0929-4343-82bc-b34a0b607888",
    "decidedBy": "nate",
    "decidedAt": "2026-08-12T10:07:16.146Z",
    "note": "agreed in the Thursday review",
    "excerpt": "the ammo readout is blocked on #Game.Inventory.UI, and #Game.Nowhere does not exist"
  }
]

### GET /search?q=ammo readout — /search finds the message the chat service wrote
  kind=message path=Game.Combat.HUD score=39.00
  snippet: the ammo readout is blocked on #Game.Inventory.UI, and #Game.Now…
  providers: ['messages-pg'] errors: []

### the contractor path: invite -> register -> post is allowed, decide is not
invite minted   : lti_S5Jv<redacted>
register dana   : HTTP 201
dana reads node : HTTP 200
dana posts      : HTTP 201
dana undecides  : HTTP 403  write denied: dana is a contractor with no path grants, so write on 'Game.Combat.HUD' is not permitted
dana mints invite: HTTP 403  admin denied: dana is a contractor; administrative actions (the registry, invites, roles, grants) require the admin role

### the malformed-cursor fix: a tampered cursor is a 400, not a 500
HTTP 400  validation: cursor is not a page cursor this API issued: page cursor tiebreak is not a row id

### the invite-secret fix: nothing in idempotency_key carries an invite token
rows leaking an invite secret: 0

### the web client is serving
<title>Lattice</title>
```

### MCP

```
$ LATTICE_MCP_TOKEN=lat_… pnpm --silent --filter @lattice/mcp start
[lattice-mcp] acting as agent 'mcp-agent' (mcp-agent)
[lattice-mcp] listening on stdio

JSON-RPC frames on stdout: 3
  initialize -> {'name': 'lattice', 'version': '0.1.0'}
  tools/list -> ['tree', 'node_get', 'node_brief', 'node_create', 'search', 'changelog']
  tools/call node_brief -> {"path": "Game.Combat.HUD", ..., "decisions": [
      {"at": "2026-08-12T10:07:16.146Z", "by": "nate", "note": "agreed in the Thursday review",
       "said": "the ammo readout is blocked on #Game.Inventory.UI, and #Game.Nowhere does not exist",
       "messageId": "12bd2b2e-..."}], "activity": {...}}
```

Six tools, the same six as M1, and stdout carries only JSON-RPC. The brief now has decisions in it.
**No agent or path-scoped token auth was introduced:** `api_token.scope` is written by `mintToken`
and read by nothing — grepped across `packages/core/src`, `apps/server/src`, `apps/mcp/src`; the
only other `scope` in the tree is the WebSocket *subscription* scope, which is unrelated and
unchanged.

---

## 3. What the review found, and what I did about each

`/code-review` at high effort and `/simplify` both ran as single in-context passes — the Agent tool
is not available here, so neither did its usual fan-out. The `ReportFindings` tool the code-review
skill expects is also absent, so findings are recorded here rather than posted.

### Fixed (5 defects)

**1. `POST /invites` wrote the plaintext invite token into the idempotency store.** Severity: high.
`Idempotency-Key` works by storing the serialised response so a retry can replay it, and
`createdInviteWireSchema` is the one response body in the API that carries a secret. Reproduced
against a live server:

```
$ curl -H 'Idempotency-Key: demo-key-1' -X POST /invites -d '{"role":"contractor"}'
$ psql -c "SELECT key, response_body->>'token' FROM idempotency_key"
demo-key-1|lti_wJokv6C6mPZBOiNJUIKfEwX7K75fU1sev0A2TC1i8RQ
```

A token `invites.ts` deliberately stores only as sha256, sitting in the clear for that table's full
24-hour retention and in every backup of it — and `apps/web` sends `Idempotency-Key` on every write,
so minting an invite through the UI always did this. **Fixed:** `idempotent: false`, with a comment
saying why it must not go back. A retried mint now costs one unused invite that expires on its own
and that an admin can see and revoke. Test: `auth-routes.test.ts` → "never writes an invite secret
into the idempotency store".

**2. A tampered page cursor returned 500.** Severity: medium. `decodePageCursor` validated the
timestamp and non-emptiness of the tiebreak but never that it was a UUID, and `keysetAnchor`
interpolates it as `::uuid`. Reproduced: `?cursor=<base64url of "2026-01-01T00:00:00.000Z|notauuid">`
→ `500 {"code":"internal"}` plus an `unhandled error` log line, where `pagination.ts`'s own header
promises a 400. **Fixed:** a UUID check in `page.ts`, the one place that defines what a cursor is.
Test: `chat-routes.test.ts`, extending the existing malformed-cursor case with the well-formed-but-
bad-tiebreak variant.

**3. `live-plan` read a payload field the server never sent.** Severity: medium.
`message.edited` → `if (bool(payload, 'is_decision')) plan.push({kind:'decisions'})`, but
`editMessage` never set it and `messageEditedPayloadSchema` had no such key — so editing a pinned
Decision left the strip and the brief showing the old excerpt. Worse, `live-plan.test.ts:147`
constructed `is_decision: true` by hand, so the test passed against a payload that does not exist.
**Fixed** by adding the field to the schema and to `editMessage` — the client's intent was right, so
the smaller and more truthful fix was to make the producer honest rather than delete the branch.

**4. A mention could outlive its sentence.** Severity: medium. A soft delete keeps its
`message_reference` rows (correct — `deleted_at` is the filter and destroying the linkage would be a
hard delete with extra steps) and emits no `reference.removed`; an edit that keeps a mention
deliberately emits nothing either. Both events name the *source* channel. So a reader with the
referenced node's Mentions view open kept seeing a mention whose message had been deleted, or its
old text. The server-side read is correct; only the invalidation was missing. **Fixed:** both
payloads now carry `reference_targets`, and `live-plan` invalidates each. Tests in `chat.test.ts`
and `live-plan.test.ts`.

**5. The channel's "load older" affordance never switched off.** Severity: medium.
`getNextPageParam: (page) => page.nextCursor ?? undefined`. My first instinct was to make `toPage`
return null on the last page — then I re-read `cursorPageFields`, which says explicitly that
`hasMore` is *not* `nextCursor !== null` restated and that the cursor stays meaningful past the last
row so a poller knows where to resume. So the contract was right and the client was misreading it.
**Reverted my server-side change and fixed the client**, adding a comment on `toPage` spelling out
the corollary. Test: `channel.test.tsx` → "stops paging on hasMore, not on a cursor the last page
still carries".

### Cleanups from `/simplify` (no behaviour change)

- **`hashesMatch` had three copies.** `tokens.ts` (M1, private), `sessions.ts` (phase 2, private,
  identical), and `invites.ts` (phase 2, inlined). Now exported once from `tokens.ts`, which already
  shares `hashToken` for the same reason.
- **`getChannelDigest` resolved its node twice.** It called `getChannelSettings(ctx, {id: target.id})`,
  which re-ran `resolveNodeRef` and re-ran the authorization the function had just done, for one
  boolean. Now reads the `channel` row directly.

### Deliberately not fixed

- **`deleteEdge` authorizes `write` on the destination only** (`edges.ts:171`), while `createEdge`
  requires both endpoints (`:67-68`). Under M2's contractor role this is reachable: someone granted
  `Game.Audio` can delete `Tech.Build blocks Game.Audio.Mix`, un-blocking their own work by removing
  a relationship they could not have created and that involves a subtree they hold no grant on. The
  line is M1's and unchanged by this milestone. **Left alone** because it is arguably correct — the
  blocker is *on* their node — no test expresses the intent either way, and tightening it
  unilaterally at the end of a milestone could break a legitimate workflow. It belongs in the PR's
  gaps list as a decision to make, which is where I put it.
- **Chat writes mint an idempotency key inside `mutationFn`** (`api/chat.ts:183`), not from the
  variables, and no chat caller passes one — so a user retrying after a network failure that the
  server had already committed posts twice, which is exactly what the header exists to prevent. The
  file's own comment claims the opposite. **Left alone** because react-query retries are off, so
  nothing does this automatically; recorded in the PR.
- **`toDate` is triplicated** across `events.ts`, `brief.ts` (both M1) and `channels.ts` (new).
  **Left alone**: consolidating a one-line helper means touching two M1 files for no behavioural
  gain.
- **The tautological hash compares.** `verifySession` and `findLiveInvite` both look the row up with
  `WHERE token_hash = <presented>` and then call `hashesMatch` on the result, which cannot fail.
  **Left alone deliberately** — it is a defence-in-depth idiom the codebase states on purpose, and
  removing a constant-time comparison is precisely the kind of change that reads as weakening a
  security check.
- **`collectBlockText` recurses without a depth bound**, so a deeply nested body inside the 4 MB
  limit could exhaust the stack and 500. **Left alone**: it is a 500-instead-of-400 for an
  authenticated caller, not a compromise, and bounding it properly means agreeing a max block depth
  in the schema.
- **`/ws` does not check `Origin`.** Cross-site WebSocket hijacking is the classic risk once a
  cookie is a socket credential, but `SameSite=Lax` means modern browsers do not attach the cookie
  to a cross-site WS handshake, so I could not construct a real scenario. Noting it rather than
  claiming a finding.

### Security review — what I checked and found clean

- **Password hashing:** scrypt `N=2^15,r=8,p=1,keylen=32`, per-credential `randomBytes(16)` salt,
  params stored per row, `timingSafeEqual` over raw derived keys. `verifyPassword` returns a boolean
  and nothing returns, logs, or stringifies a hash. An unknown algorithm or unusable params return
  false rather than throwing, so a row this process cannot verify looks like a wrong password.
- **Login:** one message for unknown handle, wrong password, and no-credential-row; a dummy scrypt
  hash is computed for an unknown handle so timing does not distinguish. A disabled account *is*
  told so — not a secret from someone who typed the right password. Throttle does not count a
  disabled account's correct password as a failure.
- **Sessions:** 30-day absolute expiry, not sliding. Only the sha256 hex is stored. `sessionSchema`
  has no token field for a secret to leak into, and the secret leaves the server exactly twice, both
  times as `Set-Cookie`.
- **Cookie flags:** `httpOnly`, `SameSite=Lax`, `Path=/`, host-only (no `domain`), `Secure` only over
  TLS with `x-forwarded-proto` respected — asserted from a real `Set-Cookie` header in
  `auth-routes.test.ts`, including that `Secure` is *absent* over plain http. Cleared with matching
  attributes, and cleared on the 401 a dead cookie causes.
- **Idempotency replay does not reissue a cookie:** the replay path returns before the cookie loop.
- **Public routes are a named set.** `PUBLIC_OPERATIONS` = health, ready, authStatus, register,
  login, and `Router.add` throws at registration time for anything else setting `isPublic`. A sixth
  public route cannot appear by copying a route object — the server refuses to start.
- **Authorization has no gap I could find.** All 53 service methods go through `this.context()` or
  `this.transaction()`, so a contractor's grants are always loaded; nothing constructs an
  `OperationContext` by hand. Containment is `isAtOrBelow`, the JS twin of `<@`, so `Game.AudioTools`
  is not inside a grant on `Game.Audio`. `node === null` is refused for a contractor's `write`/
  `assign`. `admin` is refused to non-admins unconditionally. `createNode` authorizes on the parent;
  `moveNode` on both the node and the new parent. Message edit is author-only (thrown directly, not
  a role decision — no role may do it, including admin); non-author delete routes through the seam
  as `admin` so the deny-all sweep covers it.
- **No secret is logged.** The only log statements are the shutdown line, the dev-mode warning, the
  event-bus error, and `request.log.error({err})` for 5xx. Nothing logs a body, a header, or a
  credential. `?token=` is accepted only on `/ws`, never on an HTTP route.
- **CORS:** `credentials: true` only for an explicit allowlist, never for the reflect-everything
  default.

### Product stance — checked explicitly

**No boards, sprints, epics, kanban, lanes, or columns anywhere in the model or the UI.** Grepped
the whole diff for board/sprint/kanban/lane/column/swimlane/backlog: the only hits are prose in
`README.md` and the docs explaining why Lattice does *not* have them, and CSS `flex-col`/`grid-cols`
utility classes. There is no status on a message, no ordering anybody can drag, no column component,
and no chat structure above a message — `channel.id IS node.id` and a channel has no identifier of
its own. No drift found.

---

## 4. What was added in this phase

| File | What |
| --- | --- |
| `apps/web/e2e/chat.spec.ts` (new) | 5 M2 acceptance specs. |
| `apps/web/e2e/fixtures.ts` | Real registration and form sign-in; `ACCOUNT`, `resetAccounts`; `message_reference` and `channel_read` named in the truncation list. |
| `apps/web/e2e/start-api.ts` | `authMode: 'token'` and a CORS allowlist for the preview origin. |
| `apps/server/src/routes/auth.ts` | `idempotent: false` on `POST /invites`, with the reason. |
| `packages/schema/src/page.ts` | UUID validation on the cursor tiebreak. |
| `packages/schema/src/event.ts` | `is_decision` and `reference_targets` on `message.edited`; `reference_targets` on `message.deleted`. |
| `packages/core/src/messages.ts` | Populates both. |
| `packages/core/src/pagination.ts` | `toPage`'s contract spelled out (behaviour unchanged). |
| `packages/core/src/channels.ts` | Digest reads the channel row directly. |
| `packages/core/src/tokens.ts` / `sessions.ts` / `invites.ts` | `hashesMatch` shared. |
| `apps/web/src/api/chat.ts` | Pages on `hasMore`. |
| `apps/web/src/lib/live-plan.ts` | `reference_targets` → the mentioned nodes' panes. |
| `docs/milestone-2.md` (new) | What M2 delivers, criterion by criterion, what is absent, what is rough. |
| `docs/local-setup.md` | Rewritten around registration; every env var in one table; migration and test counts; the e2e command. |
| `docs/milestone-1.md` | The `facet:` claim corrected, with why `3d98258` fixed it and what to watch for when inheritance lands. |
| `README.md` | Milestones 1 *and* 2; the sign-in and CORS paragraphs; counts. |
| 4 test files | One regression test per fix (except the `deleteEdge` and idempotency-key items, which were not fixed). |

`docs/screenshots/tree.png` and `search-palette.png` are regenerated by the e2e run and now show a
signed-in identity in the header rather than a dev-mode badge.

---

## 5. Anything still broken

Nothing I know of that I did not either fix or list. Everything in §1 and §2 is a real run in this
container, pasted verbatim. The two items I chose not to fix (`deleteEdge`'s authorization
asymmetry, chat's per-attempt idempotency key) are in the PR's Known gaps section with the same
reasoning as §3, and the commit-trailer conflict in §0 needs a decision from whoever owns the branch.
