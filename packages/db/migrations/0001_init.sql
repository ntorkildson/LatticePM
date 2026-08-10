-- Lattice M1 — initial schema.
--
-- Reconciled against the design doc's DDL sketch (§2, §5.7) with three user deltas applied:
--
--   D1  The taxonomy is user-defined. There are no built-in roots and no seeded tree. A node
--       with parent_id IS NULL is a root and there may be any number of them. Nothing in this
--       file names `Game`, `Tech`, `Ops`, or `Meta`, or assumes a minimum or maximum depth.
--
--   D2  Node states are per-discipline. The doc's flat five-value CHECK constraint on
--       node.state is replaced by user-editable `workflow` state machines. The fixed part is
--       `state_category`, the five-value rollup every bespoke state maps to.
--
--   D3  Chat is not in M1. The `message` table is created because the shape should be reserved
--       now (§12, "message table growth"), and `channel` is still created in the same
--       transaction as its node so the channel.id = node.id invariant holds from the first row.
--       No chat behaviour is built on top of it in this milestone.

CREATE EXTENSION IF NOT EXISTS ltree;
CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- ---------------------------------------------------------------------------
-- Principals
-- ---------------------------------------------------------------------------
-- Agents are principals, not integrations, so authorship, assignment, and audit are uniform
-- (§1). Contractors are humans with narrower token scopes, not a separate kind.

CREATE TABLE principal (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind         text NOT NULL CHECK (kind IN ('human','agent','service')),
  handle       text NOT NULL UNIQUE,
  display_name text NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  disabled_at  timestamptz
);

-- ---------------------------------------------------------------------------
-- Workflows (D2)
-- ---------------------------------------------------------------------------
-- A workflow is a named, ordered list of states. The state keys are data — `blockout`,
-- `in_review`, `awaiting_vo` — and no code in this system may branch on one. What code branches
-- on is `category`, and that vocabulary is fixed here and nowhere else.

CREATE TABLE workflow (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  key                 text NOT NULL UNIQUE,
  label               text NOT NULL,
  -- Recorded in M1, enforced only when a workflow opts in. A studio discovers its real
  -- transition graph by using the tool; a workflow that rejects moves on day one gets
  -- worked around rather than fixed.
  enforce_transitions boolean NOT NULL DEFAULT false,
  plugin              text,                      -- NULL = core
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE workflow_state (
  workflow_id uuid NOT NULL REFERENCES workflow(id) ON DELETE CASCADE,
  key         text NOT NULL,
  label       text NOT NULL,
  -- THE fixed vocabulary. Every bespoke state in every workflow rolls up to exactly one of
  -- these, which is what makes `is:open` and subtree progress meaningful across disciplines.
  category    text NOT NULL CHECK (category IN ('open','active','blocked','done','dropped')),
  color       text CHECK (color IS NULL OR color ~ '^#[0-9a-fA-F]{6}$'),
  position    integer NOT NULL,
  is_initial  boolean NOT NULL DEFAULT false,
  PRIMARY KEY (workflow_id, key),
  -- Redundant on its own — (workflow_id, key) is already unique — but it is the target the
  -- node table's three-column foreign key needs in order to make state_category unfalsifiable.
  UNIQUE (workflow_id, key, category),
  UNIQUE (workflow_id, position)
);

-- Exactly one initial state per workflow.
CREATE UNIQUE INDEX workflow_state_initial ON workflow_state (workflow_id) WHERE is_initial;

CREATE TABLE workflow_transition (
  workflow_id uuid NOT NULL REFERENCES workflow(id) ON DELETE CASCADE,
  from_state  text NOT NULL,
  to_state    text NOT NULL,
  PRIMARY KEY (workflow_id, from_state, to_state),
  FOREIGN KEY (workflow_id, from_state) REFERENCES workflow_state (workflow_id, key)
    ON UPDATE CASCADE ON DELETE CASCADE,
  FOREIGN KEY (workflow_id, to_state) REFERENCES workflow_state (workflow_id, key)
    ON UPDATE CASCADE ON DELETE CASCADE
);

-- ---------------------------------------------------------------------------
-- Node kinds
-- ---------------------------------------------------------------------------
-- A registry row, not a Postgres enum: enums need a migration and cannot be extended by a
-- plugin (§2). `workflow_id` is what makes a node's states discipline-appropriate by default —
-- an `art-asset` kind points at the art workflow, a `bug` kind at the engineering one.

CREATE TABLE node_kind (
  key         text PRIMARY KEY,
  label       text NOT NULL,
  plugin      text,                                          -- NULL = core
  ext_schema  jsonb NOT NULL DEFAULT '{}'::jsonb,            -- JSON Schema for node.ext (M2)
  workflow_id uuid NOT NULL REFERENCES workflow(id) ON DELETE RESTRICT
);

-- ---------------------------------------------------------------------------
-- Node
-- ---------------------------------------------------------------------------

CREATE TABLE node (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  -- NULL means this node is a root. D1: any number of roots, named by the studio.
  parent_id       uuid REFERENCES node(id) ON DELETE RESTRICT,
  path            ltree NOT NULL UNIQUE,
  slug            text NOT NULL,
  title           text NOT NULL,
  kind            text NOT NULL REFERENCES node_kind(key) ON UPDATE CASCADE,

  -- Resolved from node_kind at creation time, or overridden explicitly, then held fixed.
  -- Storing the resolution rather than re-deriving it means re-pointing a kind at a different
  -- workflow later cannot strand existing nodes on states their workflow no longer contains.
  workflow_id     uuid NOT NULL REFERENCES workflow(id) ON DELETE RESTRICT,
  state           text NOT NULL,
  state_category  text NOT NULL CHECK (state_category IN ('open','active','blocked','done','dropped')),

  progress        smallint CHECK (progress BETWEEN 0 AND 100),
  objective       text,
  body            text,
  ext             jsonb NOT NULL DEFAULT '{}'::jsonb,
  assignee_id     uuid REFERENCES principal(id),
  sort_key        text NOT NULL,
  facets_resolved jsonb NOT NULL DEFAULT '{}'::jsonb,        -- resolution is M2 (§12)
  created_by      uuid REFERENCES principal(id),
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  archived_at     timestamptz,

  UNIQUE (parent_id, slug),

  -- The invariant that makes D2 safe. Three columns, one referenced unique key: the state must
  -- exist in this node's workflow AND the denormalised category must be the one that workflow
  -- assigns it. There is no write path — service layer, psql, a future migration, a plugin —
  -- that can leave state and state_category disagreeing. ON UPDATE CASCADE means recategorising
  -- or renaming a state in `workflow_state` rewrites every node that holds it.
  CONSTRAINT node_state_matches_workflow
    FOREIGN KEY (workflow_id, state, state_category)
    REFERENCES workflow_state (workflow_id, key, category)
    ON UPDATE CASCADE ON DELETE RESTRICT
);

-- Sibling slugs are unique case-insensitively (§3). The plain UNIQUE above does not cover
-- roots, because parent_id IS NULL never collides with itself — and under D1 roots are ordinary
-- nodes that people will create by the handful, so this is not an edge case.
CREATE UNIQUE INDEX node_sibling_slug_ci ON node (parent_id, lower(slug)) WHERE parent_id IS NOT NULL;
CREATE UNIQUE INDEX node_root_slug_ci    ON node (lower(slug))            WHERE parent_id IS NULL;

CREATE INDEX node_path_gist   ON node USING gist (path);
CREATE INDEX node_facets_gin  ON node USING gin  (facets_resolved);       -- jsonb_ops, for @>
CREATE INDEX node_title_trgm  ON node USING gin  (title gin_trgm_ops);
CREATE INDEX node_sibling_ord ON node (parent_id, sort_key);
CREATE INDEX node_parent      ON node (parent_id);
-- The doc's `node_open`. Kept on the literal state for `state:approved`-style filters...
CREATE INDEX node_open        ON node (state) WHERE archived_at IS NULL;
-- ...and its category twin, which is what `is:open` and every rollup actually reads.
CREATE INDEX node_category    ON node (state_category) WHERE archived_at IS NULL;
CREATE INDEX node_workflow    ON node (workflow_id);
CREATE INDEX node_assignee    ON node (assignee_id) WHERE assignee_id IS NOT NULL;

-- Derive state_category from the workflow so no caller has to, and no caller can get it wrong.
-- The composite FK above is the guarantee; this trigger is the convenience that means the
-- service layer writes one column instead of two.
--
-- Deliberately scoped to `UPDATE OF state, workflow_id`. A move rewrites the path of every
-- descendant in one statement, and making that statement perform a workflow_state lookup per
-- row would turn the cheapest operation in the system into the most expensive one.
CREATE OR REPLACE FUNCTION lattice_sync_state_category() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  resolved text;
BEGIN
  SELECT ws.category INTO resolved
    FROM workflow_state ws
   WHERE ws.workflow_id = NEW.workflow_id AND ws.key = NEW.state;

  IF resolved IS NULL THEN
    RAISE EXCEPTION 'state ''%'' does not belong to workflow %', NEW.state, NEW.workflow_id
      USING ERRCODE = 'LT002';
  END IF;

  NEW.state_category := resolved;
  RETURN NEW;
END;
$$;

CREATE TRIGGER node_sync_state_category
  BEFORE INSERT OR UPDATE OF state, workflow_id ON node
  FOR EACH ROW EXECUTE FUNCTION lattice_sync_state_category();

-- ---------------------------------------------------------------------------
-- Channel
-- ---------------------------------------------------------------------------
-- channel.id IS node.id (§1). There is nothing to keep in sync, no nullable node_id, and no
-- orphan channels. A move relabels a channel; it never migrates one.

CREATE TABLE channel (
  id         uuid PRIMARY KEY REFERENCES node(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------
-- Facets
-- ---------------------------------------------------------------------------
-- Registry-controlled so values are enumerable (§8.3). No vocabulary is seeded by migration:
-- under D1 the studio's own keys and values are applied from a template or created by hand.

CREATE TABLE facet_key (
  key         text PRIMARY KEY,
  value_type  text NOT NULL DEFAULT 'enum',
  multi       boolean NOT NULL DEFAULT true,
  inheritable boolean NOT NULL DEFAULT true,
  description text
);

CREATE TABLE facet_value (
  key   text NOT NULL REFERENCES facet_key(key) ON DELETE CASCADE ON UPDATE CASCADE,
  value text NOT NULL,
  label text,
  PRIMARY KEY (key, value)
);

CREATE TABLE node_facet (
  node_id uuid NOT NULL REFERENCES node(id) ON DELETE CASCADE,
  key     text NOT NULL,
  value   text NOT NULL,
  negated boolean NOT NULL DEFAULT false,
  set_by  uuid REFERENCES principal(id),
  set_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (node_id, key, value),
  FOREIGN KEY (key, value) REFERENCES facet_value(key, value) ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX node_facet_kv ON node_facet (key, value);

-- ---------------------------------------------------------------------------
-- Edges
-- ---------------------------------------------------------------------------

CREATE TABLE edge (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind       text NOT NULL CHECK (kind IN
               ('blocks','relates-to','duplicates','implements','derived-from','references')),
  src_id     uuid NOT NULL REFERENCES node(id) ON DELETE CASCADE,
  dst_id     uuid NOT NULL REFERENCES node(id) ON DELETE CASCADE,
  note       text,
  created_by uuid REFERENCES principal(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (src_id <> dst_id),
  UNIQUE (kind, src_id, dst_id)
);

CREATE INDEX edge_src ON edge (src_id, kind);
CREATE INDEX edge_dst ON edge (dst_id, kind);

-- `blocks` must stay acyclic; a cycle there is always a data-entry error and always produces an
-- unschedulable set (§2). Every other edge kind may cycle freely — `relates-to` and `references`
-- are genuinely symmetric in practice and forbidding cycles there only produces worse links.
--
-- The service layer checks this too, so callers get a readable error naming the offending path.
-- The trigger exists because the invariant must not depend on which write path was used.
CREATE OR REPLACE FUNCTION lattice_reject_blocks_cycle() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  closes_cycle boolean;
BEGIN
  IF NEW.kind <> 'blocks' THEN
    RETURN NEW;
  END IF;

  -- Walk the existing blocks graph forward from dst. If it reaches src, then src -> dst closes
  -- a loop. NEW is not in the table yet (BEFORE trigger), so it cannot pollute the walk.
  WITH RECURSIVE reachable(id) AS (
    SELECT NEW.dst_id
    UNION
    SELECT e.dst_id
      FROM edge e
      JOIN reachable r ON e.src_id = r.id
     WHERE e.kind = 'blocks'
  )
  SELECT EXISTS (SELECT 1 FROM reachable WHERE id = NEW.src_id) INTO closes_cycle;

  IF closes_cycle THEN
    RAISE EXCEPTION 'blocks edge %s -> %s would create a cycle', NEW.src_id, NEW.dst_id
      USING ERRCODE = 'LT001';
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER edge_reject_blocks_cycle
  BEFORE INSERT OR UPDATE ON edge
  FOR EACH ROW EXECUTE FUNCTION lattice_reject_blocks_cycle();

-- ---------------------------------------------------------------------------
-- Path aliases
-- ---------------------------------------------------------------------------
-- Only the moved node gets an alias row. Descendant old paths resolve by prefix substitution
-- using `<@`, so a deep move writes one row rather than thousands (§2). Aliases never expire:
-- an agent holding a six-month-old path in a standing instruction should land on the right
-- node, not fail (§7.3).

CREATE TABLE path_alias (
  old_path   ltree PRIMARY KEY,
  node_id    uuid NOT NULL REFERENCES node(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX path_alias_gist ON path_alias USING gist (old_path);
CREATE INDEX path_alias_node ON path_alias (node_id);

-- ---------------------------------------------------------------------------
-- Events
-- ---------------------------------------------------------------------------
-- Append-only. The spine for realtime, integrations, and agent legibility (§2). It is an audit
-- and delivery log, not the system of record: current state lives in the tables above.

CREATE TABLE event (
  seq      bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  at       timestamptz NOT NULL DEFAULT now(),
  actor_id uuid REFERENCES principal(id),
  node_id  uuid REFERENCES node(id) ON DELETE SET NULL,
  kind     text NOT NULL,   -- node.created | node.moved | state.changed | facet.set | edge.created | message.posted
  payload  jsonb NOT NULL DEFAULT '{}'::jsonb
);

CREATE INDEX event_node ON event (node_id, seq DESC);
CREATE INDEX event_kind ON event (kind, seq DESC);

-- ---------------------------------------------------------------------------
-- Messages (D3 — table only)
-- ---------------------------------------------------------------------------
-- Reserved now so the shape does not have to be retrofitted, and so `channel` is not a table
-- with nothing pointing at it. The chat workstream owns everything above this line.

CREATE TYPE message_class AS ENUM ('user', 'system');

-- Flattens a block array to searchable plain text. Keeping it a function means a new block type
-- opts into search by extending one definition rather than by migrating every stored row.
-- M1 takes every string scalar in the document, which over-collects structural values such as
-- block type names; the chat workstream should narrow it to the registered text-bearing fields.
CREATE OR REPLACE FUNCTION jsonb_block_text(body jsonb) RETURNS text
LANGUAGE sql IMMUTABLE PARALLEL SAFE STRICT AS $$
  SELECT coalesce(string_agg(v #>> '{}', ' '), '')
    FROM jsonb_path_query(body, 'lax $.**') AS v
   WHERE jsonb_typeof(v) = 'string';
$$;

CREATE TABLE message (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  channel_id    uuid NOT NULL REFERENCES node(id) ON DELETE CASCADE,   -- == node id
  author_id     uuid NOT NULL REFERENCES principal(id),
  class         message_class NOT NULL DEFAULT 'user',
  body          jsonb NOT NULL,          -- block array, never rendered markdown
  thread_ts     uuid REFERENCES message(id) ON DELETE SET NULL,
  revision      integer NOT NULL DEFAULT 0,
  is_decision   boolean NOT NULL DEFAULT false,
  decided_by    uuid REFERENCES principal(id),
  decided_at    timestamptz,
  decision_note text,
  superseded_by uuid REFERENCES message(id),
  created_at    timestamptz NOT NULL DEFAULT now(),
  edited_at     timestamptz,
  deleted_at    timestamptz,
  search_tsv    tsvector GENERATED ALWAYS AS (
                  to_tsvector('english', jsonb_block_text(body))
                ) STORED
);

CREATE INDEX message_channel_time_idx ON message (channel_id, created_at DESC) WHERE deleted_at IS NULL;
CREATE INDEX message_thread_idx       ON message (thread_ts, created_at) WHERE thread_ts IS NOT NULL;
CREATE INDEX message_decision_idx     ON message (channel_id, decided_at DESC) WHERE is_decision AND deleted_at IS NULL;
CREATE INDEX message_tsv_idx          ON message USING gin (search_tsv);
CREATE INDEX message_trgm_idx         ON message USING gin (jsonb_block_text(body) gin_trgm_ops);

-- ---------------------------------------------------------------------------
-- Lens (table only)
-- ---------------------------------------------------------------------------
-- A lens IS a node of kind `lens`, so it inherits a channel and an inbox for free. The query
-- language, the planner, and the materialisation strategy are M2 (§12).

CREATE TABLE lens (
  id       uuid PRIMARY KEY REFERENCES node(id) ON DELETE CASCADE,
  query    text NOT NULL,                       -- source syntax, user-editable
  compiled jsonb NOT NULL DEFAULT '{}'::jsonb,  -- parsed AST for the planner
  group_by text,                                -- 'state' | 'facet:discipline' | 'path:2' | NULL
  pinned   boolean NOT NULL DEFAULT false
);
