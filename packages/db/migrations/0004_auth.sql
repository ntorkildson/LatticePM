-- Lattice M2 — human authentication: passwords, sessions, invites, roles, and path grants.
--
-- M1 shipped one credential (`api_token`) and one policy ("not disabled"). That is enough for a
-- studio where every operator mints a bearer token from a shell, and it is not enough for a
-- person opening a browser. This migration adds the tables that make a human account real, and
-- the tables the authorization seam in packages/core/src/authorize.ts will read when it grows
-- teeth. Nothing here enforces anything on its own: a table is a place to put a fact, and the
-- decision still lives in exactly one function.
--
-- Five decisions are baked into the shapes below, and each of them was made deliberately:
--
--   A1  Registration is invite-only, and the FIRST account to be created claims the instance as
--       its admin. There is no bootstrap password in an environment variable and no seeded
--       superuser row, because both of those are credentials that exist before anyone has
--       decided who should hold them. `instance_claim` is the marker, and it is race-safe by
--       construction — see the comment on that table.
--
--   A2  Credentials are a password plus a server-side session, not a magic link. Magic links
--       were the design's preference (§7.5) and they are still the intended end state; they were
--       cut because they need mail delivery, and an auth system that cannot let you in when SMTP
--       is down is worse than one with a password field. The swap is deliberately cheap: a magic
--       link is a second row shape in `invite` (or a sibling table) that mints a `session`, and
--       `session` is the only thing the rest of the system reads. Nothing outside
--       `principal_credential` knows a password exists.
--
--   A3  Roles live in a NEW column, not in `principal.kind`. `kind` answers "what sort of thing
--       is this" (human, agent, service) and is load-bearing for attribution and for the §8.5
--       proposal gate; `role` answers "what may it do". Overloading one onto the other would
--       make `kind = 'contractor'` mean an agent could never be one, which is exactly backwards
--       for the milestone after this one.
--
--   A4  A contractor gets full read everywhere and `post` everywhere; `write` and `assign` are
--       granted per subtree through `path_grant`. This is the shape §7.5 describes for token
--       scopes — a path prefix plus a coarse capability set — applied to a person rather than to
--       a credential, because a contractor who is issued a second token should not thereby
--       acquire the whole tree.
--
--   A5  Only hashes are stored, for every secret in this file: the password (scrypt, salted, with
--       its parameters recorded per row), the session token, and the invite token. `api_token`
--       already established that rule in 0003 and there is no feature that needs any of these
--       back in plaintext.
--
-- Deliberately NOT here: agent/AI auth. Path-scoped tokens and agents as first-class scoped
-- principals are a later milestone. `api_token.scope` stays exactly as 0003 left it — present,
-- unread, and not removed — because the MCP server authenticates through `verifyToken` against
-- that table and nothing in this file may disturb it.

-- ---------------------------------------------------------------------------
-- Roles
-- ---------------------------------------------------------------------------
-- Three roles, and the list is fixed here rather than in a registry table because — unlike
-- workflow states, which are studio vocabulary (D2) — code branches on these. A role a studio
-- could invent would be a role `authorize()` could not have an opinion about.
--
--   admin       everything a member can do, plus `admin` actions: registry edits, invites,
--               principal management.
--   member      read/write/post/assign everywhere. The default, and what most people are.
--   contractor  read everywhere and post everywhere; write/assign only under a `path_grant`.
--
-- DEFAULT 'member' rather than the most restrictive value, because every principal that exists
-- when this migration runs was created under the M1 policy where everyone could do everything.
-- Silently demoting the studio's existing accounts to contractors on deploy would be a data
-- migration disguised as a default.

ALTER TABLE principal
  ADD COLUMN role text NOT NULL DEFAULT 'member'
    CHECK (role IN ('admin', 'member', 'contractor'));

CREATE INDEX principal_role ON principal (role);

-- ---------------------------------------------------------------------------
-- The instance claim (A1)
-- ---------------------------------------------------------------------------
-- One row, ever. Its existence is the answer to "has anybody claimed this instance yet", which
-- is the question registration asks: if no, the caller becomes the admin and needs no invite; if
-- yes, the caller needs a valid `invite` token and gets the role that invite names.
--
-- Race-safety is the whole point of this table, so it is worth being explicit about how it works.
-- The claim is NOT a read-then-write:
--
--     INSERT INTO instance_claim (claimed_by) VALUES ($1)
--     ON CONFLICT (id) DO NOTHING
--     RETURNING claimed_by;
--
-- `id` is a one-valued primary key, so two concurrent registrations contend on one unique index.
-- Exactly one gets a row back and is the admin; the other gets zero rows and must present an
-- invite like anybody else. No advisory lock, no SELECT ... FOR UPDATE, no serializable retry.
--
-- There is deliberately no seeded row: a table that must be pre-populated to work is a table that
-- breaks the first time somebody truncates it (which every test harness in this repo does between
-- tests). Absence means unclaimed, which is the correct reading of an empty table.
--
-- ON DELETE CASCADE rather than SET NULL: if the owning principal is gone, the instance genuinely
-- is unclaimed again. Disabling an admin — which is the supported operation — does not touch this.

CREATE TABLE instance_claim (
  -- The one-row constraint, spelled as a type rather than as a trigger.
  id         boolean PRIMARY KEY DEFAULT true CHECK (id),
  claimed_by uuid NOT NULL REFERENCES principal(id) ON DELETE CASCADE,
  claimed_at timestamptz NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------
-- Password credentials (A2, A5)
-- ---------------------------------------------------------------------------
-- One credential per principal, hence the primary key on `principal_id`: a change of password
-- replaces the row rather than accumulating history. There is no password-history requirement
-- here and storing old hashes would be storing old secrets.
--
-- scrypt, from Node's built-in `node:crypto`. Chosen over argon2id purely because argon2 in this
-- ecosystem means a native module, and a native module means a build step in an app that
-- currently runs straight from source through `tsx`. The CHECK below already admits 'argon2id',
-- so adopting it later is a dependency and a code path, not a migration.
--
-- `params` is per row, not per deployment. Cost parameters go up over time and a hash is only
-- verifiable with the parameters it was produced under; recording them alongside the digest is
-- what makes "raise N and re-hash on next successful login" a five-line change instead of a
-- flag day. `salt` and `hash` are base64 rather than bytea because every consumer is JavaScript
-- and `Buffer.from(x, 'base64')` is the same one line at both ends.

CREATE TABLE principal_credential (
  principal_id uuid PRIMARY KEY REFERENCES principal(id) ON DELETE CASCADE,
  algorithm    text NOT NULL CHECK (algorithm IN ('scrypt', 'argon2id')),
  -- e.g. {"N":16384,"r":8,"p":1,"keylen":64}. Read back before every verification.
  params       jsonb NOT NULL DEFAULT '{}'::jsonb,
  salt         text NOT NULL,          -- base64, per credential, never reused
  hash         text NOT NULL,          -- base64 derived key
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------
-- Sessions (A2, A5)
-- ---------------------------------------------------------------------------
-- A server-side session, not a JWT. The studio needs "sign this person out now" to actually mean
-- now — a contractor's laptop going missing is the scenario — and a stateless token cannot do
-- that without a revocation table, at which point it is a session with extra steps.
--
-- The token itself is a random secret held in an httpOnly cookie and never stored: `token_hash`
-- is the same sha256-hex convention `api_token` uses, so `hashToken` in packages/core/src/tokens.ts
-- is the one hash for both credentials.
--
-- `expires_at` is NOT NULL. An absolute expiry is the property that makes an abandoned session
-- self-limiting; `last_seen_at` exists so a client can be shown "active 3 minutes ago" and so a
-- future idle timeout has something to read, not as a substitute for it.
--
-- `user_agent` and `ip` are here because the session list is a security surface — "these are the
-- devices signed in as you" is only useful if the rows are distinguishable — and because both
-- arrive free with the request that creates the session. They are descriptive only: nothing may
-- bind a session to an address, because that logs people out when their phone changes cell.

CREATE TABLE session (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  principal_id uuid NOT NULL REFERENCES principal(id) ON DELETE CASCADE,
  token_hash   text NOT NULL UNIQUE,          -- sha256 hex of the cookie value
  created_at   timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  expires_at   timestamptz NOT NULL,
  revoked_at   timestamptz,
  user_agent   text,
  ip           inet
);

CREATE INDEX session_principal ON session (principal_id, created_at DESC);
CREATE INDEX session_live      ON session (token_hash) WHERE revoked_at IS NULL;
-- The sweep index. Expired rows are garbage, not history; a periodic delete drives off this.
CREATE INDEX session_expiry    ON session (expires_at);

-- ---------------------------------------------------------------------------
-- Invites (A1)
-- ---------------------------------------------------------------------------
-- An invite is a one-use bearer secret that carries the role its holder will get. It is handed
-- over out of band — Slack, a text message, spoken aloud — because there is no mail
-- infrastructure in this system and pretending otherwise is how you get an invite flow that only
-- works on the developer's machine.
--
-- `email_hint` and `handle_hint` are hints, not identity. Nothing verifies either one; they exist
-- so the admin who minted twelve invites can tell them apart in a list, and so the registration
-- form can pre-fill a handle. An invite is authenticated by its token and by nothing else. When
-- magic links arrive, `email_hint` is the column that stops being a hint.
--
-- `role` is on the invite rather than chosen at registration, so the person accepting cannot
-- promote themselves. This is the only place a non-admin's role is decided.

CREATE TABLE invite (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  token_hash            text NOT NULL UNIQUE,   -- sha256 hex; the plaintext is shown once
  role                  text NOT NULL CHECK (role IN ('admin', 'member', 'contractor')),
  handle_hint           text,
  email_hint            text,
  note                  text,
  created_by            uuid REFERENCES principal(id) ON DELETE SET NULL,
  created_at            timestamptz NOT NULL DEFAULT now(),
  expires_at            timestamptz NOT NULL,
  revoked_at            timestamptz,
  accepted_at           timestamptz,
  accepted_principal_id uuid REFERENCES principal(id) ON DELETE SET NULL,
  -- Accepted means accepted BY somebody. Half an acceptance is not a state this system has.
  CONSTRAINT invite_acceptance_is_whole
    CHECK ((accepted_at IS NULL) = (accepted_principal_id IS NULL))
);

-- The list an admin actually looks at: outstanding invites, newest first.
CREATE INDEX invite_open ON invite (created_at DESC)
  WHERE accepted_at IS NULL AND revoked_at IS NULL;
-- One account per invite. The service checks this too, for a readable error; this is the
-- guarantee, and it is what makes a leaked-then-shared invite link fail closed on the second use.
CREATE UNIQUE INDEX invite_accepted_principal ON invite (accepted_principal_id)
  WHERE accepted_principal_id IS NOT NULL;

-- ---------------------------------------------------------------------------
-- Path grants (A4)
-- ---------------------------------------------------------------------------
-- "This contractor may write under Game.Audio." A grant is a principal, a subtree, and a set of
-- action verbs — the same coarse capability vocabulary `Action` uses in
-- packages/core/src/authorize.ts, so a grant is checked by set membership rather than translated.
--
-- Why BOTH `node_id` and `path`, when either alone would identify the subtree:
--
--   * `path` is what the check reads. The authorizer already holds the target node's path and the
--     question is `grant.path @> node.path`, which is one GiST probe and no join. Storing the
--     node id alone would mean a join to `node` on every authorization call — i.e. on every
--     service method — which is the one place in this system that must stay cheap.
--   * `node_id` is what the grant MEANS. A grant follows the work, not the address: if the
--     granted subtree is moved, the contractor should still be able to write in it. `moveNode`
--     already rewrites the path of every descendant in one statement; repairing grants is the
--     same statement against this table, keyed on `node_id`. Without it, a move would silently
--     strand the grant on an address nothing lives at any more.
--
-- Read is deliberately NOT expressible here, because read is not restricted: contractors get full
-- read everywhere (§7.5, and the standing comment at the top of authorize.ts). A grant only ever
-- ADDS capability; there is no deny row and no precedence puzzle to get wrong.

CREATE TABLE path_grant (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  principal_id uuid NOT NULL REFERENCES principal(id) ON DELETE CASCADE,
  -- Identity. The grant survives a move because this does.
  node_id      uuid NOT NULL REFERENCES node(id) ON DELETE CASCADE,
  -- The same subtree as an address, denormalised so the check is an index probe.
  path         ltree NOT NULL,
  -- A subset of the Action vocabulary. `read` is not grantable — see above.
  actions      text[] NOT NULL CHECK (
                 array_length(actions, 1) >= 1
                 AND actions <@ ARRAY['write', 'post', 'assign', 'admin']::text[]
               ),
  note         text,
  granted_by   uuid REFERENCES principal(id) ON DELETE SET NULL,
  granted_at   timestamptz NOT NULL DEFAULT now(),
  revoked_at   timestamptz,
  -- One live grant per (principal, subtree). Widening a grant edits `actions`; it does not
  -- stack a second row whose union somebody has to compute.
  UNIQUE (principal_id, node_id)
);

-- The containment probe: `WHERE g.path @> $node_path`.
CREATE INDEX path_grant_path_gist ON path_grant USING gist (path);
-- The usual access order: everything live for one principal, which is a handful of rows.
CREATE INDEX path_grant_principal ON path_grant (principal_id) WHERE revoked_at IS NULL;
-- Driven by the move repair described above, and by "who can write here".
CREATE INDEX path_grant_node      ON path_grant (node_id);
