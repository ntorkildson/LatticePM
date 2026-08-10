-- Core registry rows: workflows and node kinds.
--
-- This migration seeds NO NODES. Under D1 the taxonomy is the studio's, so there is no root,
-- no starter tree, and no facet vocabulary here. Optional starter content ships as plain JSON
-- under packages/db/templates and is applied only if someone asks for it.
--
-- The workflows below are examples chosen to show the range — an art pipeline, an engineering
-- pipeline, a design pipeline, and a generic one. They are ordinary rows. Edit them, delete
-- them, or add your own; nothing in the code knows their names.
--
-- Where a workflow's example sequence had no state in a given category, the minimum extra
-- states were added so that category is reachable at all. Those additions are called out
-- inline. A workflow with no `blocked` state cannot express a blocked node, and a workflow
-- whose first state is already `active` gives a studio nowhere to put work it has not started.

-- ---------------------------------------------------------------------------
-- Workflows
-- ---------------------------------------------------------------------------

INSERT INTO workflow (key, label, enforce_transitions) VALUES
  ('basic',       'Basic',        false),
  ('engineering', 'Engineering',  false),
  ('art-asset',   'Art asset',    false),
  ('design',      'Design',       false);

-- Generic. The five states are named after the five categories, which is what makes this the
-- sensible default for a node kind whose discipline has not been decided yet.
INSERT INTO workflow_state (workflow_id, key, label, category, color, position, is_initial)
SELECT w.id, s.key, s.label, s.category, s.color, s.position, s.is_initial
  FROM workflow w
  JOIN (VALUES
    ('idea',    'Idea',    'open',    '#94a3b8', 0, true),
    ('active',  'Active',  'active',  '#3b82f6', 1, false),
    ('blocked', 'Blocked', 'blocked', '#f97316', 2, false),
    ('done',    'Done',    'done',    '#22c55e', 3, false),
    ('dropped', 'Dropped', 'dropped', '#6b7280', 4, false)
  ) AS s(key, label, category, color, position, is_initial) ON true
 WHERE w.key = 'basic';

-- todo -> in_progress -> in_review -> merged, plus blocked and dropped.
INSERT INTO workflow_state (workflow_id, key, label, category, color, position, is_initial)
SELECT w.id, s.key, s.label, s.category, s.color, s.position, s.is_initial
  FROM workflow w
  JOIN (VALUES
    ('todo',        'To do',       'open',    '#94a3b8', 0, true),
    ('in_progress', 'In progress', 'active',  '#3b82f6', 1, false),
    ('in_review',   'In review',   'active',  '#a855f7', 2, false),
    ('merged',      'Merged',      'done',    '#22c55e', 3, false),
    ('blocked',     'Blocked',     'blocked', '#f97316', 4, false),   -- added: category reachability
    ('dropped',     'Dropped',     'dropped', '#6b7280', 5, false)    -- added: category reachability
  ) AS s(key, label, category, color, position, is_initial) ON true
 WHERE w.key = 'engineering';

-- blockout -> first_pass -> final -> approved, plus a pre-work state, blocked, and dropped.
-- `requested` was added because blockout is already work in progress; without it an art node
-- is `active` the instant someone files it, and the backlog stops being visible.
INSERT INTO workflow_state (workflow_id, key, label, category, color, position, is_initial)
SELECT w.id, s.key, s.label, s.category, s.color, s.position, s.is_initial
  FROM workflow w
  JOIN (VALUES
    ('requested',  'Requested',  'open',    '#94a3b8', 0, true),      -- added: see above
    ('blockout',   'Blockout',   'active',  '#60a5fa', 1, false),
    ('first_pass', 'First pass', 'active',  '#3b82f6', 2, false),
    ('final',      'Final',      'active',  '#8b5cf6', 3, false),
    ('approved',   'Approved',   'done',    '#22c55e', 4, false),
    ('blocked',    'Blocked',    'blocked', '#f97316', 5, false),     -- added: category reachability
    ('dropped',    'Dropped',    'dropped', '#6b7280', 6, false)      -- added: category reachability
  ) AS s(key, label, category, color, position, is_initial) ON true
 WHERE w.key = 'art-asset';

-- idea -> drafting -> reviewed -> locked, plus blocked and dropped.
INSERT INTO workflow_state (workflow_id, key, label, category, color, position, is_initial)
SELECT w.id, s.key, s.label, s.category, s.color, s.position, s.is_initial
  FROM workflow w
  JOIN (VALUES
    ('idea',     'Idea',     'open',    '#94a3b8', 0, true),
    ('drafting', 'Drafting', 'active',  '#3b82f6', 1, false),
    ('reviewed', 'Reviewed', 'active',  '#a855f7', 2, false),
    ('locked',   'Locked',   'done',    '#22c55e', 3, false),
    ('blocked',  'Blocked',  'blocked', '#f97316', 4, false),         -- added: category reachability
    ('dropped',  'Dropped',  'dropped', '#6b7280', 5, false)          -- added: category reachability
  ) AS s(key, label, category, color, position, is_initial) ON true
 WHERE w.key = 'design';

-- ---------------------------------------------------------------------------
-- Transitions
-- ---------------------------------------------------------------------------
-- Recorded, not enforced: every workflow above has enforce_transitions = false. The graph is
-- the linear happy path in both directions, plus blocked/dropped reachable from anywhere and
-- back out again. Turn enforcement on per workflow once a studio's real graph has settled.

INSERT INTO workflow_transition (workflow_id, from_state, to_state)
SELECT a.workflow_id, a.key, b.key
  FROM workflow_state a
  JOIN workflow_state b ON b.workflow_id = a.workflow_id AND b.key <> a.key
 WHERE
   -- adjacent along the ordered list, either direction
   abs(a.position - b.position) = 1
   -- or into / out of a terminal-ish state from anywhere
   OR b.category IN ('blocked', 'dropped')
   OR a.category IN ('blocked', 'dropped');

-- ---------------------------------------------------------------------------
-- Node kinds
-- ---------------------------------------------------------------------------
-- The core set from §2. `ext_schema` validation is M2; the column is reserved so plugins have
-- somewhere to put a JSON Schema without a migration.

INSERT INTO node_kind (key, label, plugin, workflow_id)
SELECT k.key, k.label, NULL, w.id
  FROM (VALUES
    ('area',    'Area',    'basic'),
    ('feature', 'Feature', 'basic'),
    ('task',    'Task',    'basic'),
    ('bug',     'Bug',     'engineering'),
    ('doc',     'Doc',     'design'),
    ('lens',    'Lens',    'basic')
  ) AS k(key, label, workflow_key)
  JOIN workflow w ON w.key = k.workflow_key;
