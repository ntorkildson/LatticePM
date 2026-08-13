-- Lattice M4 — facet inheritance: `node.facets_resolved` becomes real, and maintains itself.
--
-- 0001 created `node.facets_resolved jsonb`, the GIN index over it, `facet_key.inheritable`, and
-- `node_facet.negated`, and then deliberately left all four inert: the resolution rule was M2/M4
-- work and the column has been `{}` on every row ever written. Every reader in the tree therefore
-- aggregated `node_facet` instead, and four separate files carry a comment saying so. This
-- migration is what those comments were waiting for.
--
-- The rule, from the design doc (§12):
--
--     inherited(n) = { (k,v) in resolved(parent(n)) : facet_key(k).inheritable }
--     resolved(n)  = inherited(n) + own positive facets(n) - own negated facets(n)
--
-- Read it carefully, because two things about it are easy to get backwards:
--
--   * A node's OWN facets are in its resolved set regardless of `inheritable`. Inheritability
--     governs whether a value flows to *children*, not whether it applies here. So a
--     non-inheritable `sprint`-ish key tags exactly the node somebody tagged, and `facet:` finds
--     that node and no other.
--   * Inheritance chains through `resolved`, not through authored rows. That is what makes
--     negation total: a negation on n removes the value from resolved(n), so n's children never
--     see it either. "This subtree does not carry it" is the whole point of the column.
--
-- Four decisions, in the order they matter:
--
--   F1  RESOLUTION LIVES IN THE DATABASE, NOT IN `packages/core`. The alternative — recompute in
--       the service layer inside the same transaction as the write — was rejected because there
--       are already three writers of this graph (the HTTP server, the MCP server, and the
--       migration/template scripts) and nothing stops a fourth from being a psql session during
--       an incident. A derived column maintained by application code is correct exactly as long
--       as every writer remembers, and a resolved set that is silently stale is worse than one
--       that is empty: `{}` makes a query return nothing, which somebody notices, while a stale
--       set makes it return the *wrong rows*, which nobody does. Triggers are the only place the
--       invariant holds for every writer, so the triggers are the implementation and the service
--       layer never writes this column at all.
--
--   F2  A RECOMPUTE IS A LEVEL SWEEP OVER A SUBTREE, NOT A RECURSIVE CTE AND NOT A PER-ROW LOOP.
--       `lattice_facets_resolve(uuid[])` reduces the ids it is given to their minimal roots,
--       then walks `nlevel(path)` from the shallowest to the deepest, issuing ONE set-based
--       UPDATE per level. Parents are therefore always resolved before their children, which is
--       the entire correctness requirement, and it falls out of ltree rather than being
--       maintained by hand.
--
--       Why not a recursive CTE: the recursive term of a `WITH RECURSIVE` may not contain
--       aggregates or `EXCEPT`, and this rule needs both — `jsonb_object_agg` to build the shape
--       and `EXCEPT` to apply negations. Every formulation that satisfies the restriction ends up
--       propagating pairs and reassembling them afterwards, which is more code for the same
--       answer. Why not per-row: a per-node UPDATE turns a subtree recompute into one statement
--       per node, and the tree this is built for has subtrees with thousands of nodes in them.
--
--       The sweep is a FULL recompute of the subtree, never an incremental diff. A diff would
--       have to reason about which descendants a single (key, value) change reaches through
--       intervening negations, and getting that wrong produces exactly the silently-stale set F1
--       exists to refuse. Recomputing more than necessary costs writes; recomputing less than
--       necessary costs correctness.
--
--   F3  THE TRIGGERS ARE STATEMENT-LEVEL WITH TRANSITION TABLES, AND THEY FILTER ON WHAT ACTUALLY
--       CHANGED. This is the difference between a move being cheap and a move being quadratic.
--
--       `moveNode` rewrites the path of an entire subtree in a single UPDATE (that atomicity is
--       load-bearing — see packages/core/src/nodes.ts). A FOR EACH ROW trigger on that statement
--       would fire once per descendant and each firing would recompute the whole subtree beneath
--       it: O(n) sweeps over O(n) rows. A FOR EACH STATEMENT trigger with `REFERENCING … TABLE`
--       fires once, hands the whole changed set to `lattice_facets_resolve`, and the minimal-root
--       reduction collapses those n ids back to the one node that actually moved. One sweep.
--
--       Scoping the trigger `AFTER UPDATE OF parent_id, path` — the obvious way to keep ordinary
--       edits, and the recompute's own writes, from re-entering it — is NOT available: Postgres
--       refuses `REFERENCING` on a trigger with a column list ("transition tables cannot be
--       specified for triggers with column lists"). So the trigger takes every UPDATE on `node`
--       and does the scoping itself, by joining the two transition tables and keeping only the
--       rows whose `path` or `parent_id` genuinely changed. That is strictly stronger than the
--       column list would have been: `UPDATE OF` fires when a column is merely *named* in the SET
--       list, whereas this fires on a real change. A title edit, a state change, and the sweep's
--       own `UPDATE node SET facets_resolved = …` all produce an empty id set and cost one hash
--       join over a tuplestore.
--
--       That makes the re-entrancy guard load-bearing rather than decorative, so it is a real one:
--       `lattice_facets_resolve` sets a transaction-local GUC while it runs, and returns
--       immediately if it is already set. The sweep's own UPDATEs fire this trigger from inside
--       the sweep; the guard is what makes those firings return instead of recursing.
--
--   F4  A CHANGE TO `facet_key.inheritable` RE-RESOLVES THE WHOLE FOREST. Flipping that flag
--       changes what every descendant of every tagged node inherits, and there is no cheaper
--       correct answer than "recompute everything" short of tracking which nodes carry the key,
--       which is a second derived structure to keep honest. It is a registry-administration flag
--       that changes approximately never — measured against a taxonomy edit, a full sweep is
--       free — so it is handled properly rather than half-done. The trigger is row-level and
--       guarded by `IS DISTINCT FROM`, so setting `inheritable` to the value it already has costs
--       nothing, and a statement that flips k keys at once pays k sweeps (noted, not optimised:
--       nobody rewrites a whole vocabulary's inheritability in one statement).

-- ---------------------------------------------------------------------------
-- Resolution
-- ---------------------------------------------------------------------------
-- The one definition of a node's resolved facet set, as a SQL expression, used by both the
-- subtree sweep and the insert trigger. The shape is `{"key": ["sorted", "distinct", "values"]}`
-- — a jsonb object of arrays — which is what `node.facetsResolved.$type<Record<string,string[]>>()`
-- promises in packages/db/src/schema.ts and, more importantly, what the existing `node_facets_gin`
-- (jsonb_ops) index can answer `@>` and `?` over. `facets_resolved @> '{"discipline":["ui"]}'`
-- and `facets_resolved ? 'discipline'` are both index-driven against this shape; a flat
-- `{"discipline":"ui"}` would break multi-valued keys and a `[{k,v}]` array would break `?`.
--
-- Values are sorted and deduplicated in SQL rather than left to the reader. Two nodes with the
-- same resolved set must produce byte-identical jsonb, because the sweep's `IS DISTINCT FROM`
-- guard is what stops a move from rewriting (and re-indexing) rows whose facets did not change.

-- The inheritable half of a node's contribution to its children.
--
-- Expanded from the PARENT's already-resolved column rather than from the parent's authored rows:
-- that is what makes inheritance transitive without a recursive query, and what makes a negation
-- anywhere up the chain stick all the way down.
CREATE OR REPLACE FUNCTION lattice_facets_inherited(p_parent_id uuid) RETURNS jsonb
LANGUAGE sql STABLE AS $$
  SELECT coalesce(jsonb_object_agg(g.key, g.values), '{}'::jsonb)
    FROM (SELECT e.key AS key, jsonb_agg(ev.value ORDER BY ev.value) AS values
            FROM node par
            CROSS JOIN LATERAL jsonb_each(par.facets_resolved) AS e(key, value)
            CROSS JOIN LATERAL jsonb_array_elements_text(e.value) AS ev(value)
            JOIN facet_key fk ON fk.key = e.key AND fk.inheritable
           WHERE par.id = p_parent_id
           GROUP BY e.key) g;
$$;

-- ---------------------------------------------------------------------------
-- The subtree sweep
-- ---------------------------------------------------------------------------
-- Recompute `facets_resolved` for every node at or beneath each of the given ids.
--
-- Ids that no longer exist are ignored, which is not laziness: `node_facet` rows cascade away
-- when a node is deleted, and the statement trigger below then hands this function the id of a
-- node that is already gone. Returning quietly is the correct answer for that case.

CREATE OR REPLACE FUNCTION lattice_facets_resolve(p_ids uuid[]) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
  v_paths     ltree[];
  v_level     int;
  v_max_level int;
BEGIN
  IF p_ids IS NULL OR cardinality(p_ids) = 0 THEN
    RETURN;
  END IF;

  -- Re-entrancy guard (F3). The column scoping on the node trigger already makes a loop
  -- impossible; this makes it impossible to reintroduce one by adding another trigger.
  IF coalesce(current_setting('lattice.facets_resolving', true), 'off') = 'on' THEN
    RETURN;
  END IF;
  PERFORM set_config('lattice.facets_resolving', 'on', true);

  -- Minimal roots: drop any id that is already inside another id's subtree. A subtree path
  -- rewrite hands this function every descendant; without this reduction the sweep below would
  -- run once per descendant instead of once.
  SELECT array_agg(r.path) INTO v_paths
    FROM (SELECT n.path FROM node n WHERE n.id = ANY(p_ids)) r
   WHERE NOT EXISTS (SELECT 1
                       FROM node a
                      WHERE a.id = ANY(p_ids)
                        AND a.path <> r.path
                        AND r.path <@ a.path);

  IF v_paths IS NULL THEN
    PERFORM set_config('lattice.facets_resolving', 'off', true);
    RETURN;
  END IF;

  SELECT min(nlevel(n.path)), max(nlevel(n.path)) INTO v_level, v_max_level
    FROM node n WHERE n.path <@ ANY(v_paths);

  -- Shallowest level first, so every node's parent is already correct when its turn comes. This
  -- is the whole ordering argument, and ltree supplies it for free. When several subtrees are
  -- swept at once their levels interleave harmlessly: a root deeper in the tree simply has no
  -- rows in the earlier passes, and its own parent lies outside the swept set and was already
  -- correct before the sweep began.
  WHILE v_level IS NOT NULL AND v_level <= v_max_level LOOP
    UPDATE node n
       SET facets_resolved = res.facets
      FROM (
        SELECT t.id AS id,
               coalesce(jsonb_object_agg(g.key, g.values) FILTER (WHERE g.key IS NOT NULL),
                        '{}'::jsonb) AS facets
          FROM (SELECT s.id, s.parent_id
                  FROM node s
                 WHERE s.path <@ ANY(v_paths) AND nlevel(s.path) = v_level) t
          LEFT JOIN LATERAL (
                 SELECT p.key AS key, jsonb_agg(p.value ORDER BY p.value) AS values
                   FROM (
                          -- inherited(n): the parent's resolved set, inheritable keys only
                          SELECT e.key, ev.value
                            FROM node par
                            CROSS JOIN LATERAL jsonb_each(par.facets_resolved) AS e(key, value)
                            CROSS JOIN LATERAL jsonb_array_elements_text(e.value) AS ev(value)
                            JOIN facet_key fk ON fk.key = e.key AND fk.inheritable
                           WHERE par.id = t.parent_id
                          UNION
                          -- + own positive facets(n)
                          SELECT nf.key, nf.value
                            FROM node_facet nf
                           WHERE nf.node_id = t.id AND NOT nf.negated
                          EXCEPT
                          -- - own negated facets(n). The primary key on node_facet makes the
                          -- positive and negated sets disjoint, so this subtracts inherited
                          -- values and nothing else.
                          SELECT nf.key, nf.value
                            FROM node_facet nf
                           WHERE nf.node_id = t.id AND nf.negated
                        ) p
                  GROUP BY p.key
               ) g ON true
         GROUP BY t.id
      ) res
     WHERE n.id = res.id
       -- Skip rows whose answer did not change. A move rewrites paths, not facets, so this is
       -- usually every row in the subtree — and every skipped row is a heap write and a
       -- `node_facets_gin` update that never happens.
       AND n.facets_resolved IS DISTINCT FROM res.facets;

    v_level := v_level + 1;
  END LOOP;

  PERFORM set_config('lattice.facets_resolving', 'off', true);
END;
$$;

-- Re-resolve every tree from its roots. Used by the backfill at the bottom of this file and by
-- the `facet_key.inheritable` trigger (F4); there is no other caller and there should not be.
CREATE OR REPLACE FUNCTION lattice_facets_resolve_all() RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
  v_roots uuid[];
BEGIN
  SELECT array_agg(n.id) INTO v_roots FROM node n WHERE n.parent_id IS NULL;
  PERFORM lattice_facets_resolve(v_roots);
END;
$$;

-- ---------------------------------------------------------------------------
-- Maintenance triggers
-- ---------------------------------------------------------------------------
-- `facets_resolved` is derived, and after this migration it is derived by the database alone.
-- Nothing in `packages/core` writes it, and a hand-written UPDATE that sets it is simply
-- overwritten the next time anything touches the node — which is the property that makes the
-- column trustworthy enough for search to read.

-- A new node starts life with exactly what its parent hands down.
--
-- BEFORE INSERT, and unconditional: a node that does not exist yet cannot have facets of its own,
-- so `inherited(n)` IS `resolved(n)` at this instant. Whatever the caller passed in the column is
-- discarded rather than merged — the column is derived, and honouring a caller-supplied value
-- would be the one hole through which a wrong set enters the tree.
CREATE OR REPLACE FUNCTION lattice_facets_on_node_insert() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  NEW.facets_resolved := CASE
                           WHEN NEW.parent_id IS NULL THEN '{}'::jsonb
                           ELSE lattice_facets_inherited(NEW.parent_id)
                         END;
  RETURN NEW;
END;
$$;

CREATE TRIGGER node_facets_on_insert
  BEFORE INSERT ON node
  FOR EACH ROW EXECUTE FUNCTION lattice_facets_on_node_insert();

-- A moved subtree re-resolves under its new parent.
--
-- Statement-level with a transition table (F3): `moveNode` rewrites every descendant's path in
-- one UPDATE, and this must cost one sweep rather than one sweep per descendant.
--
-- A move is two statements — the subtree path rewrite, then the `parent_id`/`slug` update on the
-- moved node — and this trigger fires for both. That is not redundant. At the first statement the
-- node's `parent_id` still points at the OLD parent, so the sweep resolves against where it came
-- from; the second statement is the one that makes the answer right. Both are cheap, and the
-- `IS DISTINCT FROM` guard in the sweep means the first writes nothing in the common case where
-- the destination inherits the same set.
CREATE OR REPLACE FUNCTION lattice_facets_on_node_move() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  v_ids uuid[];
BEGIN
  -- The column-list scoping this would rather have had, done by hand (F3). Every other UPDATE on
  -- `node` — including the sweep's own — lands here and leaves with an empty set.
  SELECT array_agg(a.id) INTO v_ids
    FROM node_after a
    JOIN node_before b ON b.id = a.id
   WHERE a.path IS DISTINCT FROM b.path
      OR a.parent_id IS DISTINCT FROM b.parent_id;

  PERFORM lattice_facets_resolve(v_ids);
  RETURN NULL;
END;
$$;

CREATE TRIGGER node_facets_on_move
  AFTER UPDATE ON node
  REFERENCING OLD TABLE AS node_before NEW TABLE AS node_after
  FOR EACH STATEMENT EXECUTE FUNCTION lattice_facets_on_node_move();

-- Authoring, un-authoring, or negating a facet re-resolves that node and everything under it.
--
-- Three triggers rather than one `INSERT OR UPDATE OR DELETE`, because Postgres allows `OLD TABLE`
-- only on DELETE/UPDATE and `NEW TABLE` only on INSERT/UPDATE, so a combined trigger cannot name
-- both. The insert and delete triggers give their transition table the same name so they share one
-- cached plan; the update trigger needs both sides, because an UPDATE that moved a row between
-- nodes would leave the old node stale.
CREATE OR REPLACE FUNCTION lattice_facets_on_node_facet_change() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  v_ids uuid[];
BEGIN
  IF TG_OP = 'UPDATE' THEN
    SELECT array_agg(u.node_id) INTO v_ids
      FROM (SELECT node_id FROM changed_old
            UNION
            SELECT node_id FROM changed_new) u;
  ELSE
    SELECT array_agg(DISTINCT c.node_id) INTO v_ids FROM changed c;
  END IF;

  PERFORM lattice_facets_resolve(v_ids);
  RETURN NULL;
END;
$$;

CREATE TRIGGER node_facet_resolve_on_insert
  AFTER INSERT ON node_facet
  REFERENCING NEW TABLE AS changed
  FOR EACH STATEMENT EXECUTE FUNCTION lattice_facets_on_node_facet_change();

CREATE TRIGGER node_facet_resolve_on_update
  AFTER UPDATE ON node_facet
  REFERENCING OLD TABLE AS changed_old NEW TABLE AS changed_new
  FOR EACH STATEMENT EXECUTE FUNCTION lattice_facets_on_node_facet_change();

CREATE TRIGGER node_facet_resolve_on_delete
  AFTER DELETE ON node_facet
  REFERENCING OLD TABLE AS changed
  FOR EACH STATEMENT EXECUTE FUNCTION lattice_facets_on_node_facet_change();

-- Flipping `facet_key.inheritable` re-resolves the forest (F4).
--
-- Row-level and guarded on an actual change, so the ordinary registry UPDATE that rewrites a
-- description or a label costs nothing. The full sweep is the honest implementation of a flag
-- whose meaning is "every descendant of every node carrying this key gains or loses a value".
CREATE OR REPLACE FUNCTION lattice_facets_on_inheritable_change() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM lattice_facets_resolve_all();
  RETURN NULL;
END;
$$;

CREATE TRIGGER facet_key_resolve_on_inheritable
  AFTER UPDATE OF inheritable ON facet_key
  FOR EACH ROW
  WHEN (OLD.inheritable IS DISTINCT FROM NEW.inheritable)
  EXECUTE FUNCTION lattice_facets_on_inheritable_change();

-- ---------------------------------------------------------------------------
-- Backfill
-- ---------------------------------------------------------------------------
-- Every row in the table predates the triggers above and is `{}`. One sweep from every root puts
-- the whole forest right, inside the migration's own transaction, so no reader ever observes a
-- database where `facets_resolved` is live for some nodes and empty for others.

SELECT lattice_facets_resolve_all();
