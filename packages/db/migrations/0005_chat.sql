-- Lattice M2 — chat: what `message` was missing, and nothing it already had.
--
-- 0001 reserved the `message` table under D3 with the shape the design asked for: a block-array
-- body, a thread pointer, the decision fields, a soft delete, a generated `search_tsv`, and five
-- indexes that `PgMessageProvider` has been reading against for a whole milestone. None of that
-- is re-litigated here. This migration adds the four things chat needs that the reserved shape
-- did not anticipate, and repairs the one thing 0001's own comment asked the chat workstream to
-- repair.
--
--   C1  `message_reference` — a `#path` mention is a row, not a regex run at read time. §2 says a
--       reference is bidirectional: the message is visible from the node it names, and the node's
--       mentions are visible from the message. A table indexed in both directions is the only
--       shape where both of those are one index scan, and it is what lets `reference.created`
--       be a real event so a referenced node's channel surfaces the mention live.
--
--   C2  `channel.digest_descendants` — parent channels do NOT roll up their subtree's chatter by
--       default. That was decided in the v1 design and it is the correct default: a root channel
--       that mirrors everything said anywhere is a channel nobody reads, and once nobody reads it
--       the mention that mattered is lost with it. Opting in is per node, per the person who
--       actually wants the firehose for that branch.
--
--   C3  `channel_read` — a per-principal read cursor. Unread state is the difference between a
--       chat that people check and a chat that people forget, and it cannot be derived: "have I
--       seen this" is a fact about a reader, and there is nowhere else to put it.
--
--   C4  A narrowed `jsonb_block_text()`. 0001 shipped it taking every string scalar in the
--       document and its own comment named that as a defect for this workstream to fix. It is
--       fixed below, along with the two indexes and the generated column that depend on it.
--
-- Deliberately NOT here: anything about pinned Decisions. `is_decision`, `decided_by`,
-- `decided_at`, `decision_note`, `superseded_by`, and the partial index
-- `message_decision_idx (channel_id, decided_at DESC) WHERE is_decision AND deleted_at IS NULL`
-- are already exactly what promote/demote and "the decisions on this node, newest first" need,
-- which is also what packages/core/src/brief.ts needs to surface them. Adding a second
-- representation of the same fact would be the bug, not the feature.

-- ---------------------------------------------------------------------------
-- C1 — message references
-- ---------------------------------------------------------------------------
-- One row per (message, referenced node). Parsing is already built and already pure:
-- `parseReferences()` in packages/vcs/src/references.ts extracts the `#Game.Inventory.UI` tokens
-- (masking code fences first, so a `#` in a snippet is never a mention), and `resolveNodeRef()`
-- in packages/core/src/nodes.ts turns each one into a node, following `path_alias` when the path
-- is stale. This table is where that resolution is durable.
--
-- `target_node_id` is a node id, not a path, for the reason §2 gives for every durable reference
-- in this system: id is identity, path is an address, and an address moves. `ref_text` keeps the
-- token exactly as it was typed, because when the target has since been renamed the honest thing
-- to render is what the author actually wrote, with today's title beside it.
--
-- `source_channel_id` is denormalised from `message.channel_id`. The inbound query — "what has
-- been said about this node, from anywhere" — wants to group and filter by the channel the
-- mention came from, and duplicating one immutable uuid is cheaper than joining `message` on
-- every render of a node page. A message never changes channel, so there is nothing to keep in
-- sync.
--
-- UNIQUE (message_id, target_node_id): mentioning the same node three times in one message is one
-- reference, and `ref_text` holds the first spelling. An edit deletes this message's rows and
-- re-inserts them, so the set always describes the current body.

CREATE TABLE message_reference (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  message_id        uuid NOT NULL REFERENCES message(id) ON DELETE CASCADE,
  -- == message.channel_id, which is == the source node's id.
  source_channel_id uuid NOT NULL REFERENCES node(id) ON DELETE CASCADE,
  target_node_id    uuid NOT NULL REFERENCES node(id) ON DELETE CASCADE,
  -- The token as typed, `#` and all: `#Game.Inventory.UI`.
  ref_text          text NOT NULL,
  created_at        timestamptz NOT NULL DEFAULT now(),
  UNIQUE (message_id, target_node_id)
);

-- Inbound: the mentions ON a node, newest first. This is the one a node page renders.
CREATE INDEX message_reference_target ON message_reference (target_node_id, created_at DESC);
-- Outbound by channel: everything this channel has pointed at.
CREATE INDEX message_reference_source ON message_reference (source_channel_id, created_at DESC);
-- Outbound by message needs no index of its own: the UNIQUE above leads with `message_id`.

-- ---------------------------------------------------------------------------
-- C2 — opt-in descendant digest
-- ---------------------------------------------------------------------------
-- A flag on `channel` rather than on `node` because it is a property of the conversation, not of
-- the work: archiving a node does not change whether its channel wants the rollup, and a future
-- channel setting (mute, retention, who may post) belongs beside this one rather than widening
-- `node` a column at a time.

ALTER TABLE channel
  ADD COLUMN digest_descendants boolean NOT NULL DEFAULT false;

-- Small and highly selective by construction: a handful of branches opt in out of a whole tree.
CREATE INDEX channel_digest ON channel (id) WHERE digest_descendants;

-- ---------------------------------------------------------------------------
-- C3 — read cursors
-- ---------------------------------------------------------------------------
-- Keyed (channel, principal) rather than the other way round because both reads go that way:
-- rendering one channel needs one row, and the sidebar's unread badges need one principal's rows.
-- The primary key serves the first and `channel_read_principal` serves the second.
--
-- Both a timestamp and a message id, and the timestamp is the authority. The unread count is
-- `count(*) WHERE created_at > last_read_at AND deleted_at IS NULL`, which needs no join and
-- stays correct when the message that was last read is later deleted. `last_read_message_id` is
-- for "jump to the first thing you have not seen", is nullable, and is ON DELETE SET NULL
-- precisely because losing it must degrade the affordance and not the count.

CREATE TABLE channel_read (
  channel_id           uuid NOT NULL REFERENCES node(id) ON DELETE CASCADE,
  principal_id         uuid NOT NULL REFERENCES principal(id) ON DELETE CASCADE,
  -- The cursor. Everything created at or before this is read.
  last_read_at         timestamptz NOT NULL,
  last_read_message_id uuid REFERENCES message(id) ON DELETE SET NULL,
  updated_at           timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (channel_id, principal_id)
);

CREATE INDEX channel_read_principal ON channel_read (principal_id);

-- ---------------------------------------------------------------------------
-- The descendant-activity digest index
-- ---------------------------------------------------------------------------
-- The digest query is "messages in any channel under this ltree path, newest first":
--
--     SELECT m.* FROM message m JOIN node n ON n.id = m.channel_id
--      WHERE n.path <@ $1 AND m.deleted_at IS NULL
--      ORDER BY m.created_at DESC LIMIT $2;
--
-- Two plans exist and the planner should be free to pick either. Driving from the node side is
-- already served: `node_path_gist` finds the descendants and `message_channel_time_idx` reads
-- each channel newest-first. Driving from the message side — which wins when the subtree is most
-- of the tree, i.e. exactly the case a root-level digest is — had nothing to read, because every
-- existing message index is prefixed by `channel_id`. This is that index.
--
-- It is not redundant with `message_channel_time_idx`: a leading equality column cannot be
-- skipped, so an index on (channel_id, created_at DESC) cannot answer a global ORDER BY
-- created_at DESC.

CREATE INDEX message_recent_idx ON message (created_at DESC) WHERE deleted_at IS NULL;

-- ---------------------------------------------------------------------------
-- C4 — narrowing jsonb_block_text()
-- ---------------------------------------------------------------------------
-- What was wrong: 0001 took every string scalar anywhere in the document —
-- `jsonb_path_query(body, 'lax $.**')` filtered to strings — which means the word "text" was
-- indexed once per text block, "code" once per code block, and every enum-ish structural value
-- ("left", "bullet", "en") landed in the tsvector and in the trigram index. Searching for
-- `text` matched every message in the studio. Its own comment said so and asked this workstream
-- to narrow it to the registered text-bearing fields.
--
-- What it does now: walk every object at any depth, and take the value of a key from a fixed
-- list. The list is the registry, and it is short on purpose —
--
--     text      the span/leaf text of every block; the overwhelming majority of all content
--     code      a code block's source
--     src       also a code block's source (the shape 0001's own test fixture uses), and
--               therefore also an image's address. A URL in the index is acceptable noise: people
--               do search for the filename they pasted. A block TYPE NAME is not, and that is
--               the distinction this change is actually about.
--     alt       image alternative text, which is the only text an image contributes
--     caption   likewise, and the part a human wrote
--     title     a link's or an attachment's human-facing name
--     label     button/attachment labels
--
-- Adding a block type that carries text under a new key means adding the key here, in one place,
-- and rebuilding — which is exactly the property 0001 wanted from making this a function rather
-- than a materialised column each writer maintains.
--
-- Two implementation notes that are load-bearing:
--
--   * `jsonb_each` raises on a non-object, and a WHERE clause does not order evaluation against a
--     LATERAL, so the guard is a CASE inside the call rather than a predicate outside it.
--   * `string_agg` has an explicit ORDER BY. The function is declared IMMUTABLE and feeds a
--     STORED generated column; an aggregate whose output order depends on the plan is not
--     immutable, and the positions in the resulting tsvector would differ between two rows with
--     identical bodies.

DROP INDEX message_trgm_idx;
DROP INDEX message_tsv_idx;

-- The generated column is dropped and re-added rather than left alone. Replacing the body of a
-- function an IMMUTABLE generated column was computed with does NOT recompute the stored values —
-- Postgres took the old function at its word, which is what IMMUTABLE means. Every row would keep
-- an index entry describing text this function no longer produces, and nothing would ever notice.
ALTER TABLE message DROP COLUMN search_tsv;

CREATE OR REPLACE FUNCTION jsonb_block_text(body jsonb) RETURNS text
LANGUAGE sql IMMUTABLE PARALLEL SAFE STRICT AS $$
  SELECT coalesce(string_agg(field.value #>> '{}', ' ' ORDER BY block.ord, field.ord), '')
    FROM jsonb_path_query(body, 'lax $.**') WITH ORDINALITY AS block(value, ord),
         LATERAL jsonb_each(
           CASE WHEN jsonb_typeof(block.value) = 'object' THEN block.value ELSE '{}'::jsonb END
         ) WITH ORDINALITY AS field(key, value, ord)
   WHERE field.key IN ('text', 'code', 'src', 'alt', 'caption', 'title', 'label')
     AND jsonb_typeof(field.value) = 'string';
$$;

ALTER TABLE message
  ADD COLUMN search_tsv tsvector GENERATED ALWAYS AS (
    to_tsvector('english', jsonb_block_text(body))
  ) STORED;

CREATE INDEX message_tsv_idx  ON message USING gin (search_tsv);
CREATE INDEX message_trgm_idx ON message USING gin (jsonb_block_text(body) gin_trgm_ops);
