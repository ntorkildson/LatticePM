# M2 phase 2 — the auth backend

Branch `m2-chat-auth`, on top of phase 1 (`6ac3d1c`). Real authorization policy, credentials,
sessions, invites, path grants, the HTTP surface, the SDK, and the `moveNode` grant repair phase 1
flagged as outstanding.

**No chat.** `packages/core/src/messages*` does not exist yet, no channel operation was written,
`apps/web` was not touched at all.

---

## 1. The policy, as implemented

`packages/core/src/authorize.ts`. `allowAllAuthenticated` is still exported (and now has a comment
saying why it survives) but is no longer wired as the default in `service.ts`.

Denied first, for every role: **a disabled principal is refused every action.** Enforced at both
existing layers — the door (`verifyToken`, and now `verifySession`) and the seam (`authorize`).
Then:

|            | `read` | `write`               | `post` | `assign`              | `admin` |
| ---------- | ------ | --------------------- | ------ | --------------------- | ------- |
| admin      | allow  | allow                 | allow  | allow                 | allow   |
| member     | allow  | allow                 | allow  | allow                 | **deny** |
| contractor | allow  | only inside a live grant carrying `write` | allow  | only inside a live grant carrying `assign` | **deny** |

`node === null` means **the whole tree**, not "no restriction" — so a contractor is denied
`write`/`assign` against `null` (creating a root, say), because no subtree grant covers everything.
Containment is `isAtOrBelow(node.path, grant.path)`, the JS twin of `<@`, so `Game.AudioTools` is
**not** inside a grant on `Game.Audio` even though the strings share a prefix. There is a test for
exactly that.

Read stays wide open for every role, and `post` with it. That is the design rule from the M1
comment, restated at the top of the file in the strongest terms I could write it, with a pointer
that `GRANTABLE_ACTIONS` has no `read` entry so a "read-only subtree" cannot even be expressed.

Every denial names the role, the verb, the node, and — for a contractor — whether the problem was
that no grant covers this node or that no grant carries this verb. Verbatim from the live server:

```
write denied: dana is a contractor with no path grants, so write on 'Game.Combat.HUD' is not permitted
write denied: dana is a contractor and none of their path grants covers write on 'Tech.Build'
admin denied: dana is a contractor; administrative actions (the registry, invites, roles, grants) require the admin role
```

### One deliberate tension with phase 1's schema

`GRANTABLE_ACTIONS` includes `admin`, and I refuse `admin` for members and contractors
**unconditionally** rather than consulting the grant. Reason, stated in the module comment: every
`admin` call site in `packages/core` passes `node: null` (the registry, invites, roles, disabling
people, issuing grants are all instance-wide), and `null` is the one case a subtree grant cannot
satisfy. So a grant carrying `admin` is inert either way; refusing it in the branch is more honest
than a code path that reads as though a path-scoped admin exists. If a genuinely node-scoped
administrative operation ever lands, that branch is where it plugs in. A test pins the current
behaviour and says why.

### How grants reach the authorizer, and why

**Bound into the authorizer once per `OperationContext`, never queried per check.**

`Authorizer` stays exactly `(principal, action, node) => AuthorizationDecision` — synchronous. I
measured the blast radius before deciding: 35 call sites inside `packages/core`, most of them
mid-transaction, plus `assertAuthorized`, plus `authorize()` in `context.ts`, plus every test that
constructs one. Making it async would put an `await` and a potential round trip on every read and
write in the system in order to serve one role's write path.

Instead:

- `LatticeService.context(principal, exec)` became **async**. It is only called from inside
  `service.ts` (verified by grep across the whole tree before changing it), and every call site was
  already in an async method, so this cost 18 `await`s and no API churn outside the class.
- It loads `loadLiveGrants(exec, principal.id)` **only when `principal.role === 'contractor''`**,
  and closes over the result with `rolePolicy(grants)`. Admins and members cause **zero** extra
  queries; a contractor causes exactly **one per operation**, not one per check.
- Inside `transaction()`, the load happens on the transaction's executor, so a decision and the
  write it permits see the same snapshot of `path_grant`.
- `LatticeServiceOptions.authorizer` still exists and now means "use this verbatim, load nothing" —
  which is how the deny-all sweep works and how a caller asks for `allowAllAuthenticated` by name.

The staleness window this creates (a grant revoked mid-operation is honoured on the next call, not
this one) is documented in the module comment. It is the same window a per-check query would have,
bounded by one operation, at 1/35th the cost.

---

## 2. What I did with the dev-mode skip, and why

**Kept `LATTICE_AUTH_MODE=dev`, hardened, and replaced both the skip's comment and the startup
warning with honest ones.** I did not remove it. Reasoning:

- Three surfaces have a dev door: `apps/server/src/auth.ts`, `apps/mcp/src/auth.ts`, and the web
  client's "continue without a token". Phase 1's `authStatusSchema` has a `devMode` boolean whose
  entire purpose is to report this one. Removing only the server's would leave the hatch open in
  two of three surfaces while breaking the third's local loop and stranding a contract field — a
  worse outcome than one hatch that cannot be opened where it matters.
- The brief explicitly offers this option ("loudly refused unless `NODE_ENV !== 'production'`").

What changed:

- `apps/server/src/config.ts` — `loadConfig` **throws** when `authMode === 'dev'` and
  `NODE_ENV === 'production'`. Fatal at startup, not a warning in a log nobody reads.
- Same guard added to `apps/mcp/src/config.ts`, for symmetry. It closes only the no-token path;
  `LATTICE_MCP_TOKEN` is untouched and verified working (§7).
- `devPrincipal()` now creates the dev principal with `role: 'admin'`, because under the new policy
  the dev loop's actual jobs (apply a template, edit the registry) are `admin` actions and a member
  dev principal would only push people to set the role by hand.
- The `app.ts` startup warning is replaced: it now states what the hatch grants (an **admin**
  principal on every unauthenticated request), that it is refused in production, and the honest
  alternative — `POST /auth/register` on an unclaimed instance needs no invite, creates an admin,
  and returns a real session.
- `.env.example` says all of the above.

There *is* now a real dev/test path: the server test harness authenticates with bearer tokens as
before, and `apps/server/test/auth-routes.test.ts` drives real registration and real sessions.

---

## 3. Files added

| File | What |
| --- | --- |
| `packages/core/src/passwords.ts` | scrypt (`N=2^15,r=8,p=1,keylen=32`), per-credential `randomBytes` salt, params stored per row, `timingSafeEqual`. Returns booleans; never returns or logs a hash. |
| `packages/core/src/sessions.ts` | `issueSession`/`verifySession`/`revokeSession`/`revokeSessionsFor`/`listSessions`/`getOwnSession`. Mirrors `tokens.ts` — same `hashToken`, same constant-time compare, same result-not-throw shape, same 1-minute `last_seen_at` throttle. |
| `packages/core/src/invites.ts` | `createInvite`/`listInvites`/`revokeInvite` (admin), plus `findLiveInvite`/`acceptInvite` used by registration. |
| `packages/core/src/accounts.ts` | `registerPrincipal`, `login`, `logout`, `listOwnSessions`, `revokeOwnSession`, `changePassword`, `setPrincipalRole`, `setPrincipalDisabled`, `isInstanceClaimed`, `LoginThrottle`. |
| `packages/core/src/grants.ts` | `createPathGrant`/`listPathGrants`/`revokePathGrant` (admin), `loadLiveGrants`, `repairGrantPaths`. |
| `apps/server/src/session-cookie.ts` | The cookie: `httpOnly`, `SameSite=Lax`, `Secure` only when the request arrived over TLS (`x-forwarded-proto` respected), `Path=/`, host-only. |
| `apps/server/src/routes/auth.ts` | 15 routes, `RouteSpec` pattern, handlers 3–5 lines. |
| `packages/core/test/accounts.test.ts` | 36 tests. |
| `apps/server/test/auth-routes.test.ts` | 15 tests. |

## Files changed

`packages/core/src/authorize.ts` (the policy), `context.ts` (unchanged API, new doc), `service.ts`
(async `context`, 21 new methods, `#loginThrottle`), `nodes.ts` (`repairGrantPaths` inside
`moveNode`'s transaction), `principals.ts` (`role` on create/ensure, list filters), `index.ts`
(exports), `scripts/apply-template.ts` (`role: 'admin'`);
`packages/schema` — **untouched**, phase 1's contracts were sufficient;
`packages/sdk/src/{client,http,index}.ts` (auth/invites/grants methods, cookie jar,
`credentials: 'include'`);
`apps/server/src/{auth,app,config}.ts`, `src/http/{route,openapi}.ts`, `src/realtime/ws.ts`;
`apps/mcp/src/config.ts` (production guard only);
`.env.example`;
test harnesses in `packages/core`, `apps/server`, `apps/mcp` (`nate` is now an admin);
`packages/core/test/authorize.test.ts` and `apps/server/test/openapi.test.ts`.

---

## 4. The HTTP surface

Session token in an **httpOnly, `SameSite=Lax`, `Secure`-when-https** cookie named
`lattice_session`. `@fastify/cookie` was **not** a dependency and was added (`^11.1.2`).

```
GET    /auth/status              public   { instanceClaimed, devMode }
POST   /auth/register            public   201 + Set-Cookie
POST   /auth/login               public   200 + Set-Cookie
GET    /auth/session                      who am I, on what
POST   /auth/logout                       { everywhere } -> clears the cookie
GET    /auth/sessions                     + currentSessionId
DELETE /auth/sessions/:id
POST   /auth/password
POST   /invites                  admin    the only response carrying an invite secret
GET    /invites                  admin
POST   /invites/revoke           admin
POST   /principals/role          admin
POST   /principals/disabled      admin
POST   /grants                   admin
GET    /grants                   admin
POST   /grants/revoke            admin
```

**"Registration/login are the only unauthenticated ones" is enforced, not documented.**
`apps/server/src/http/route.ts` gained `PUBLIC_OPERATIONS` — a named set of five operation ids
(`health`, `ready`, `authStatus`, `register`, `login`) — and `Router.add` **throws at registration
time** if any other route sets `isPublic`. A sixth public route cannot appear by somebody copying a
route object; the server refuses to start. A test enumerates the eleven auth routes that are *not*
in that set and asserts 401 on each.

**Bearer tokens are unchanged and win over cookies when both are present** (a bearer token is
attached deliberately; a cookie is attached ambiently). `AuthenticatedCaller` carries
`{ principal, session }` and `session` is null for bearer and dev-mode callers, which is why phase
1 made `authSession.session` nullable. `/ws` now also accepts the cookie, which is what finally
makes `?token=` unnecessary for a signed-in browser.

A cookie that no longer resolves is **cleared on the 401 it causes**, so a browser stops presenting
a dead secret forever.

Brute force: `LoginThrottle` on the `LatticeService` instance — 5 failures per handle, then a 60s
lockout, 15-minute window, pruned above 4096 entries. The comment states plainly that it is
**in-process, not distributed**, that two replicas each get their own budget, and that this object
is what to move behind a shared store if that changes. A disabled account's correct password is
*not* counted as a failure. Login also hashes a dummy credential for an unknown handle so timing
does not distinguish it.

OpenAPI now declares two alternative security schemes (`bearerAuth`, `sessionCookie`) on every
authenticated route, and three new tags.

---

## 5. `moveNode` repairs `path_grant.path`

`packages/core/src/nodes.ts`, immediately after the subtree `UPDATE`, inside the same transaction:

```sql
UPDATE path_grant g
   SET path = n.path
  FROM node n
 WHERE n.id = g.node_id
   AND n.path <@ :toPath
   AND g.path IS DISTINCT FROM n.path
```

Re-derived from `node_id` (identity) rather than by string substitution, so it is correct for the
moved node and every descendant at once, costs one statement proportional to the moved subtree, and
is idempotent. Revoked grants are repaired too — history with a wrong address is worse than none.
Renames go through `moveNode` and are covered; a pure reorder returns before the rewrite and
correctly does nothing. Three tests, including one that asserts `grant.path == node.path` for every
row afterwards and then has the contractor successfully write at the *new* address.

---

## 6. Tests — 753 total, up from 689 (+64)

| Suite | Before | After |
| --- | --- | --- |
| `packages/vcs` | 169 | 169 |
| `packages/search` | 156 | 156 |
| `packages/core` | 140 | **189** |
| `apps/server` | 99 | **114** |
| `apps/web` | 76 | 76 |
| `apps/mcp` | 49 | 49 |

**`packages/core/test/authorize.test.ts` (5 → 18).** The deny-all sweep kept and made genuinely
exhaustive: it went from 16 methods to **38**, adding every M1 method it had been missing
(`getNodeBrief`, `readNodeCorpus`, `patchNode`, `unarchiveNode`, `deleteEdge`, the whole registry,
`listPrincipals`, `maxEventSeq`, `getEventsBySeq`) and every new M2 auth method. `register` and
`login` are deliberately absent and the test says why — they *produce* a principal and cannot
consult a policy about one. Plus the full role × action × grant matrix against `rolePolicy`, which
needs no database.

**`packages/core/test/accounts.test.ts` (36).** Hashing round-trip/salt-uniqueness/unknown
algorithm; first-claim; **two concurrent first registrations produce exactly one admin and exactly
one surviving principal**; invite valid/expired/revoked/reused/unknown *and* an assertion that all
four produce one identical message; duplicate handle; admin-only invites; login correct/wrong/
unknown/disabled/throttled; session expiry, revocation, logout, logout-everywhere, cross-principal
revoke refused, no token field in a session shape; password change wrong-current and
revokes-others-keeps-current; last-admin guard on both role change and disable; grants
create/list/revoke/re-grant; the move repair.

**`apps/server/test/auth-routes.test.ts` (15).** Cookie attributes asserted from the real
`Set-Cookie` header (including that `Secure` is *absent* over plain http); 401 without a credential
on eleven routes; 403 vs 401 distinguished; contractor reads anywhere / writes only inside a grant,
over HTTP; bearer-token precedence; SDK end-to-end; dev mode.

### Where I fixed a test rather than the code

Nothing was weakened. Three test-side changes, all stated:

1. `nate` in all three DB harnesses is now `role: 'admin'`. Under the real policy the studio owner
   editing workflows and node kinds is an admin act; leaving `nate` a member would have meant
   loosening the policy to keep tests green.
2. The template applier principal is `role: 'admin'` for the same reason. `pnpm db:template
   game-studio` re-verified on a fresh and on the dev database.
3. `openapi.test.ts`'s security assertion now expects both schemes.

---

## 7. Verification — verbatim

```
$ pnpm test
packages/vcs test:  Test Files  5 passed (5)
packages/vcs test:       Tests  169 passed (169)
packages/search test:  Test Files  6 passed (6)
packages/search test:       Tests  156 passed (156)
packages/core test:  Test Files  12 passed (12)
packages/core test:       Tests  189 passed (189)
apps/mcp test:  Test Files  8 passed (8)
apps/mcp test:       Tests  49 passed (49)
apps/server test:  Test Files  10 passed (10)
apps/server test:       Tests  114 passed (114)
apps/web test:  Test Files  8 passed (8)
apps/web test:       Tests  76 passed (76)

$ pnpm typecheck
apps/server typecheck: Done
apps/web typecheck: Done          (all 12 projects Done, exit 0)

$ pnpm lint
> eslint .
                                   (no output, exit 0)
```

### Migrations

Fresh database (`lattice_fresh`, created from nothing):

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

Incrementally on the dev database (already at 0005 from phase 1):

```
$ pnpm db:migrate
up to date (5 migrations)
$ pnpm db:template game-studio
nodes created:       0
nodes already present: Game, Game.Inventory, ... Ops.Release.Steam     (idempotent)
```

No new migration was needed. `0006_*.sql` does not exist; phase 1's schema was sufficient.

### End to end, curl against a running server (port 4123, `lattice_e2e`)

```
### GET /auth/status  (no credential)
HTTP/1.1 200 OK
{"instanceClaimed":false,"devMode":false}

### GET /nodes  (no credential -> 401)
HTTP/1.1 401 Unauthorized
{"error":{"code":"unauthenticated","message":"no credential: sign in for a session cookie, or send `Authorization: Bearer <token>`","details":{}}}

### POST /auth/register  (first account, no invite -> admin)
HTTP/1.1 201 Created
set-cookie: lattice_session=lts_M7UHo7fBgtiU-l2griIrj4NAG60jT8gVPHRdKo-iu0U; Max-Age=2591999; Path=/; HttpOnly; SameSite=Lax
{"principal":{"id":"41e996a8-db13-4b9d-a276-185096d4b15f","kind":"human","handle":"nate","displayName":"Nate","role":"admin","createdAt":"2026-08-12T07:32:54.049Z","disabledAt":null},"claimedInstance":true,"eventSeq":"23"}

### POST /auth/login  (same account, fresh cookie jar)
HTTP/1.1 200 OK
set-cookie: lattice_session=lts_WPIizZdgmmX14Msr5-MbtUZKxA_SNfHtHT7FSKoZxXY; Max-Age=2591999; Path=/; HttpOnly; SameSite=Lax
{"principal":{...,"handle":"nate","role":"admin",...},"session":{"id":"3a2c2386-b9ed-41d9-a423-500258d265a7","principalId":"41e996a8-...","createdAt":"2026-08-12T07:32:54.279Z","lastSeenAt":"2026-08-12T07:32:54.279Z","expiresAt":"2026-09-11T07:32:54.278Z","revokedAt":null,"userAgent":"curl/8.5.0","ip":"127.0.0.1"}}

### GET /nodes  WITH the cookie -> 200
HTTP/1.1 200 OK
{"nodes":[{"id":"02d2acbd-fb77-448f-a0f1-fabb8aac376d","parentId":null,"path":"Game",...

### GET /nodes  WITHOUT the cookie -> 401
HTTP/1.1 401 Unauthorized
{"error":{"code":"unauthenticated","message":"no credential: sign in for a session cookie, or send `Authorization: Bearer <token>`","details":{}}}

### POST /auth/login  wrong password -> 401
HTTP/1.1 401 Unauthorized
{"error":{"code":"unauthenticated","message":"incorrect handle or password","details":{}}}

### POST /invites  (admin mints a contractor invite)
{"invite":{"id":"a908a405-6497-4822-9867-25c0b52b0308","role":"contractor","handleHint":"dana","emailHint":null,"note":"audio pass","createdBy":"41e996a8-...","createdAt":"2026-08-12T07:32:54.434Z","expiresAt":"2026-08-26T07:32:54.436Z","revokedAt":null,"acceptedAt":null,"acceptedPrincipalId":null},"token":"lti_nUsFaVRQnh3nMjRv-PIXge-SmhnFNWcmT89nN3xPD5g","eventSeq":"24"}

### POST /auth/register  (contractor, with the invite)
HTTP/1.1 201 Created
{"principal":{"id":"d6678cac-6b98-4ef0-bedf-2f0dd5b6eaf7","kind":"human","handle":"dana","displayName":"Dana","role":"contractor",...},"claimedInstance":false,"eventSeq":"25"}

### contractor READS a node -> 200
HTTP/1.1 200 OK
{"node":{"id":"c2d323db-...","parentId":"38cc59d7-...","path":"Game.Combat.HUD","slug":"HUD","title":"Combat HUD"...

### contractor WRITES outside any grant -> 403
HTTP/1.1 403 Forbidden
{"error":{"code":"forbidden","message":"write denied: dana is a contractor with no path grants, so write on 'Game.Combat.HUD' is not permitted","details":{"action":"write","principalId":"d6678cac-...","nodeId":"c2d323db-...","reason":"..."}}}

### admin grants dana write on Game.Combat
HTTP/1.1 201 Created
{"id":"6727e63b-7ee2-4d3c-bd96-81de0867ad60","principalId":"d6678cac-...","nodeId":"38cc59d7-...","path":"Game.Combat","actions":["write"],"note":"audio pass","grantedBy":"41e996a8-...","grantedAt":"2026-08-12T07:32:54.652Z","revokedAt":null}

### contractor WRITES inside the grant -> 200
HTTP/1.1 200 OK
{"node":{"id":"c2d323db-...","path":"Game.Combat.HUD","slug":"HUD","title":"HUD (audio pass)"...

### contractor WRITES outside the grant (Tech.Build) -> 403
HTTP/1.1 403 Forbidden
{"error":{"code":"forbidden","message":"write denied: dana is a contractor and none of their path grants covers write on 'Tech.Build'",...}}

### contractor tries to mint an invite -> 403
HTTP/1.1 403 Forbidden
{"error":{"code":"forbidden","message":"admin denied: dana is a contractor; administrative actions (the registry, invites, roles, grants) require the admin role",...}}

### bearer api_token still works, unchanged
minted: lat_dOKpuPHz...
HTTP/1.1 200 OK
{"principal":{"id":"2ece302f-...","kind":"agent","handle":"mcp-agent","displayName":"mcp-agent","role":"member",...},"session":null}

### moveNode repairs path_grant.path
{"grants":[{"id":"6727e63b-...","nodeId":"38cc59d7-...","path":"Game.Combat","actions":["write"],...}]}
POST /nodes/Game.Combat/move  {"newParent":{"path":"Tech"}}   -> HTTP/1.1 200 OK
grant path after move: Tech.Combat
PATCH /nodes/Tech.Combat.HUD  (as dana)                       -> HTTP/1.1 200 OK

### logout clears the cookie, and it stops working
HTTP/1.1 200 OK
set-cookie: lattice_session=; Max-Age=0; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT; HttpOnly; SameSite=Lax
{"revoked":1}
GET /nodes with the old cookie -> HTTP/1.1 401 Unauthorized
```

### MCP still works over stdio with `LATTICE_MCP_TOKEN`

```
$ LATTICE_MCP_TOKEN=lat_mwfSzLK3... pnpm --silent --filter @lattice/mcp start
[lattice-mcp] acting as agent 'mcp-agent' (mcp-agent)
[lattice-mcp] listening on stdio

-> {"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"tree","arguments":{"node":"Tech","depth":2}}}
<- {"result":{"content":[{"type":"text","text":"Game  area/idea  [3 open]\n  Inventory  feature/idea  [2 open]\n ...
     Tech  area/idea  [7 open]\n  Build  area/idea  [1 open]\n    CI  task/idea  - Continuous integration\n
     Combat  feature/idea  [2 open]\n    HUD  feature/idea  - HUD (still mine)\n ..."}]},"jsonrpc":"2.0","id":2}
```

Note the `mcp-agent` principal is a **member**, which under the new policy still reads and writes
everywhere and is denied `admin`. M1 MCP behaviour is preserved; `api_token.scope` remains unread.

---

## 8. Deviations from the brief, and things that surprised me

1. **`LatticeService.context()` became async.** Not named in the brief, but it is the mechanism
   that keeps `Authorizer` synchronous. Contained: it is only called from inside `service.ts`.

2. **`contractor` + `admin` grant is refused**, though `GRANTABLE_ACTIONS` admits `admin`. §1
   above.

3. **The CORS default had to change, and M1's own comment predicted it.** `app.ts` said "if this
   API ever grows cookie or session auth, that default has to flip". `credentials: true` is now
   sent **only** when `LATTICE_CORS_ORIGINS` is an explicit allowlist — reflecting an arbitrary
   origin while allowing credentials would let any page make authenticated requests as whoever is
   signed in. Consequence for phase 4: the local web client on `:5173` needs
   `LATTICE_CORS_ORIGINS=http://127.0.0.1:5173` to use the cookie. Without it, a cross-origin
   client still works on a bearer token exactly as in M1. Documented in `app.ts` and
   `.env.example`.

4. **`@fastify/cookie` was not present and was added** (`apps/server`, `^11.1.2`). Registered
   without a signing secret, on purpose: nothing trusts the cookie's *contents* — the value is an
   opaque secret looked up by hash — so a signature would add a key to manage without adding a
   check.

5. **The SDK grew a tiny cookie jar.** Inert in a browser (which has its own, forbids setting a
   `Cookie` header, and does not expose `set-cookie` to `fetch`), essential outside one, where
   `auth.login()` would otherwise discard the session it just obtained. Opt out with
   `cookies: false`, which is how a test gets a client that is guaranteed not to be signed in.
   `credentials: 'include'` was also added to every request.

6. **SDK argument types use `z.input`, not `z.infer`, for two shapes.** `CreateInviteInput` and
   `ChangePasswordInput` have Zod defaults, so `z.infer` requires the caller to pass the very
   fields the defaults exist to omit. Noting it because the same latent problem exists on some M1
   SDK methods and I did not go fix those.

7. **`changePassword`, `logout`, and the session-list operations authorize `read` against `null`.**
   They are self-service and no verb fits, but exempting them would have punched a hole in the
   deny-all sweep's exhaustiveness. `read`/`null` reads as "are you a principal in good standing",
   which is the disabled gate, and the comment says so rather than pretending a read is happening.

8. **Two guards that were not asked for**, both because the alternative recovery is a SQL prompt:
   an instance may not lose its last admin (by role change or by disabling), and you may not
   disable your own account.

9. **Disabling revokes sessions; it does not revoke grants or tokens.** Grants stay so that
   re-enabling restores the access somebody had rather than a blank slate; `verifyToken` already
   refuses a disabled principal, so bearer tokens need no side effect. Stated in `grants.ts` as a
   decision, not an omission.

10. **The surprise: `deleteEdge` loads its edge before authorizing.** Adding it to the deny-all
    sweep with a bogus id passed for the wrong reason (404 before the seam). The sweep now creates
    a real edge. There is nothing wrong with `deleteEdge` — it authorizes on the edge's `dst`, so
    it has to resolve it first — but a sweep that "passes" without reaching the seam is worse than
    no sweep, and I would not have noticed with a bogus id.

11. **`packages/schema` needed no changes at all.** Phase 1's contracts covered the entire auth
    backend, including the two response shapes I ended up declaring locally in the SDK
    (`{ revoked }`, `{ sessionsRevoked }`) precisely because nothing about them needs decoding.

## 9. For phase 3 and beyond

- `post` is allowed for every role everywhere, including contractors, and `#path` references ride
  on `post`. That is already the policy; chat needs to add nothing to `authorize.ts`.
- Message edit/delete/decide are `write` **on the message's channel node**, so a contractor may
  post in a subtree they cannot edit — which is the intended asymmetry.
- `RouteContext` now carries `session: Session | null`. A chat route that needs "who is asking, on
  what" has it without a lookup.
- `ctx` is built by `await this.context(principal, exec)`; a new service method must use
  `this.transaction()` or `await this.context()`, never construct an `OperationContext` by hand, or
  a contractor's grants will not be loaded.
