# M2 phase 1 — the shared foundation

Migrations, the Drizzle mirror, and the Zod contracts for the whole milestone-2 API surface.
Written so phases 2–5 build against a fixed contract instead of re-deriving one. Branch
`m2-chat-auth`.

**Read this instead of the migrations if you are in a hurry; read the migrations if you are about
to disagree with something.** Every shape below has a long *why* comment at its definition site.

---

## 1. What was added to the database

Two new migrations. Both apply cleanly on a fresh database and on the already-migrated dev
database (verified both ways, including with pre-existing `message` rows).

### `0004_auth.sql`

| Table / change | Columns |
| --- | --- |
| `principal.role` (new column) | `text NOT NULL DEFAULT 'member' CHECK (role IN ('admin','member','contractor'))`, plus `CREATE INDEX principal_role ON principal (role)` |
| `instance_claim` | `id boolean PK DEFAULT true CHECK (id)`, `claimed_by uuid NOT NULL → principal ON DELETE CASCADE`, `claimed_at timestamptz NOT NULL DEFAULT now()` |
| `principal_credential` | `principal_id uuid PK → principal CASCADE`, `algorithm text CHECK IN ('scrypt','argon2id')`, `params jsonb DEFAULT '{}'`, `salt text` (base64), `hash text` (base64), `created_at`, `updated_at` |
| `session` | `id uuid PK`, `principal_id uuid NOT NULL → principal CASCADE`, `token_hash text NOT NULL UNIQUE` (sha256 hex), `created_at`, `last_seen_at NOT NULL DEFAULT now()`, `expires_at timestamptz NOT NULL`, `revoked_at`, `user_agent text`, `ip inet` |
| `invite` | `id uuid PK`, `token_hash text NOT NULL UNIQUE`, `role text CHECK IN (admin,member,contractor)`, `handle_hint text`, `email_hint text`, `note text`, `created_by uuid → principal SET NULL`, `created_at`, `expires_at NOT NULL`, `revoked_at`, `accepted_at`, `accepted_principal_id uuid → principal SET NULL`, `CHECK ((accepted_at IS NULL) = (accepted_principal_id IS NULL))` |
| `path_grant` | `id uuid PK`, `principal_id uuid NOT NULL → principal CASCADE`, `node_id uuid NOT NULL → node CASCADE`, `path ltree NOT NULL`, `actions text[] NOT NULL CHECK (len ≥ 1 AND actions <@ ARRAY['write','post','assign','admin'])`, `note`, `granted_by uuid → principal SET NULL`, `granted_at`, `revoked_at`, `UNIQUE (principal_id, node_id)` |

Indexes: `session_principal (principal_id, created_at DESC)`, `session_live (token_hash) WHERE
revoked_at IS NULL`, `session_expiry (expires_at)`, `invite_open (created_at DESC) WHERE accepted_at
IS NULL AND revoked_at IS NULL`, `invite_accepted_principal` (partial UNIQUE — one account per
invite), `path_grant_path_gist USING gist (path)`, `path_grant_principal (principal_id) WHERE
revoked_at IS NULL`, `path_grant_node (node_id)`.

### `0005_chat.sql`

| Table / change | Columns |
| --- | --- |
| `message_reference` | `id uuid PK`, `message_id uuid NOT NULL → message CASCADE`, `source_channel_id uuid NOT NULL → node CASCADE`, `target_node_id uuid NOT NULL → node CASCADE`, `ref_text text NOT NULL`, `created_at`, `UNIQUE (message_id, target_node_id)` |
| `channel.digest_descendants` (new column) | `boolean NOT NULL DEFAULT false` |
| `channel_read` | `channel_id uuid → node CASCADE`, `principal_id uuid → principal CASCADE`, `last_read_at timestamptz NOT NULL`, `last_read_message_id uuid → message SET NULL`, `updated_at`, PK `(channel_id, principal_id)` |

Indexes: `message_reference_target (target_node_id, created_at DESC)`,
`message_reference_source (source_channel_id, created_at DESC)`,
`channel_digest (id) WHERE digest_descendants`, `channel_read_principal (principal_id)`,
`message_recent_idx (created_at DESC) WHERE deleted_at IS NULL` (the digest index — see §5).

`jsonb_block_text()` was narrowed; `search_tsv` and both dependent indexes were rebuilt. See §5.

**`message` itself was not touched** beyond the generated-column rebuild. `is_decision`,
`decided_by`, `decided_at`, `decision_note`, `superseded_by`, and
`message_decision_idx (channel_id, decided_at DESC) WHERE is_decision AND deleted_at IS NULL`
already are what promote/demote and `brief.ts` need. Do not add a decision table.

---

## 2. The Drizzle mirror

`packages/db/src/schema.ts` — new exports, all named to match the SQL:

`instanceClaim`, `principalCredential` (+ `ScryptParams`), `session`, `invite`, `pathGrant`,
`messageReference`, `channelRead`. `principal` gained `role`; `channel` gained
`digestDescendants`.

New row types: `InstanceClaimRow`, `PrincipalCredentialRow`, `SessionRow`, `InviteRow`,
`PathGrantRow`, `MessageRow`, `MessageReferenceRow`, `ChannelReadRow`.

---

## 3. The Zod contracts

### `packages/schema/src/page.ts` (new) — the pagination convention

The cursor convention, defined once and reusable. **Read this before adding any paginated
endpoint.**

- `PAGE_LIMIT_DEFAULT = 50`, `PAGE_LIMIT_MAX = 200`
- `pageCursorSchema` — opaque base64url, `^[A-Za-z0-9_-]+$`, max 512
- `pageOrderSchema` — `'newest' | 'oldest'`
- `pageQueryFields` — `{ limit, cursor }`, **spread** into a query schema (keeps the generated
  OpenAPI parameter list flat, which is what `queryParameters()` needs)
- `cursorPageFields` — `{ nextCursor: cursor|null, hasMore: boolean }`, spread into a response
- `PagePosition = { at: Date; id: string }`
- `encodePageCursor(position)` / `decodePageCursor(cursor)` — `decodePageCursor` **throws**

**The convention, in one paragraph.** A cursor is a *keyset*, never an offset: it encodes
`(at, id)` and the next page is everything strictly past that pair, compared lexicographically.
Offsets are wrong for chat in a specific way — someone posts while you scroll, every row shifts,
page two repeats a message from page one. The id is in the cursor because two messages can share
a `created_at` to the microsecond and a timestamp-only cursor would skip one or loop on it. The
wire form is base64url of `<ISO timestamp>|<uuid>` and **clients must treat it as opaque** — that
opacity is what lets a future endpoint page by something other than a timestamp.

`order: 'newest'` returns newest-first and the cursor means "older than this" (a chat pane
scrolling back). `order: 'oldest'` returns oldest-first and it means "newer than this" (filling a
gap after a dropped socket).

Existing unpaginated lists stay unpaginated. Their length is bounded by how many things a human
made on purpose; a channel's is not.

### `packages/schema/src/primitives.ts` — roles

- `PRINCIPAL_ROLES = ['admin','member','contractor']`, `principalRoleSchema`, `PrincipalRole`
- **`principalSchema` gained a required `role` field.** This is the one change with blast radius
  outside phase 1 — see §6.

### `packages/schema/src/auth.ts` (new)

| Export | Shape |
| --- | --- |
| `handleSchema` | lowercase, 2–39, `^[a-z0-9][a-z0-9_-]*$` |
| `PASSWORD_MIN_LENGTH` 12, `PASSWORD_MAX_LENGTH` 256 | |
| `newPasswordSchema` / `presentedPasswordSchema` | length only; no composition rules |
| `bearerSecretSchema` | opaque 1–512 |
| `sessionSchema` / `Session` | `{ id, principalId, createdAt, lastSeenAt, expiresAt, revokedAt, userAgent, ip }` — **no token, no hash** |
| `registerInputSchema` | `{ handle, displayName, password, inviteToken? }` |
| `loginInputSchema` | `{ handle, password }` |
| `logoutInputSchema` | `{ everywhere: boolean = false }` |
| `changePasswordInputSchema` | `{ currentPassword, newPassword, revokeOtherSessions = true }` |
| `revokeSessionInputSchema` | `{ id }` |
| `authSessionSchema` / `AuthSession` | `{ principal, session: Session \| null }` — session is null for `api_token` and dev-mode callers |
| `authStatusSchema` | `{ instanceClaimed, devMode }` — the **public** pre-sign-in probe |
| `inviteSchema` / `Invite` | `{ id, role, handleHint, emailHint, note, createdBy, createdAt, expiresAt, revokedAt, acceptedAt, acceptedPrincipalId }` — no token |
| `createInviteInputSchema` | `{ role, handleHint?, emailHint?, note?, expiresInDays = 14, max 90 }` |
| `createdInviteSchema` | `{ invite, token, eventSeq }` — the **only** shape carrying an invite secret |
| `inviteStatusSchema` | `open \| accepted \| revoked \| expired \| all` |
| `listInvitesQuerySchema` | `{ status = 'open' }` |
| `revokeInviteInputSchema` | `{ id }` |
| `listPrincipalsQuerySchema` | `{ includeDisabled = true, role? }` |
| `setPrincipalRoleInputSchema` | `{ principalId, role }` |
| `setPrincipalDisabledInputSchema` | `{ principalId, disabled }` |
| `GRANTABLE_ACTIONS` / `grantableActionSchema` | `write \| post \| assign \| admin` (no `read`) |
| `pathGrantSchema` / `PathGrant` | `{ id, principalId, nodeId, path, actions, note, grantedBy, grantedAt, revokedAt }` |
| `createPathGrantInputSchema` | `{ principalId, node: NodeRef, actions, note? }` |
| `revokePathGrantInputSchema` | `{ id }` |
| `listPathGrantsQuerySchema` | `{ principalId?, includeRevoked = false }` |

### `packages/schema/src/message.ts` (new)

| Export | Shape |
| --- | --- |
| `MESSAGE_TEXT_FIELDS` | `['text','code','src','alt','caption','title','label']` — mirrors the SQL registry in 0005 |
| `messageBlockSchema` | `{ type: string }` + catchall unknown |
| `messageBodySchema` | array of blocks, 1..200 (`MESSAGE_MAX_BLOCKS`) |
| `messageClassSchema` | `user \| system` |
| `messageSchema` / `Message` | mirrors the table: `{ id, channelId, authorId, class, body, threadTs, revision, isDecision, decidedBy, decidedAt, decisionNote, supersededBy, createdAt, editedAt, deletedAt }` |
| `postMessageInputSchema` | `{ channel: NodeRef, body, threadTs? }` — **no `class`**, **no references** |
| `editMessageInputSchema` | `{ id, body }` — whole-body replacement |
| `deleteMessageInputSchema` | `{ id }` |
| `decideMessageInputSchema` | `{ id, note?, supersedes? }` |
| `undecideMessageInputSchema` | `{ id }` |
| `listChannelMessagesQuerySchema` | `{ ...pageQueryFields, order = 'newest', threadTs?, includeDeleted = false }` |
| `listDecisionsQuerySchema` | `{ ...pageQueryFields, includeDescendants = false, includeSuperseded = false }` |
| `messageReferenceSchema` | `{ id, messageId, sourceChannelId, targetNodeId, refText, createdAt }` |
| `referencedNodeSchema` | `{ id, path, title }` |
| `inboundReferenceSchema` | `{ reference, message, source: ReferencedNode }` |
| `outboundReferenceSchema` | `{ reference, target: ReferencedNode }` |
| `listInboundReferencesQuerySchema` | `{ ...pageQueryFields, includeDescendants = false }` |
| `channelSettingsSchema` | `{ channelId, digestDescendants, createdAt }` |
| `setChannelDigestInputSchema` | `{ node: NodeRef, digestDescendants }` |
| `digestEntrySchema` | `{ message, channel: ReferencedNode }` |
| `channelDigestQuerySchema` | `{ ...pageQueryFields, descendantsOnly = false, includeDeleted = false }` |
| `markChannelReadInputSchema` | `{ channel: NodeRef, messageId? }` (omit = everything now in the channel) |
| `channelUnreadSchema` | `{ channelId, path, title, lastReadAt, lastReadMessageId, unread, lastMessageAt }` |
| `listUnreadQuerySchema` | `{ under?: path, limit = 200, max 500 }` — unpaginated by design |
| domain page envelopes | `messagePageSchema`, `decisionPageSchema`, `inboundReferencePageSchema`, `digestPageSchema` |

Design rules stated at the top of the file, so nobody undoes them by accident: a body is blocks
never markdown; a thread is one level deep; a decision is a message promoted, never a second
table; a reference is bidirectional.

### `packages/schema/src/event.ts` — new kinds and payloads

New `EVENT_KINDS` entries (`message.posted` already existed):

```
message.edited  message.deleted  message.decided  message.undecided
reference.created  reference.removed  channel.digest.changed
principal.registered  principal.role.changed  principal.disabled  principal.enabled
invite.created  invite.accepted  invite.revoked
grant.created  grant.revoked
```

Payload schemas (all keys **snake_case**, matching M1's `from_path` / `descendants_rewritten`
convention; no `Date`, no `bigint` — payloads are JSON):

`messagePostedPayloadSchema`, `messageEditedPayloadSchema`, `messageDeletedPayloadSchema`,
`messageDecidedPayloadSchema` (shared by `message.decided` / `message.undecided`),
`referenceCreatedPayloadSchema`, `referenceRemovedPayloadSchema`,
`channelDigestChangedPayloadSchema`, `principalRegisteredPayloadSchema`,
`principalRoleChangedPayloadSchema`, `principalAvailabilityPayloadSchema` (disabled/enabled),
`inviteCreatedPayloadSchema`, `inviteAcceptedPayloadSchema`, `inviteRevokedPayloadSchema`,
`pathGrantChangedPayloadSchema` (created/revoked). Lookup table:
`M2_EVENT_PAYLOAD_SCHEMAS` (partial — M1's kinds are still undescribed).

Three things phases 2–4 must honour:

1. **`event.node_id` for `reference.created` is the TARGET node, not the source channel.** That
   is the entire mechanism by which a referenced node's channel surfaces the mention — no new
   fanout rule, no change to `/ws`.
2. **Every message event carries a short plain-text `excerpt`** (`EVENT_EXCERPT_MAX_LENGTH = 280`),
   never the body. The NOTIFY envelope is capped at 8000 bytes and carries only a `seq`; the
   hydrated payload has no cap, and the excerpt is what lets a toast render without a second
   fetch. `message.deleted` deliberately has **no** excerpt.
3. Auth events carry `node_id: null` (except `grant.created` / `grant.revoked`, which name the
   granted subtree's root). No payload contains a secret or a hash.

### `packages/schema/src/wire.ts` — codecs and envelopes

New wire schemas + `encodeX`/`decodeX` pairs, built with `.extend()` from the domain schemas as
the house pattern requires: `sessionWireSchema`, `authSessionWireSchema`, `inviteWireSchema`,
`pathGrantWireSchema`, `messageWireSchema`, `messageReferenceWireSchema`,
`inboundReferenceWireSchema`, `outboundReferenceWireSchema`, `digestEntryWireSchema`,
`channelSettingsWireSchema`, `channelUnreadWireSchema`.

Write results: `registeredPrincipalWireSchema` (`{ principal, claimedInstance, eventSeq }`),
`createdInviteWireSchema` (`{ invite, token, eventSeq }`), `postedMessageWireSchema`
(`{ message, references, unresolvedReferences, eventSeq }`), `editedMessageWireSchema`
(`{ message, references, unresolvedReferences, eventSeqs }`), `decidedMessageWireSchema`
(`{ message, superseded, eventSeq }`), `readReceiptWireSchema`.

Envelopes: `sessionListWireSchema` (`{ sessions, currentSessionId }`), `inviteListWireSchema`,
`pathGrantListWireSchema`, `messagePageWireSchema`, `decisionPageWireSchema`,
`inboundReferencePageWireSchema`, `outboundReferenceListWireSchema`, `digestPageWireSchema`,
`unreadListWireSchema`.

`principalWireSchema` picks up `role` automatically, because it extends `principalSchema`.

Note `postedMessageWireSchema.unresolvedReferences`: `#path` tokens that parsed but matched no
node come back so the composer can say so in place. A mention typo is the single most likely
thing to go wrong with chat, and finding out on the next page load is finding out too late.

---

## 4. `authorize.ts`

**No behaviour changed.** `allowAllAuthenticated` is untouched and is still phase 2's to replace.

The `Action` union is unchanged at `read | write | post | assign | admin` — checked against the
whole M2 surface and it still covers it — and now carries a comment mapping every M2 operation
onto a verb, so phase 2 does not have to re-derive the mapping:

- `read` — every list and get, chat included. There is deliberately no `read_messages`.
- `write` — mutating the work, **and** a message's own record: edit, delete, promote to a
  Decision, demote.
- `post` — saying something in a channel. `#path` references ride on `post`, not on `write` of the
  mentioned node; otherwise a contractor could not type `#Game.Audio`.
- `assign` — unchanged from M1.
- `admin` — registry, invites, roles, disabling people, issuing grants. All of 0004's
  administrative half is this one verb.

---

## 5. Things that will surprise you

**`grant` is a reserved word in SQL.** The table is `path_grant`. The brief said "`grant` table";
`CREATE TABLE grant` does not parse.

**`path_grant` stores both `node_id` and `path`, not just the path the brief asked for.** `path`
is what the check reads (`grant.path @> node.path`, one GiST probe, no join — and the authorizer
runs on every service method, so it must stay cheap). `node_id` is what the grant *means*: a
grant follows the work, and without it a `moveNode` would silently strand the grant on an address
nothing lives at. **Phase 2 must extend `moveNode` to repair `path_grant.path` the way it already
rewrites descendant paths** — that is a real outstanding task, not a nicety.

**The instance claim is an `INSERT ... ON CONFLICT DO NOTHING`, not a read-then-write, and the
table is deliberately empty until someone claims it.** The registration path is:

```sql
INSERT INTO instance_claim (claimed_by) VALUES ($1)
ON CONFLICT (id) DO NOTHING
RETURNING claimed_by;
```

Rows back ⇒ you are the admin and need no invite. Zero rows ⇒ somebody else got there and you
need an invite like everyone else. Two concurrent registrations contend on one unique index; no
advisory lock, no `SELECT ... FOR UPDATE`, no serializable retry. Verified empirically.

There is no seeded row **on purpose**: a table that must be pre-populated breaks the first time
somebody truncates it, and every DB test harness in this repo truncates `principal ... CASCADE`
between tests, which cascades into `instance_claim`. Absence means unclaimed, which is the
correct reading of an empty table — and it means **no test harness needed editing**. All seven
new tables are reached by `TRUNCATE ... CASCADE` from `principal`, `node`, or `message`, so
`ALL_TABLES` in the three harnesses is still correct as written.

**`jsonb_block_text()` narrowing required a rebuild, not just a replace.** Replacing the body of a
function that an IMMUTABLE generated column was computed with does **not** recompute the stored
values — Postgres took the old function at its word, which is what IMMUTABLE means. So 0005 drops
both dependent indexes, drops `search_tsv`, replaces the function, re-adds the column, and
recreates the indexes. Verified against a database that already had message rows:

```
BEFORE 0005: 'buffer':3 'overflow':4 'ring':2 'text':1
AFTER  0005: 'buffer':2 'overflow':3 'ring':1
match "ring buffer": 1     match "text": 0     match "spans": 0
```

`'text':1` was the block *type name*. Under the old function, searching `text` matched every
message in the studio.

**`src` is on the registered-field list, and that is not a mistake.** `packages/core/test/schema.test.ts`
pins `{"type":"code","src":"x=1"}` → contains `x=1`, i.e. a code block carries its source under
`src`. Registering it means an image's URL lands in the index too. That is acceptable noise —
people search for a filename they pasted — and I chose it over editing an existing test's fixture
to flatter my own function. If phase 3's block vocabulary names the code field something else,
narrow the list then.

**`message_recent_idx` is not redundant with `message_channel_time_idx`.** A leading equality
column cannot be skipped, so `(channel_id, created_at DESC)` cannot answer a global
`ORDER BY created_at DESC` — which is exactly the plan a root-level digest wants when the subtree
is most of the tree.

**M1's `postMessage` fixture shape is `[{type:'text', spans:[{text:'…'}]}]`** —
`packages/search/test/helpers/pg-fixtures.ts:132`. That is the de facto block format `PgMessageProvider`
has been tested against, and `messageBlockSchema` accommodates it without prescribing it.

---

## 6. Deviations from the brief, and their justifications

1. **`principalSchema` gained a required `role` field**, which is slightly beyond "contracts
   only": it forced four one-line edits at the sites that build a `Principal` by hand
   (`packages/core/src/principals.ts:22`, `packages/core/src/brief.ts:219`,
   `apps/server/src/auth.ts:74`, `apps/server/src/http/route.ts:247`). Done because every service
   call already carries a `Principal`, and an authorizer that had to query for the role would add
   a round trip to every method in `packages/core`. `route.ts`'s `ANONYMOUS` gets
   `role: 'contractor'` — the least capable role, so that if something ever starts asking it gets
   the answer that grants nothing.

2. **`packages/core/test/schema.test.ts:160` was edited.** `channel` gained
   `digest_descendants`, and that test pins `channel`'s full column list. The invariant it
   names — "no identifier of its own; its primary key is the node id" — is unchanged and is why
   the list stays pinned rather than sampled: `channel` may grow settings and may never grow a
   `channel_id`. This is the only test that changed, and the total is still 689.

3. **Path-grant contracts were added** (`pathGrantSchema`, `createPathGrantInputSchema`,
   `revokePathGrantInputSchema`, `listPathGrantsQuerySchema`) although the brief's endpoint list
   did not name them. The table is mine and phase 2 needs a way to administer it.

4. **`message.decided` and `message.undecided` are two kinds sharing one payload schema**, rather
   than one kind with a `decided: boolean`. Matches the house pattern —
   `node.archived`/`node.unarchived`, `facet.set`/`facet.removed`, `edge.created`/`edge.deleted`.

5. **scrypt, not argon2** — no native module, and this repo's apps run straight from source
   through `tsx` with no build step. The CHECK constraint already admits `'argon2id'`, so the swap
   is a code path, not a migration. Node's built-in `node:crypto.scrypt`; zero new dependencies.

6. **No `channel.read` event.** A read cursor is per-principal noise on a broadcast log. If
   multi-tab unread sync turns out to matter, that is the event to add — noting it here so the
   omission is a decision rather than an oversight.

---

## 7. Verification

Verbatim, from a clean run at the end of this phase (`typecheck exit=0`, `lint exit=0`,
`test exit=0`):

```
packages/vcs test:  Test Files  5 passed (5)
packages/vcs test:       Tests  169 passed (169)
packages/search test:  Test Files  6 passed (6)
packages/search test:       Tests  156 passed (156)
packages/core test:  Test Files  11 passed (11)
packages/core test:       Tests  140 passed (140)
apps/mcp test:  Test Files  8 passed (8)
apps/mcp test:       Tests  49 passed (49)
apps/server test:  Test Files  9 passed (9)
apps/server test:       Tests  99 passed (99)
apps/web test:  Test Files  8 passed (8)
apps/web test:       Tests  76 passed (76)
```

169 + 156 + 140 + 49 + 99 + 76 = **689**, unchanged.

Migrations, on a database created from nothing:

```
applied 0001_init.sql
applied 0002_core_registry.sql
applied 0003_api_realtime.sql
applied 0004_auth.sql
applied 0005_chat.sql
applied 5 migration(s)
```

`pnpm db:template game-studio` on that same fresh database: 1 workflow, 3 node kinds, 5 facet
keys, 24 facet values, 15 nodes. On the already-migrated dev database, `pnpm db:migrate` applied
`0004` and `0005` only and the template re-ran idempotently.

`pnpm format:check` reports only the four files that were already unformatted before this phase
(`.claude-scratch/*.md`, `docs/design-v1.md`, `docs/local-setup.md`).

---

## 8. For the phase that comes next

- **Phase 2 (auth backend):** the authorizer is still `allowAllAuthenticated`. Read
  `principal.role`; for a contractor, check `path_grant` where `revoked_at IS NULL AND
  path @> node.path` and the verb is in `actions`. `node === null` means "the whole tree" — the
  standing comment in `authorize.ts` is explicit that it does not mean "no restriction".
  Extend `packages/core/test/authorize.test.ts`'s deny-all sweep with every new method.
  **And fix `moveNode` to rewrite `path_grant.path`** (§5).
- **Phase 3 (chat backend):** `parseReferences()` (`packages/vcs/src/references.ts`, pure) →
  `resolveNodeRef(exec, {path})` (`packages/core/src/nodes.ts:119`) → a `message_reference` row →
  a `reference.created` event whose `node_id` is the **target**. An edit recomputes the whole
  reference set and emits `reference.removed` for what dropped.
- **Phase 4/5 (web):** `pageQueryFields` / `cursorPageFields` are spread, not merged, so a query
  schema stays flat for OpenAPI. Teach `apps/web/src/lib/live-plan.ts` which query keys each new
  event kind invalidates.
