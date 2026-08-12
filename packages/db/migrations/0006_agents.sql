-- Lattice M3 — agents: scoped tokens, a second assignment field, and the human-confirmation gate.
--
-- 0004 said, in as many words, that agent auth was a later milestone and that `api_token.scope`
-- would stay "present, unread, and not removed" until it arrived. It has arrived. This migration
-- is the schema half of it, and it is deliberately small: two of the three asks need no new
-- authority system at all, only a place to put a fact that the existing machinery already knows
-- how to read.
--
-- Four decisions, in the order they matter:
--
--   G1  A TOKEN'S SCOPE ATTENUATES ITS PRINCIPAL; IT NEVER WIDENS IT. Authority still comes from
--       `principal.role` plus the `path_grant` rows 0004 introduced — an agent is an ordinary
--       principal with `kind = 'agent'`, and giving it `role = 'contractor'` plus a grant over a
--       subtree is *already* how you scope one. `kind` and `role` stay orthogonal exactly as
--       0004 A3 promised. What `api_token.scope` adds is a second, narrower filter applied to
--       one credential: the final decision is the principal's policy AND the token's scope. It
--       can only ever subtract. That is what makes it safe to hand a scoped token to something
--       and what makes an admin's scoped token still restricted — the property the tests in
--       packages/core/test/token-scope.test.ts exist to pin down.
--
--       The column keeps its shape (jsonb, `{}` by default) because a scope is a small nested
--       document — a list of subtrees and an optional verb set — and normalising it into a table
--       would buy a join on a value that is read exactly once, at the door, by `verifyToken`.
--       See the CHECK and the comment below for the shape and for what happens on a move.
--
--   G2  A NODE GETS A SECOND ASSIGNMENT COLUMN, NOT AN ASSIGNMENT TABLE. `node.assignee_id` is
--       the owner. `node.pm_id` is the person (or agent) shepherding it. Both are plain nullable
--       references to `principal`, both accept any `kind`, and there is no join table, no role
--       vocabulary, and no per-node membership list. A generalised assignment table is the first
--       step towards a board, and the studio this is built for rejected boards on purpose; two
--       columns answer the two questions anybody actually asks of a node ("whose is it" and
--       "who is driving it") for the cost of two columns.
--
--       The partial index mirrors `node_assignee` from 0001 for the same reason it does: the
--       query is "what is on my plate", the column is null on most rows, and a partial index is
--       the whole of it.
--
--   G3  A DESTRUCTIVE OPERATION BY AN AGENT BECOMES A ROW, NOT A WRITE. `proposal` is that row.
--       The gate lives in `packages/core` — in the operation functions themselves, so that every
--       adapter and every composite call path inherits it — and this table is where a gated
--       operation is parked while it waits for a human. §8.5 and the standing instruction at the
--       top of apps/mcp/src/server.ts both say the gate belongs in the service layer keyed on the
--       principal's kind; this schema is what lets it be durable rather than a prompt.
--
--       WHICH OPERATIONS ARE GATED is a code decision (there is a registry in
--       packages/core/src/proposals.ts) and deliberately not a CHECK constraint here, for the
--       same reason `event.kind` is text: a plugin will add one, and an enum means a migration.
--       The principle the registry applies, stated once so the next person can extend it
--       correctly: **an operation is gated when a human cannot cheaply tell, by looking, that it
--       happened — or cannot cheaply undo it.** Archiving a subtree hides work from every view.
--       A move rewrites the address of every descendant and every link anybody has ever pasted.
--       Deleting an edge silently unblocks work that was blocked for a reason. Moving a node into
--       `done` or `dropped` takes it off the board. Deleting somebody else's message removes a
--       sentence from the record. Everything else — editing a body, posting a message, setting a
--       facet, creating a node, moving work *into* an active state — stays direct, because an
--       agent that has to ask permission to do ordinary work is an agent nobody switches on.
--
--   G4  THE ANNOUNCEMENT IS A `system` MESSAGE, NOT A NEW `message_class`. A proposal is posted
--       into the target node's channel so humans meet it where they already are, and
--       `message_class` already has the value for "the service narrating itself into a channel".
--       A third value would have to be threaded through `@lattice/schema`'s `MESSAGE_CLASSES`,
--       the `is:system` / `is:user` filter, `MessageDoc.messageClass`, and every renderer — a
--       wide change to express something `system` already means. What a client needs in order to
--       draw an approve/reject affordance is not a class, it is the proposal itself, and
--       `proposal.message_id` is the link in the direction that answers it.

-- ---------------------------------------------------------------------------
-- G1 — token scope
-- ---------------------------------------------------------------------------
-- The column has existed since 0003 and nothing has read it. This does not change its type,
-- its default, or any stored row; it documents the shape that `packages/core/src/tokens.ts`
-- now parses and adds the one constraint worth having.
--
-- THE SHAPE, which `tokenScopeSchema` in @lattice/schema is the authority for:
--
--     {}                                     -- no attenuation. The default, and every existing row.
--     { "paths": [ { "nodeId": "…", "path": "Game.Audio" } ],
--       "actions": ["write", "post"] }       -- optional; omitted means "every verb the principal has"
--
-- TWO FIELDS FOR ONE SUBTREE, mirroring `path_grant` (0004) and for the same stated reason:
-- `nodeId` is what the scope MEANS and `path` is what a containment check reads. The difference
-- from `path_grant` is what happens when that subtree moves, and it is worth being explicit
-- because the answer is "nothing, deliberately":
--
--   `path_grant.path` has to be repaired inside `moveNode`'s transaction (`repairGrantPaths`)
--   because the authorizer is synchronous and is consulted 35 times per operation — it cannot
--   afford to resolve a node id. A token's scope is resolved ONCE, at the door, by `verifyToken`,
--   which is already async and already querying. So `verifyToken` re-derives each path from its
--   node id on every use, and the stored `path` is a legible record of what the token was scoped
--   to at mint time rather than a value anything decides on. A subtree that moves takes its
--   scoped tokens with it, with no repair pass and no window in which a token points at an
--   address nothing lives at.
--
--   The failure mode this also fixes: a scope entry whose node no longer exists resolves to
--   nothing and is DROPPED from the effective scope, which narrows it. Failing closed is the
--   only acceptable direction for a filter whose entire job is to subtract.
--
-- The CHECK rejects a scalar or an array in a column that must be an object. Every existing row
-- is `{}`, so it is satisfied on arrival; the point is that a hand-written UPDATE cannot leave a
-- token in a shape the parser will refuse at authentication time.

ALTER TABLE api_token
  ADD CONSTRAINT api_token_scope_is_object CHECK (jsonb_typeof(scope) = 'object');

COMMENT ON COLUMN api_token.scope IS
  'Attenuation, not authority. {} means none. See migration 0006 G1 and tokenScopeSchema.';

-- ---------------------------------------------------------------------------
-- G2 — the PM
-- ---------------------------------------------------------------------------
-- No ON DELETE clause, matching `assignee_id`: a principal is disabled, never deleted (0004 A5's
-- neighbours say why), and the absence of a rule here means an attempted delete is refused rather
-- than silently unassigning half the tree.
--
-- Both columns accept `kind = 'agent'`. That is the whole of ask #2 for this milestone: an agent
-- can be an owner or a PM because nothing in the schema ever asked what kind of principal an
-- assignment points at, and nothing should start.

ALTER TABLE node
  ADD COLUMN pm_id uuid REFERENCES principal(id);

CREATE INDEX node_pm ON node (pm_id) WHERE pm_id IS NOT NULL;

-- ---------------------------------------------------------------------------
-- G3 — proposals
-- ---------------------------------------------------------------------------
-- One row per operation an agent asked for and a human has not yet answered.
--
-- `node_id` is the node the operation TARGETS, and it is what scopes every read: "what is waiting
-- on me under Game.Audio" is a subtree query joined through this column, and the announcement
-- message goes to this node's channel. For an operation whose subject is not a node — deleting an
-- edge, deleting a message — the target is the node the change is *about* (the edge's
-- destination, the message's channel), which is the node whose watchers care.
--
-- `operation` and `params` are the proposal. `params` is the exact input the service would have
-- been called with, stored verbatim, so approval re-runs the same call rather than a
-- reconstruction of it; `packages/core/src/proposals.ts` re-parses it through the operation's own
-- Zod schema before applying, so a hand-edited row cannot smuggle a different operation past the
-- checks. `describe` is not stored: it is derived in code, so improving the wording of a
-- proposal's description does not require a data migration.
--
-- `target_path` and `target_archived` are a SNAPSHOT OF WHAT THE HUMAN READ, and they are the
-- reason approval can fail loudly. A proposal says "move Game.Audio.Mixer under Game.Tech"; if
-- the node has itself moved since, approving would apply an operation the approver never saw.
-- Comparing these two columns against the node's current row at approval time turns that from a
-- silent surprise into a `conflict`. They are not a general optimistic-concurrency token —
-- `updated_at` would be one, and it would invalidate a proposal because somebody fixed a typo in
-- the title — they are exactly the two facts that change what the operation MEANS.
--
-- STATUS is a small closed set and it is a CHECK rather than an enum, matching `idempotency_key`
-- and `principal.role`: adding a value to a Postgres enum is a migration with a transaction
-- caveat, and this list is code-branched anyway.
--
--   pending     awaiting a human
--   approved    a human said yes; a transient state, because `apply` runs in the same transaction
--   rejected    a human said no
--   withdrawn   the proposer took it back. Only the proposer may, and only while pending
--   applied     approved AND executed. `applied_at` and `result` are set
--   failed      approved but the execution raised. `error` is set, and the proposal is a record
--               of an attempt rather than a lost exception
--
-- `decided_by` is ON DELETE SET NULL and `proposed_by` is not: a proposal with no proposer is a
-- row with no meaning, whereas a decision whose decider's account was removed is still a decision
-- that happened. In practice neither fires — principals are disabled, not deleted — and the
-- asymmetry is a statement about which field is load-bearing.

CREATE TABLE proposal (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),

  -- The node the operation targets. Every read scopes by this, through the tree.
  node_id         uuid NOT NULL REFERENCES node(id) ON DELETE CASCADE,
  -- A registry key in packages/core/src/proposals.ts. Text, not an enum: plugins will add.
  operation       text NOT NULL,
  -- The verbatim service input. Re-parsed through the operation's Zod schema before it is applied.
  params          jsonb NOT NULL DEFAULT '{}'::jsonb,

  status          text NOT NULL DEFAULT 'pending'
                    CHECK (status IN ('pending','approved','rejected','withdrawn','applied','failed')),

  proposed_by     uuid NOT NULL REFERENCES principal(id),
  created_at      timestamptz NOT NULL DEFAULT now(),

  -- What the human read. See the note above on why these two columns and not `updated_at`.
  target_path     ltree NOT NULL,
  target_archived boolean NOT NULL DEFAULT false,

  decided_by      uuid REFERENCES principal(id) ON DELETE SET NULL,
  decided_at      timestamptz,
  decision_note   text,

  applied_at      timestamptz,
  -- Whatever the underlying call returned, JSON-shaped. How many nodes an archive touched, the
  -- paths a move rewrote: the answer to "what did approving this actually do".
  result          jsonb,
  -- Set only on `failed`. An execution that raised must leave a record, not a stack trace in a log.
  error           text,

  -- The announcement in the target node's channel (G4). Nullable because the proposal is the
  -- authority and the message is how it is surfaced: a proposal whose message was deleted is
  -- still pending.
  message_id      uuid REFERENCES message(id) ON DELETE SET NULL,

  -- A decided proposal has a decider and a moment; an undecided one has neither. Spelling it as a
  -- constraint means no code path can half-decide one.
  CONSTRAINT proposal_decision_complete CHECK (
    (status = 'pending' AND decided_by IS NULL AND decided_at IS NULL)
    OR (status <> 'pending' AND decided_at IS NOT NULL)
  )
);

-- The two reads that happen constantly. Both partial, because a decided proposal is history and
-- history is answered by the third index.
CREATE INDEX proposal_pending_node     ON proposal (node_id, created_at DESC) WHERE status = 'pending';
CREATE INDEX proposal_pending_proposer ON proposal (proposed_by, created_at DESC) WHERE status = 'pending';
-- "Everything that has been proposed lately", the instance-wide and per-subtree listing.
CREATE INDEX proposal_created          ON proposal (created_at DESC);
