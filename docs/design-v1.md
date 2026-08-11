# Lattice — v1 Design

> **This is the original v1 design document, unedited. Three decisions taken after it was written
> changed the design, and the code follows the decisions, not this document.**
> - **Taxonomy is user-defined.** The fixed `Game.*` / `Tech.*` / `Ops.*` / `Meta.*` roots proposed in §3 were rejected: Lattice ships no roots, and no code anywhere assumes one exists.
> - **Node states are per-discipline.** The single flat state set here is superseded by user-editable workflows, one per discipline, whose states each map to one of five fixed categories — `open`, `active`, `blocked`, `done`, `dropped`.
> - **Chat is not in Milestone 1.** A channel row is still created with every node, but no chat was built.
>
> For what was actually built, read [`decisions.md`](decisions.md) and [`milestone-1.md`](milestone-1.md).

*Hierarchical task management for game dev. Codename only; see §14.*

Lattice is a single tree of work for a three-person game studio and its contractors, where every unit of work is also a place you can talk in, and where humans and agents reach the system through the same surface. It replaces boards, sprints, and epics — each of which fuses *place*, *aspect*, and *dependency* into one container you must physically move work into — with three separate mechanisms that each answer one question. Persistence is one Postgres database. The API is the product: the web client, the CLI, the MCP server, and future engine plugins are all clients of it. This document covers the model, the chat and search layers, the API and MCP surfaces, the extensibility story, the stack, the VCS integrations, and the Milestone 1 build plan.

## TL;DR — the ten decisions

1. The **Node** is the only real object: a unit of work *and* a place, addressed by a dot-namespaced path, identified by an immutable UUID, in exactly one tree.
2. Three questions get three mechanisms and no mechanism answers two: the **tree** carries place, **facets and lenses** carry aspect, **edges** carry dependency.
3. Every node owns exactly one **channel**, created in the same transaction as the node, and `channel.id = node.id`.
4. A parent channel never aggregates its children's messages; descendant activity is a separate, opt-in digest pane.
5. Node **state** is five values — `idea`, `active`, `blocked`, `done`, `dropped` — and is not a workflow; quantitative movement is a separate `progress` column.
6. Paths use four roots — `Game.*`, `Tech.*`, `Ops.*`, `Meta.*` — and name deliverables only; discipline, platform, phase, and milestone are facets.
7. **Postgres 16 is the entire persistence tier**: `ltree` paths, `tsvector`/`pg_trgm` search, `JSONB` plugin fields, `LISTEN/NOTIFY` realtime, one append-only `event` table.
8. **Search splits by corpus size**: the whole node corpus ships to the client and is searched locally with real `RegExp`; messages stay server-side and stream in; both merge into one list, with literal case-insensitive substring as the default semantics.
9. **One service layer owns all domain logic**; HTTP, WebSocket, MCP, and CLI are thin adapters, which is why the **MCP server ships day one** and agents are principals rather than integrations.
10. **Plugins contribute registered data** — node kinds, facet vocabularies, message block types, MCP tools — loaded in-process as trusted code, with the plugin API extracted from the Git and Perforce integrations rather than invented ahead of them.

## Contents

- [1. Concepts](#1-concepts)
- [2. Data model](#2-data-model)
- [3. Taxonomy proposal](#3-taxonomy-proposal)
- [4. Cross-cutting: facets, edges, lenses](#4-cross-cutting-facets-edges-lenses)
- [5. Channels, messages, and attention](#5-channels-messages-and-attention)
- [6. Search architecture](#6-search-architecture)
- [7. API surface](#7-api-surface)
- [8. MCP surface](#8-mcp-surface)
- [9. Extensibility](#9-extensibility)
- [10. Stack](#10-stack)
- [11. Integrations](#11-integrations)
- [12. Milestone 1 build plan](#12-milestone-1-build-plan)
- [13. Suggested repo layout](#13-suggested-repo-layout)
- [14. Open questions for nate](#14-open-questions-for-nate)

---

## 1. Concepts

**Node** — the only real object. A unit of work and a place, addressed by a dot-namespaced path (`Game.Inventory.UI`), identified by an immutable UUID. Nodes form exactly one tree; no multi-parent.

**Channel** — the conversation attached to a node. Auto-created with the node, never created independently. Channel id *is* node id, so there is nothing to keep in sync.

**Message** — a post in a channel. Authored by a principal, human or agent, with the same shape either way.

**Facet** — a typed `key:value` label drawn from a registry (`discipline:art`, `platform:switch`, `milestone:vertical-slice`, `system:ui`, `risk:high`). Inherited down the tree; a child may add or explicitly negate an inherited value.

**Edge** — a typed directed link between two nodes, stored outside the tree: `blocks`, `relates-to`, `duplicates`, `implements`, `derived-from`, `references`. The edge set is an overlay graph on the tree.

**Lens** — a saved query (path glob + facet predicate + state filter) that materializes as a first-class virtual node, with its own channel and inbox, pinnable in the sidebar.

**Objective / Checklist** — a node's short statement of done, plus optional ordered checkable items on the node body. Checklists are deliberately not nodes; if an item needs a channel or an assignee, promote it to a child.

**Principal** — an actor. Three kinds: `human`, `agent`, `service`. Contractors are humans with narrower token scopes, not a separate concept. Agents are principals, not integrations, so authorship, assignment, and audit are uniform.

### The core bet

One tree carries *place*, facets and lenses carry *aspect*, edges carry *dependency*. Each of those three questions gets exactly one mechanism, and no mechanism answers two. That is the whole design.

Boards, sprints, and epics feel rigid because each one fuses all three into a single container you must physically move work into. A sprint is a time-boxed bucket that also owns state semantics. An epic is a parent that is also a reporting unit that is also a permission boundary. A board column is a state that is also a view that is also a workflow.

Decompose them and they stop being structures at all. A sprint is `milestone:vertical-slice` plus a lens over it. A board is a lens with a `group_by`. An epic is a node with children. A backlog is a lens with `state:idea`. None of these require a schema, a migration, or moving work anywhere, which is the point: with three full-time people, the cost of reorganizing the container has to be near zero, because the container will be wrong within the month.

## 2. Data model

### Node

`id` is identity. `path` is an address. Everything durable (edges, messages, events, assignments, aliases) references `id`; only humans and URLs reference `path`. Moves and renames are therefore cheap and never break a link.

`kind` is a registry row, not a Postgres enum. Enums require migrations and cannot be extended by plugins; the registry lets a plugin add `kind:'shader'` with its own JSON Schema for `ext`, validated at the API layer. Core ships `area`, `feature`, `task`, `bug`, `doc`, `lens`.

State is five values and stays five values: `idea`, `active`, `blocked`, `done`, `dropped`. This is deliberately not a workflow. "In review", "needs art", "waiting on Steam" are facets or edges, not states, because every attempt to encode them as states produces a per-team column soup that nobody prunes. Quantitative movement lives in a separate nullable `progress` smallint, so "80% done" does not require a fake state. Kind-specific extensions (a bug's repro steps, a build's target) live in `ext` jsonb, schema-validated by the kind registry.

Ordering among siblings uses a fractional-index string `sort_key`, so a drag reorders one row instead of renumbering a branch.

### Facets and inheritance

Facets are stored as authored rows in `node_facet`, including negations. Query performance comes from a materialized `facets_resolved` jsonb column on `node`, recomputed by trigger for the affected subtree on facet change, move, or insert. Resolution is: parent's resolved set, plus this node's additions, minus this node's negations. Storing both forms is the right trade — the authored table stays auditable and diffable, and the resolved column makes `@>` containment queries index-only. Subtree recompute is bounded by studio-scale tree size and does not need to be incremental.

### Edges

`blocks` must stay acyclic; it is enforced by a trigger that walks the existing `blocks` graph from `dst` looking for `src` before allowing the insert. All other edge kinds may cycle freely, because `relates-to` and `references` are genuinely symmetric in practice and forbidding cycles there only makes people file worse links.

### Events

One append-only `event` table is the spine for realtime (`LISTEN/NOTIFY` on insert in M1), integrations, and agent legibility. Agents get a single ordered, replayable feed of what happened rather than needing to diff state. Nothing deletes from it. It is an audit and delivery log, not the system of record: current state lives in normal tables.

### DDL sketch

```sql
CREATE EXTENSION IF NOT EXISTS ltree;
CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- M1
CREATE TABLE principal (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind         text NOT NULL CHECK (kind IN ('human','agent','service')),
  handle       text NOT NULL UNIQUE,
  display_name text NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  disabled_at  timestamptz
);

-- M1 (rows only; plugin-supplied rows later)
CREATE TABLE node_kind (
  key        text PRIMARY KEY,
  label      text NOT NULL,
  plugin     text,                                  -- NULL = core
  ext_schema jsonb NOT NULL DEFAULT '{}'::jsonb     -- JSON Schema for node.ext
);

-- M1
CREATE TABLE node (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  parent_id       uuid REFERENCES node(id) ON DELETE RESTRICT,
  path            ltree NOT NULL UNIQUE,
  slug            text NOT NULL,
  title           text NOT NULL,
  kind            text NOT NULL REFERENCES node_kind(key),
  state           text NOT NULL DEFAULT 'idea'
                    CHECK (state IN ('idea','active','blocked','done','dropped')),
  progress        smallint CHECK (progress BETWEEN 0 AND 100),
  objective       text,
  body            text,
  ext             jsonb NOT NULL DEFAULT '{}'::jsonb,
  assignee_id     uuid REFERENCES principal(id),
  sort_key        text NOT NULL,
  facets_resolved jsonb NOT NULL DEFAULT '{}'::jsonb,   -- {"system":["ui"],...}
  created_by      uuid REFERENCES principal(id),
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  archived_at     timestamptz,
  UNIQUE (parent_id, slug)
);

CREATE INDEX node_path_gist   ON node USING gist (path);
CREATE INDEX node_facets_gin  ON node USING gin  (facets_resolved);   -- jsonb_ops, for @>
CREATE INDEX node_title_trgm  ON node USING gin  (title gin_trgm_ops);
CREATE INDEX node_sibling_ord ON node (parent_id, sort_key);
CREATE INDEX node_open        ON node (state) WHERE archived_at IS NULL;

-- M1
CREATE TABLE facet_key (
  key         text PRIMARY KEY,
  value_type  text NOT NULL DEFAULT 'enum',
  multi       boolean NOT NULL DEFAULT true,
  inheritable boolean NOT NULL DEFAULT true,
  description text
);
CREATE TABLE facet_value (
  key   text NOT NULL REFERENCES facet_key(key) ON DELETE CASCADE,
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
  FOREIGN KEY (key, value) REFERENCES facet_value(key, value) ON DELETE CASCADE
);

-- M1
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
-- trigger: reject INSERT/UPDATE where kind='blocks' and dst_id reaches src_id

-- M1
CREATE TABLE path_alias (
  old_path   ltree PRIMARY KEY,
  node_id    uuid NOT NULL REFERENCES node(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX path_alias_gist ON path_alias USING gist (old_path);

-- M1
CREATE TABLE event (
  seq      bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  at       timestamptz NOT NULL DEFAULT now(),
  actor_id uuid REFERENCES principal(id),
  node_id  uuid REFERENCES node(id) ON DELETE SET NULL,
  kind     text NOT NULL,   -- node.created | node.moved | state.changed | facet.set | edge.created | message.posted
  payload  jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX event_node ON event (node_id, seq DESC);

-- M2: a lens IS a node of kind 'lens', so it inherits channel + inbox for free
CREATE TABLE lens (
  id       uuid PRIMARY KEY REFERENCES node(id) ON DELETE CASCADE,
  query    text NOT NULL,                       -- source syntax, user-editable
  compiled jsonb NOT NULL,                      -- parsed AST for the planner
  group_by text,                                -- 'state' | 'facet:discipline' | 'path:2' | NULL
  pinned   boolean NOT NULL DEFAULT false
);
```

M1 builds `principal`, `node_kind`, `node`, `facet_key`, `facet_value`, `node_facet`, `edge`, `path_alias`, and `event`, plus the message tables in §5.7. The facet tables land in M1 schema; inheritance resolution and its UI are M2 (§12). `lens`, plugin-supplied kinds, and `ext_schema` validation are M2. Full-text `tsvector` columns arrive with the search module.

### Move and rename

A rename changes the last segment; a move changes the prefix. Both are the same operation and both are one statement:

```sql
INSERT INTO path_alias (old_path, node_id) VALUES (:old, :id)
  ON CONFLICT DO NOTHING;

UPDATE node
   SET path = :new_parent || subpath(path, nlevel(:old) - 1),
       updated_at = now()
 WHERE path <@ :old;
```

Only the moved node gets an alias row. Descendant old paths resolve by prefix substitution against `path_alias` using the `<@` operator, so a deep move does not write thousands of alias rows. Resolution is: exact `path` hit, else longest matching alias prefix, rewrite, retry once.

Nothing else moves. Edges, messages, assignments, and events all reference `id`. The channel is unaffected because `channel.id = node.id`; a move relabels a channel, it does not migrate one. Facets are re-resolved for the subtree by trigger, which is the only real work a move does, and is correct: a node moved under a new parent should pick up that parent's inherited facets.

## 3. Taxonomy proposal

**Path segments name the thing the work is about. Never the discipline, never the phase, never the platform.**

Four roots:

| Root | Contains |
|---|---|
| `Game.*` | Shipped content, features, systems — anything a player encounters |
| `Tech.*` | Engine, tools, pipeline, build, infrastructure |
| `Ops.*` | Studio, release, publishing, business, community |
| `Meta.*` | Lattice itself, dogfooding, process, integration config |

The rationale is stability. Features are the slowest-changing thing a studio has; the inventory system will still be the inventory system after three redesigns. Disciplines and platforms cut across *every* feature, so promoting them to path segments guarantees the same branch is duplicated under each discipline, and guarantees dead branches when a feature needs no art or no audio. Product structure is a partition; discipline is not.

### Worked tree

```
Game.Inventory
Game.Inventory.UI
Game.Inventory.UI.IconSet            discipline:art
Game.Inventory.UI.GridLayout         discipline:design, discipline:eng
Game.Inventory.Persistence           discipline:eng, risk:high
Game.Combat
Game.Combat.Melee
Game.Combat.Melee.HitReaction        discipline:anim
Game.Combat.Melee.DamageModel        discipline:design
Game.Combat.Ranged
Game.Combat.HUD                      system:ui
Game.Audio.CombatMix                 discipline:audio
Game.Levels.Tutorial                 milestone:vertical-slice
Tech.Build.CI                        discipline:eng
Tech.Build.PackagingSwitch           platform:switch
Tech.Pipeline.AssetImport            discipline:tools
Tech.Pipeline.LocalizationExport
Ops.Release.Steam                    platform:pc
Ops.Release.Steam.StorePage          discipline:marketing
Ops.Contractors.AudioVendor
Meta.Lattice.SearchModule
Meta.Integrations.Perforce
```

Note `Game.Audio.CombatMix` — audio appears there as a *deliverable area* the studio owns as a product surface, not as a discipline split of combat. If that distinction stops holding, it moves under `Game.Combat` and keeps `discipline:audio`. The move is one UPDATE, which is exactly why the taxonomy is allowed to be wrong.

### Segment naming

PascalCase, no spaces, no punctuation other than the dots that separate segments. Segments are nouns naming a deliverable or an area, never verbs, never status words (`Todo`, `InProgress`), never dates or version numbers (those are `milestone:` facets), never discipline names. Slugs are unique among siblings, case-insensitively. Practical depth is four to five segments; deeper usually means a facet was skipped.

### Level or facet? Three questions

1. **Does it need its own channel?** Cross-cutting concerns get discussed in one place; a lens channel covers that. If the answer is "it needs a conversation *of its own, about a specific deliverable*", it is a level.
2. **Does it apply to more than one branch?** If yes it is a facet, always. `platform:switch` touches build, UI, and audio, so it can never be a level without duplication.
3. **Would you ever want the total across siblings?** If you want "all art work", that is a query over a facet. If you want "the icon set is done", that is a node with a state.

### The wrong model

```
Game.Inventory.Design.UI
Art.Inventory.UI
Game.Inventory.Eng.UI
```

What breaks: the inventory UI now exists in three places with three channels, so the discussion fragments and nobody knows which one to @-mention. "What is the state of inventory UI?" has no answer, because three nodes each have a state and no node owns the whole. Adding audio means creating a fourth parallel branch. A contractor who does both design and art has work in two branches. Renaming `Inventory` to `Loadout` requires three renames. And `Art.*` as a root immediately collides with `Game.*` for anything that is both.

## 4. Cross-cutting: facets, edges, lenses

§1 states the split; this section is what each mechanism has to do to hold up its end.

**Facets** are registry-controlled so that values are enumerable: an agent can ask "what platforms exist" and get a list rather than guessing at free text, and search can offer real completions. Inheritance means `platform:switch` on `Tech.Build.PackagingSwitch` applies to every child without re-tagging, and a child that genuinely does not carry it can negate explicitly rather than the tag being silently absent.

**Edges** are not tags; a tag has one endpoint and an edge has two, and asking "what is blocked" is a graph traversal, not a filter. `blocks` is acyclic because a cycle there is always a data-entry error and always produces an unschedulable set. The others may cycle.

**Lenses** show an aspect as if it were a place. This is the part that replaces boards, and the reason a lens is a real node with a channel: cross-cutting work needs a cross-cutting conversation, and if the only place to discuss "all UI" is a filtered list with no comment box, people go back to making `UI` a branch.

A lens query is written in the search query language (§6.4) — one language for the search box, lenses, the REST `/search` endpoint, and the MCP `search` tool.

### Worked example: UI

**Facet.** `facet_key('system', enum, multi, inheritable)` with values including `ui`. Applied at `Game.Inventory.UI` and inherited by `IconSet` and `GridLayout`; applied at `Game.Combat.HUD`; applied at `Meta.Lattice.SearchModule` only if that node's UI work is in scope, otherwise not.

**Lens.**

```
name:  UI
query: facet:system=ui -state:dropped
group_by: path:2
```

It creates a node of kind `lens`, addressable at `Lens.UI`, with a channel and an inbox.

**The view** shows every matching node grouped by second path segment, so UI work appears clustered under Inventory, Combat, and Build rather than as a flat list. Each group carries a state rollup (counts of `idea` / `active` / `blocked` / `done`, plus mean `progress` where set), and blocked items surface their blocking edge inline. The lens channel is where "we should standardize the icon grid metrics" gets discussed once, instead of three times in three feature channels. The lens inbox collects @-mentions of the lens and state changes of its members, which is what makes it a place worth pinning.

**Facet versus edge, concretely.** `Game.Inventory.UI.IconSet` and `Game.Combat.HUD` both carry `system:ui`. That is a facet: they are the same *kind* of thing and belong in the same view. `Game.Inventory.UI.IconSet` cannot start until `Tech.Pipeline.AssetImport` handles SVG. That is an edge: a directed, specific, resolvable dependency between two named nodes. Filtering never produces it and tagging never expresses it. If you find yourself inventing a facet like `waiting-on:asset-import`, you wanted an edge.

## 5. Channels, messages, and attention

### 5.1 One node, one channel

The channel is created in the same transaction as the node (§1). There is no "add chat to this task" flow, no channel table with a nullable `node_id`, and no orphan channels. If you can address a task you can talk in it, and if you can talk somewhere you are talking about a specific unit of work.

The consequence people find surprising is the one we are committing to hardest: **channel contents are fully separate per node.** A parent channel does not show its children's messages. `Game.Inventory` and `Game.Inventory.UI` are different conversations because they are different tasks. Merging them by default reproduces the exact failure of a single `#game-dev` channel where every thread is about something else, and it destroys the property that makes chat useful for agents: that reading a node's channel gives you the context for *that* node and nothing else. Rollup exists (§5.4), but it is opt-in, separate, and shaped differently from a message feed.

### 5.2 Message model

A message is:

- `id`, `channel_id` (== node id), `created_at`, `edited_at`
- `author_id` — the authoring principal. An MCP client acting as "Claude on Nate's behalf" writes as a distinct agent principal with its own avatar and its own audit trail.
- `body` as a **block array**, not a markdown string. `[{type:"text", spans:[...]}, {type:"code", lang:"ts", src:"..."}, {type:"node_ref", node_id:"..."}, {type:"attachment", ...}]`. Storing rendered markdown means every future block type (a live task chip, a build result, a repro-steps form, an asset thumbnail) is a parsing hack on top of a string. A block array makes plugin block types additive (§9.2). The editor still *accepts* markdown; it parses to blocks on the way in.
- `thread_ts` — nullable pointer to a root message. One level of threading. Threads inside threads are a hierarchy, and we already have a hierarchy: make a child node.
- `class` — `user` or `system`. System messages are integration events: commits, checkins, CI results, state transitions, assignment changes, agent tool actions. They live in the same table and the same timeline so the conversation and the facts about the work interleave in the order they actually happened, but they are visually distinct and independently filterable (`is:system`, and a "hide system" toggle that is per-channel and sticky).
- reactions, edits, and attachments as described below.

Edits keep a `revision` counter and a small `message_revision` history table; deletes are tombstones (`deleted_at` plus body cleared) because a reference or a Decision may point at the message.

### 5.3 References and attention

Writing `#Game.Inventory.UI` anywhere creates a `message_reference` row. That row is the unit of cross-node attention, and it is bidirectional by construction:

- **In the referencing channel**, the token renders as a live chip: title, state, assignee, facet badges. It re-renders from current node state, so a chip written six weeks ago still shows the truth. It resolves by node UUID, so it survives renames and moves; the displayed path follows the alias table.
- **In the referenced channel**, it drops an **attention card**: "mentioned in #Game.Inventory by nate", with the quoted message and a jump link. This is the parent→child pull that makes the tree feel like Slack rather than a filing cabinet. You talk about a subtask in the parent's planning conversation, and the subtask's own channel learns that it was talked about.

Attention cards are not messages. They sit in the channel timeline as a distinct row class and never carry replies. Replying jumps you to the source thread. This keeps a child channel's message list a real transcript of decisions about that child, not a pile of "you were mentioned".

Notification routing splits by sigil:

- `@person` / `@agent` notifies that principal directly. An `@agent` mention is a legitimate way to dispatch work: the MCP server surfaces it as an inbox item.
- `#node` notifies that node's **watchers**, not its assignee specifically. Mentioning a node is addressing the work, and whoever cares about that work is the watcher set.

### 5.4 Descendant activity, kept separate

A parent channel has an opt-in **Descendant activity** feed: a digest of child state changes, new child nodes, blocked/unblocked edges, and reference cards from anywhere in the subtree. It is a second pane, not interleaved with the parent's own messages.

Interleaving is the obvious implementation and it is wrong for two reasons. First, volume asymmetry: a node with 30 descendants gets an activity stream that buries the four messages a human actually wrote in the parent. Second, and more important, the parent channel is the only durable record of parent-level reasoning ("we are cutting controller support for the vertical slice"). The moment that record is 95% automated noise, people stop writing in it and go back to DMs. Separation preserves the signal-to-noise ratio of the thing we most want people to use. The digest is coalesced (state flapping within a window collapses to one entry) and defaults to off for leaf-adjacent nodes, on for milestone-ish nodes.

### 5.5 Decisions

Any message can be promoted to a **Decision**. Promotion pins it to the node and, critically, surfaces it in the node's structured brief — the compact view the MCP server hands an agent when it asks about a node (§8.4). The brief contains title, path, state, facets, edges, assignee, objective, and the decision list.

This is a small feature that carries a lot of weight. Without it, an agent that wants to know "why is this implemented with a ring buffer" has to read a 400-message channel and guess which statement was authoritative. With it, the human does one click at the moment the decision is made and the answer is permanently in the cheap-to-read summary. Decisions store `decided_by`, `decided_at`, an optional one-line restatement (`decision_note`), and a `superseded_by` pointer so the brief shows the current stack without deleting history.

### 5.6 Watching, presence, read state

For a three-person team the subscription model should be boring and predictable:

- **Watch a node.** Just that node's channel.
- **Watch a subtree.** Any node at or below a path. This is how a lead follows `Game.Audio` without touching each leaf.
- **Watch a lens.** Membership is dynamic, so watching the "UI" lens picks up new nodes that acquire `system:ui` later. This is the useful one for discipline-based work.

Defaults: assignee and author watch automatically. Explicit unwatch beats an inherited subtree watch. There is no per-channel notification-level matrix; the levers are watch, unwatch, and mute.

Presence and read state stay minimal: `read_state(principal_id, channel_id, last_read_at, last_read_message_id)`. Unread counts derive from a count of messages after `last_read_at`. There is no per-message read receipt and no typing indicator in v1. Live presence, where it appears at all, comes from the same `LISTEN/NOTIFY` fanout as message delivery and is ephemeral, never persisted.

### 5.7 DDL sketch

```sql
CREATE TYPE message_class AS ENUM ('user', 'system');

-- range-partitioned on created_at from the first migration; partition DDL
-- omitted from this sketch (see the message-growth risk in §12)
CREATE TABLE message (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  channel_id    uuid NOT NULL REFERENCES node(id) ON DELETE CASCADE, -- == node id
  author_id     uuid NOT NULL REFERENCES principal(id),
  class         message_class NOT NULL DEFAULT 'user',
  body          jsonb NOT NULL,          -- block array
  thread_ts     uuid REFERENCES message(id) ON DELETE SET NULL,
  revision      int NOT NULL DEFAULT 0,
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

-- the channel timeline read: newest-first within a channel, live rows only
CREATE INDEX message_channel_time_idx
  ON message (channel_id, created_at DESC) WHERE deleted_at IS NULL;
-- thread expansion
CREATE INDEX message_thread_idx ON message (thread_ts, created_at)
  WHERE thread_ts IS NOT NULL;
-- brief assembly: decisions per node, cheap
CREATE INDEX message_decision_idx ON message (channel_id, decided_at DESC)
  WHERE is_decision AND deleted_at IS NULL;
-- server-side message search (§6)
CREATE INDEX message_tsv_idx ON message USING gin (search_tsv);
CREATE INDEX message_trgm_idx ON message
  USING gin (jsonb_block_text(body) gin_trgm_ops);

CREATE TABLE message_reference (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  message_id     uuid NOT NULL REFERENCES message(id) ON DELETE CASCADE,
  src_channel_id uuid NOT NULL REFERENCES node(id) ON DELETE CASCADE,
  ref_node_id    uuid NOT NULL REFERENCES node(id) ON DELETE CASCADE,
  author_id      uuid NOT NULL REFERENCES principal(id),
  created_at     timestamptz NOT NULL DEFAULT now()
);
-- attention cards for a node: "who mentioned me, newest first"
CREATE INDEX msgref_target_idx ON message_reference (ref_node_id, created_at DESC);
-- outgoing chips when rendering a message batch
CREATE INDEX msgref_message_idx ON message_reference (message_id);
CREATE UNIQUE INDEX msgref_unique ON message_reference (message_id, ref_node_id);

CREATE TABLE reaction (
  message_id   uuid NOT NULL REFERENCES message(id) ON DELETE CASCADE,
  principal_id uuid NOT NULL REFERENCES principal(id) ON DELETE CASCADE,
  emoji        text NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (message_id, principal_id, emoji)
);
CREATE INDEX reaction_message_idx ON reaction (message_id);

CREATE TABLE read_state (
  principal_id         uuid NOT NULL REFERENCES principal(id) ON DELETE CASCADE,
  channel_id           uuid NOT NULL REFERENCES node(id) ON DELETE CASCADE,
  last_read_at         timestamptz NOT NULL,
  last_read_message_id uuid REFERENCES message(id) ON DELETE SET NULL,
  PRIMARY KEY (principal_id, channel_id)
);
```

`jsonb_block_text(body)` is an immutable SQL function that flattens the block array to searchable plain text. Keeping it a function means new block types opt into search by extending one definition rather than by a migration of every stored row.

## 6. Search architecture

Search is a primary interaction, not a filter box. The bar is Everything (voidtools): results update within a frame of the keystroke, and the query language is powerful enough that you stop thinking about it and start typing regex. Nothing about a task tracker justifies a spinner between "G" and "Ga".

### 6.1 Search is a module

Search lives behind one interface. Nothing outside `@lattice/search` issues raw SQL text queries, and no route handler builds a `to_tsquery` string. This is enforceable in review because the surface is small:

```ts
export interface SearchProvider {
  readonly id: string;                    // "nodes-client" | "messages-pg" | ...
  readonly kinds: ReadonlySet<ResultKind>; // what this provider can return

  index(docs: AsyncIterable<SearchDoc>): Promise<void>;
  upsert(docs: SearchDoc[]): Promise<void>;
  delete(ids: string[]): Promise<void>;

  query(q: Query, opts: QueryOptions): AsyncIterable<ResultBatch>;
}

export type Query =
  | { op: "and"; terms: Query[] }
  | { op: "or";  terms: Query[] }
  | { op: "not"; term: Query }
  | { op: "substr"; value: string; ci: boolean }
  | { op: "phrase"; value: string }
  | { op: "regex"; source: string; flags: string }
  | { op: "glob"; field: "path"; pattern: string }
  | { op: "field"; field: FieldName; cmp: Cmp; value: string };

export interface ResultBatch {
  providerId: string;
  results: SearchResult[];   // { kind, id, path, title, score, highlights }
  exhausted: boolean;
}
```

One parser produces the `Query` AST from user text. Every provider consumes the same AST. A provider that cannot express a clause (Postgres FTS and true JS `RegExp` are not the same language) declares it and the merge layer either post-filters that provider's candidates or marks the clause unsupported in the UI rather than silently returning wrong results.

`query` returns an async iterable of batches, not a promise of an array. Progressive results are the mechanism that makes hybrid search feel instant.

### 6.2 Hybrid by dataset size

This is the load-bearing decision, and it comes from a boring observation: **the two corpora differ by orders of magnitude, so they should not share an engine.**

**Nodes ship to the client.** A studio-scale tree is thousands of nodes. Path, title, facets, state, assignee, and edge degree for 5,000 nodes is well under a megabyte on the wire and trivially small in memory. So the client holds the entire node corpus and searches it locally: a linear scan with an early-exit substring matcher over a prebuilt lowercase path/title array, plus a trigram prefilter once the corpus grows enough to care. At these sizes a naive scan is sub-millisecond, which is how you get results that redraw before the next frame. It also gives us **real JavaScript `RegExp`** for free, including lookarounds and backreferences, with none of the escaping and dialect mismatch of pushing regex into Postgres.

**Messages stay on the server.** Message volume grows without bound and is the one corpus that will not fit the client. Messages are searched with Postgres `tsvector` for word queries and `pg_trgm` for substring and fuzzy, streamed back over the existing WebSocket connection in batches.

The UI merges both into one result list. Node hits appear immediately with zero network involvement; message hits stream in underneath and fill the same list progressively. The perceived latency of the whole search is the latency of the local part, which is zero.

### 6.3 Snapshot sync

The client node index is a synced snapshot, not a cache with a TTL.

1. On connect, fetch the snapshot: a compact columnar payload plus a `version` (the `event.seq` it was built at).
2. Subscribe to the event log over the same WebSocket. Every node create/rename/move/facet-change/state-change emits a delta carrying its sequence number.
3. Apply deltas in order. A gap in sequence numbers, or a version older than the server's retention floor, triggers a full re-fetch. That is the entire reconciliation story.

Because paths are mutable and identity is not, deltas key on node UUID and carry the new path; alias rows ride along so a search for the old path still finds the node with a "renamed" annotation. The snapshot is also the source for the node picker, the `#`-autocomplete, and breadcrumb rendering, so it earns its keep well beyond search.

### 6.4 Query language

This is the canonical query syntax. It is used by the search box, by lens definitions (§4), by `GET /search` (§7.2), and by the MCP `search` tool (§8.2).

Default semantics are **literal substring, case-insensitive, and not word-tokenized**. Typing `inven` matches `Inventory`. This is the single most important compatibility with Everything and the thing that stemmed-tokenizer search always gets wrong. Space means AND. `|` means OR. `-` negates. Quotes make a phrase. `/.../` is regex. `*` and `**` glob path segments (`*` within a segment, `**` across segments). Field filters are `path:`, `facet:k=v`, `state:`, `kind:`, `assignee:`, `in:`, `from:`, `after:`, `is:`, and `has:`.

| Query | Matches |
|---|---|
| `inven ui` | Nodes/messages containing both substrings, in any order, anywhere |
| `"drop shadow"` | The exact phrase, spaces included |
| `path:Game.Inventory.**` | Everything in the Inventory subtree, at any depth |
| `path:Game.*.UI` | UI nodes exactly one level under any direct child of Game |
| `facet:discipline=art is:open` | Open art work anywhere in the tree (`is:open` = not `done`, not `dropped`) |
| `facet:milestone=vertical-slice -state:done` | Vertical slice scope not yet finished |
| `in:Game.Audio from:nate after:2026-07-01` | Nate's messages in the Audio subtree since July |
| `/\bFX_[A-Z]{2,}_\d{3}\b/` | Asset naming convention hits: `FX_MU_014`, `FX_EXPL_207`, wherever they appear |
| `/CL\s*\d{6,}/ in:Tech.Build` | Perforce changelist references in build discussions |
| `is:blocked has:assignee` | Assigned work that an edge is blocking, i.e. someone is stuck |
| `content/characters/*.fbx` | Literal substring over asset paths pasted into messages |
| `-facet:platform=switch state:active` | Active work that is not Switch-specific |
| `has:decision in:Game.Inventory` | Nodes in the subtree with pinned decisions, for a design recap |

Field filters resolve against structured columns, never against text, so `state:done` is an equality check and not a string match on the word "done".

### 6.5 Ranking

Scoring is a small ordered list of additive signals, in this priority:

1. Exact path **segment** match (`ui` matching the segment `UI` beats `ui` matching inside `Build`)
2. Path **prefix** match on a segment
3. Title substring match, weighted toward earlier position
4. Facet value match
5. Message body match

Then two boosts: **recency** (log decay on last activity) and **open state** (a small constant bump for nodes that are not `done` or `dropped`, since you almost always mean the live one). Nodes outrank messages at equal score, because a node is a destination and a message is a citation.

That is the whole model, and it is deliberately dumb. On a three-person team with a few thousand nodes, an unexplainable ranker is a bug generator: someone types a query, the thing they wanted is fourth, and nobody can say why. Every element of this scheme can be shown in a tooltip ("matched path segment, open, active this week"), which means it can be argued with and fixed. Clever relevance is a problem for corpora where the user cannot see all the candidates. Here, they usually can.

### 6.6 Extension path

Two extensions are pre-planned and both are provider swaps, not rewrites.

**Replacing the message backend.** If Postgres FTS becomes the bottleneck, drop in Tantivy or Meilisearch as a second `SearchProvider` implementing the same `query(Query)` contract. The AST is the contract; the merge layer, the query parser, the UI, and the ranking weights are untouched. Run both providers in parallel behind a flag to compare results before cutting over.

**Semantic search as an additive provider.** Embedding search arrives as a *second* provider whose results **merge into** the list rather than replace it, in a visually distinct band ("related"). The literal search must never get fuzzier. The failure mode of bolting semantics onto a literal engine is that exact queries start returning approximate answers, which destroys the trust that makes people type into the box at all. Keeping it as an independent provider with its own band means a user who wants exact never sees a guess.

### 6.7 M1 subset

M1 ships:

- Client-side node search over the synced snapshot, with substring default, `/regex/`, path globs, and the field filters `path:`, `facet:`, `state:`, `is:`, `has:` against nodes.
- Basic server-side message full-text search via `tsvector`, streamed and merged.

M1 defers: `pg_trgm` fuzzy matching on messages, the recency and open-state boosts (M1 orders by the static signal list only), the semantic provider, and highlight snippets in message results. The `SearchProvider` interface and the AST land in M1 at full shape, because retrofitting an abstraction after two call sites have grown around raw queries is the expensive version of this work.

## 7. API surface

### 7.1 The architectural rule

There is exactly one place domain logic lives: the service layer. It owns validation, permission checks, path resolution, event emission, and every write to Postgres. HTTP, WebSocket, MCP, and CLI are adapters. An adapter's job is to parse a request into a service call, call it, and serialize the result.

No logic in the MCP layer, ever. If an MCP tool needs to compute a state rollup or rank actionable work, that computation is a service method with a name, a Zod-typed input, and a test, and the REST API exposes it too. The moment an agent can do something a human can't (or vice versa) because it was implemented in the wrong file, the system has two behaviors to debug instead of one. This rule is the reason the MCP server is cheap to ship on day one: it is a few hundred lines of tool registration over methods that already exist.

Practically: `packages/core` holds the service layer and has no knowledge of Fastify, MCP, or sockets. `apps/server` mounts the HTTP and WebSocket adapters, `apps/mcp` mounts the MCP adapter, `packages/cli` talks to the HTTP API over the wire (not to the service layer directly, so the CLI exercises the same surface a third party would). Full layout in §13.

### 7.2 REST resources

REST/JSON. Zod schemas are the single source of truth for request and response shapes; the OpenAPI document is generated from them at build time, and the TypeScript client for the web app and CLI is generated from that. There is no hand-maintained schema file to drift.

| Method | Path | Notes |
|---|---|---|
| GET | `/nodes/:id/tree?depth=N&facet=…&state=…` | Subtree read, depth-limited, with per-node state rollup |
| GET | `/nodes/:id` | By UUID |
| GET | `/nodes/by-path/:path` | By dot path, e.g. `Game.Inventory.UI` |
| POST | `/nodes` | Create under a parent; auto-creates the channel |
| PATCH | `/nodes/:id` | Title, objective, state, assignee, `ext` fields |
| POST | `/nodes/:id/move` | Reparent and/or rename; writes an alias |
| POST | `/nodes/:id/archive` | Soft archive, subtree-aware |
| GET/PUT/DELETE | `/nodes/:id/facets` | Direct facets; response separates direct from inherited |
| GET/POST/DELETE | `/edges` | Typed edges: `blocks`, `relates-to`, `duplicates`, `implements`, `derived-from`, `references` |
| GET/POST/PATCH/DELETE | `/lenses` | Saved queries |
| GET | `/lenses/:id/evaluate?cursor=…` | Materialized result set |
| GET | `/channels/:id/messages?cursor=…&limit=…` | Channel id == node id |
| POST | `/channels/:id/messages` | Post, with blocks and references |
| PATCH | `/messages/:id`, `POST /messages/:id/reactions` | Edit, react |
| GET | `/messages/:id/references` | Nodes, edges, and messages this message points at |
| GET | `/search?q=…&cursor=…` | Query language of §6.4 |
| GET/POST | `/principals`, `/principals/:id/tokens` | Humans and agents, scoped tokens |
| GET | `/events?cursor=…&scope=…` | Cursored change feed over the `event` table |
| GET/POST/DELETE | `/integrations`, `/webhooks` | Plugin-provided providers and outbound hooks |

Everything list-shaped is cursor-paginated with opaque cursors. No offset pagination anywhere; the event feed and the channel feed have to be resumable, and having two pagination styles is a bug factory.

### 7.3 Addressing

Every node is addressable two ways: by immutable UUID (`/nodes/9f3c…`) and by mutable path (`/nodes/by-path/Game.Inventory.UI`). UUID is the identity the database and edges use. Path is the identity humans and agents type.

Moves and renames write an alias row (§2). A request against a stale path returns `308 Permanent Redirect` to the canonical path, with the node's UUID in the body and in a `Lattice-Node-Id` header. Clients that follow redirects keep working; clients that don't get an actionable error. Aliases never expire — an agent holding a six-month-old path in a standing instruction should not silently fail, it should land on the right node.

### 7.4 Realtime

One WebSocket endpoint, `/ws`. A client authenticates, then sends subscription frames: subscribe to a node, a subtree, a lens, or a principal (everything assigned to or mentioning me). The server pushes events matching any active subscription.

The event payloads on the socket are byte-for-byte the same shapes returned by `GET /events`. Every event carries a monotonic cursor (`event.seq`). A client that drops the socket reconnects, replays from its last cursor over HTTP, and resubscribes. There is no separate "sync" protocol and no reconciliation logic, because there is only one event vocabulary. This matters more for agents than for the web client: an agent that wakes up hourly is just a client that has been disconnected for an hour.

All writes accept an `Idempotency-Key` header (and an `idempotency_key` field on MCP tool calls). The service layer stores key → result for 24 hours. Retrying agents and flaky mobile connections both need this, and retrofitting it later means auditing every write path.

### 7.5 Auth

Humans authenticate into cookie sessions through the web client. Agents and the CLI use scoped API tokens. A scope is a path prefix plus a capability set, for example `{ prefix: "Game.Inventory", caps: ["read", "write", "post", "assign"] }`. Capabilities are coarse on purpose: `read`, `write`, `post`, `assign`, `admin`. Because there is one principal model (§1), an agent's reach is defined by the same mechanism that defines a contractor's.

Permissions stay deliberately thin. Everyone can read everything. There are three people and some contractors; a permission model that hides parts of the tree from teammates would cost more in confusion than it could possibly protect. Write scopes exist mainly to constrain agents, not people. Say it in the code comments too: the access control system's job is to stop an agent from reorganizing the art pipeline when it was asked to fix an inventory bug, not to stop a colleague from reading a design doc. Contractors get a token scoped to their subtree for writes and full read, which is the only place the scope check meaningfully applies to a human. (See §14 on whether that holds.)

### 7.6 Devices

"Works from a variety of devices from day one" is satisfied by being API-first, shipping a responsive web client that is usable on a phone, and shipping a small CLI. No native apps, no React Native, no separate mobile backend. A studio of three does not have the surface area to maintain a second client, and the phone use case is reading a channel and replying, which a responsive PWA handles.

## 8. MCP surface

### 8.1 Posture

The MCP server ships day one, lives in the same repo, and runs over the same service layer as HTTP (§7.1). It authenticates as an agent principal using a scoped API token.

The design principle that drives everything below: **an agent must be able to orient on a node in two or three calls.** The failure mode to avoid is the one every file-based project tracker has, where an agent burns thousands of tokens grepping directories to reconstruct what a human sees in one glance. The tools therefore return shaped, summarized data — rollups, digests, counts, top-N — never raw dumps. If a tool's natural response is "here are 400 messages," the tool is wrong.

### 8.2 Tools

| Tool | Arguments | Returns |
|---|---|---|
| `tree` | `root` (path or id), `depth`, `facet?`, `state?` | Subtree outline: path, title, state, assignee, child count, state rollup per node |
| `node_brief` | `node`, `activity_limit?` | The orienting call. See §8.4 |
| `node_get` | `node` | Full node record including `ext` fields |
| `node_create` | `parent`, `title`, `objective?`, `kind?`, `facets?` | Created node, with its channel id |
| `node_update` | `node`, `patch` | Updated node |
| `node_move` | `node`, `new_parent?`, `new_name?` | Proposal unless human-confirmed (§8.5) |
| `link` | `from`, `to`, `type` | Created edge |
| `facet_set` | `node`, `key`, `value` | Validated against the facet vocabulary |
| `search` | `q`, `cursor?`, `limit?` | Query language of §6.4 |
| `channel_read` | `node`, `cursor?`, `limit?`, `mode: "messages" \| "summary"` | Paged messages, or a rolled-up digest |
| `channel_post` | `node`, `text`, `blocks?`, `references?` | Posted message, marked as agent-authored |
| `assign` | `node`, `principal` | Updated assignment |
| `lens_eval` | `lens` (id or inline query), `cursor?` | Result set as node summaries |
| `lens_create` | `name`, `query`, `parent?` | Lens node with its own channel |
| `whats_next` | `principal`, `facet?`, `limit?` | Ranked actionable work, blocked items excluded with reasons |
| `changelog` | `cursor`, `scope?` | Events since cursor, same shapes as `/events` |

`whats_next` deserves a note. It is the tool that makes an agent useful without a human writing a prompt every morning: given a principal, it returns work that is unblocked (no inbound unsatisfied `blocks` edge), in scope, and ranked by milestone facet, explicit priority, and staleness. It is a service method, so the web client's "up next" panel is the same query.

### 8.3 Resources

Tools are for actions and queries. MCP resources are for stable documents an agent should read once and cache:

- `lattice://taxonomy` — the facet registry: every key, its allowed values, its description, and whether it is inherited.
- `lattice://node/Game.Inventory.UI` — the node brief, addressable as a resource so an agent can pull it into context without a tool round-trip.
- `lattice://query-reference` — the query language of §6.4, so an agent writes `facet:discipline=art path:Game.Inventory.*` instead of guessing.

The registry-as-resource matters more than it looks. Without it, agents invent facet values: `discipline:artwork`, `discipline:Art`, `discipline:2d-art`. Every invented value is a permanent hole in every query anyone writes afterward. Publishing the vocabulary as a resource, and having `facet_set` reject unregistered values with the list of valid ones, means the taxonomy stays a taxonomy. Adding a new value is a deliberate act (a write to `facet_value`, which a plugin or a human can do), not a typo.

### 8.4 `node_brief` shape

One call, everything needed to act on a node:

```json
{
  "id": "9f3c1e2a-...",
  "path": "Game.Inventory.UI",
  "title": "Inventory UI",
  "kind": "task",
  "state": "active",
  "progress": 60,
  "assignee": { "id": "p_02", "name": "Dana", "kind": "human" },
  "objective": "Grid inventory with drag-drop, controller nav, and switch-safe text sizes.",
  "facets": {
    "direct":    { "system": "ui", "milestone": "vertical-slice" },
    "inherited": { "discipline": "art", "platform": "switch" }
  },
  "children": {
    "count": 7,
    "by_state": { "done": 3, "active": 2, "idea": 1, "blocked": 1 },
    "notable": [
      { "path": "Game.Inventory.UI.DragDrop", "state": "blocked", "assignee": "Dana" },
      { "path": "Game.Inventory.UI.ControllerNav", "state": "active", "assignee": "agent:inv-pm" }
    ]
  },
  "blockers": [
    { "edge": "blocks", "from": "Game.Input.Rebinding", "state": "active",
      "note": "controller nav needs final action map" }
  ],
  "pinned_decisions": [
    { "message_id": "m_8812", "at": "2026-07-14T09:12:00Z",
      "text": "Grid is 6x4 fixed. No scrolling inventory for VS." }
  ],
  "activity": {
    "messages_7d": 23,
    "last_message_at": "2026-08-09T16:40:00Z",
    "digest": "Dana landed grid layout; open question on controller focus order; art asked for 8px padding bump."
  },
  "cursor": "evt_00019f2c"
}
```

Under a kilobyte, and an agent that reads it knows the objective, who owns it, what is stuck and why, what has already been decided (so it does not relitigate), and where the conversation is. The trailing `cursor` lets the agent call `changelog` later instead of re-reading the brief.

### 8.5 Agents as PM

The pattern the tool is built for: an agent principal is assigned as owner of a subtree, say `Game.Inventory.*`. It gets a token scoped to that prefix. It gets a **standing instruction node** — a real node in the tree, conventionally `Game.Inventory._pm`, whose `objective` holds its charter and whose channel holds the running conversation with the humans about how it should behave. The charter is editable by anyone, versioned by the event log, and readable by the agent through the same tools it uses for everything else. There is no separate prompt configuration screen.

The agent posts into channels as itself. Its messages carry its principal id and are visually marked in the client, so nobody mistakes an agent's summary for a teammate's commitment. Every action it takes — a state change, a facet set, an assignment — is an event in the log attributed to that principal, which means "what did the inventory PM do this week" is a `changelog` query, not a forensics exercise.

One guardrail on day one, and only one. Destructive operations — archive, move subtree, bulk state change across more than a handful of nodes — return a **proposal** when called by an agent principal: a persisted object describing the exact operation, posted into the relevant channel, with an id. A human confirms it in the client or CLI and the service layer executes it. Everything else an agent does lands immediately.

This is the right amount of ceremony for three people. A full approval workflow, with roles and queues and delegation, would mean every routine state change waits on a human, which destroys the reason to have the agent. Zero ceremony means an agent that misreads its charter can silently reorganize a hierarchy that three people have in their heads. Gating only the operations that are hard to notice and annoying to undo puts the friction exactly where the risk is.

### 8.6 M1 subset

`tree`, `node_get`, `node_create`, `channel_read`, `channel_post`, `search`. That is enough for an agent to explore the tree, file work, read a discussion, and reply. `node_brief`, `whats_next`, and the mutation tools follow; they are worth building only once there is real data to shape them against.

## 9. Extensibility

### 9.1 The requirement and the load-bearing idea

People and agents need to add things to chats, channels, and task objectives: a Perforce changelist that renders as a card, an asset review node kind with a thumbnail and an approver, a checklist item that is really a build status, a `/playtest` slash command.

The load-bearing idea: **everything a plugin adds is data-modelled.** Custom fields are `ext` JSONB validated against a JSON Schema registered at boot (§2). Facet values live in `facet_value`. Block types are registered with an id and stored as structured blocks in the message record (§5.2). Node kinds are `node_kind` rows. Nothing a plugin contributes is a special case in a query.

The consequence is the point. Because a Perforce changelist block is a registered block type with typed fields, search indexes it, the REST API returns it, and `node_brief` includes it — without the plugin touching the search module, the HTTP layer, or the MCP server. A plugin that had to register itself with each consumer would rot the first time a consumer changed. A plugin that only writes validated data into the existing model cannot.

### 9.2 Extension points

| Point | Contract |
|---|---|
| Node kinds | Register an id, a JSON Schema for `ext`, and optional default facets; instances store fields in validated JSONB |
| Facet vocabularies | Register keys, allowed values, inheritance behavior; feeds `lattice://taxonomy` and `facet_set` validation |
| Message block types | Register an id plus a payload schema, and a client renderer component keyed to that id |
| Objective/checklist item types | Register an item kind with a payload schema and a completion predicate evaluated server-side |
| Slash commands | Register a name, an argument schema, and a handler that receives the invoking principal and channel |
| Event subscribers | Subscribe to typed events on the in-process bus; handlers are async and run after commit |
| Scheduled jobs | Register a cron expression and a handler running as a named principal |
| MCP tool extensions | Register a tool name, Zod schema, and handler; appears in the MCP server automatically |
| Integration providers | Register an outbound/inbound provider with credential config and a webhook route |

Git and Perforce ship as plugins built on exactly these points, with no privileged access. That is the proof the mechanism is real rather than aspirational: if the first-party integrations needed a back door, so would everyone else's.

### 9.3 Loading model

v1 loads plugins as in-process TypeScript modules listed in a manifest read at boot. No sandbox, no isolate, no permission prompts. Plugin code is trusted code, reviewed in the same repo or installed deliberately by the same three people who run the server.

Do not build a sandbox in v1. Sandboxing exists to protect a host from code it did not vet, and there is no such code here. The cost is a serialization boundary, a capability API, and a debugging experience where stack traces stop at the wall.

The second tier covers everything external or untrusted: webhook/HTTP plugins. An external service registers as an integration provider, receives signed event deliveries, and calls back through the ordinary REST API with a scoped token. Anything a third party writes goes here. An HTTP boundary is a sandbox that already exists and that nobody has to maintain.

### 9.4 Sketch

```ts
// plugins/perforce/manifest.ts
export const manifest: PluginManifest = {
  id: "perforce",
  name: "Perforce",
  coreApiVersion: "^1.0.0",
  migrations: "./migrations",   // owns p4_change, p4_config
};

// plugins/perforce/index.ts
export default function register(p: PluginContext) {
  p.blockTypes.register({
    id: "perforce.changelist",
    schema: z.object({
      cl: z.number().int(),
      author: z.string(),
      description: z.string(),
      files: z.array(z.object({ depotPath: z.string(), action: z.string() })).max(50),
    }),
    // Client renderer resolved by id from the plugin's client entrypoint.
    renderer: "PerforceChangelistCard",
    searchText: (b) => `${b.cl} ${b.author} ${b.description}`,
  });

  p.facets.registerVocabulary({
    key: "vcs",
    values: ["perforce", "git"],
    inherited: true,
  });

  p.events.on("integration.perforce.checkin", async (evt, svc) => {
    const nodes = parseNodeRefs(evt.description);        // "#Game.Inventory.UI"
    for (const ref of nodes) {
      const node = await svc.nodes.resolve(ref);
      if (!node) continue;
      await svc.channels.post({
        channelId: node.id,
        principalId: p.principalId,                       // plugin's own principal
        blocks: [{ type: "perforce.changelist", payload: toBlock(evt) }],
      });
    }
  });

  p.mcp.registerTool({
    name: "perforce_changes_for_node",
    input: z.object({ node: z.string(), limit: z.number().default(10) }),
    handler: async ({ node, limit }, svc) => svc.plugins.perforce.recentFor(node, limit),
  });
}
```

Note what the plugin does not do. It does not touch the search module (it supplies `searchText` and the indexer picks it up), does not register an HTTP route to display the card (the block is returned by the normal messages endpoint), and does not modify the MCP server (it hands over a tool definition). It posts as its own principal, so its messages are attributed and marked like any other non-human actor.

### 9.5 Versioning

Every plugin declares `coreApiVersion` as a semver range against the plugin API, which is versioned independently of the product. At boot, an incompatible plugin fails loudly and is skipped; it does not half-load. Plugin-owned tables live in the plugin's own migration directory and run under a plugin-prefixed schema, so uninstalling is a real operation rather than a hunt through the main schema. The core never migrates plugin data, and plugins never migrate core tables.

## 10. Stack

TypeScript end to end. One language across the database schema, the domain services, the HTTP API, the MCP server, the CLI, and the web client. For a three-person team that is also shipping a game, the cost of context-switching between languages is larger than any performance win a second runtime would buy.

**Postgres 16** is the whole persistence tier. `ltree` stores node paths and answers subtree and ancestor queries natively (§2). `tsvector` plus `pg_trgm` cover message full-text search and fuzzy matching (§6.2). `JSONB` holds plugin-contributed fields, validated on write against registered JSON Schemas (§9.1). `LISTEN/NOTIFY` fans out realtime events to connected WebSocket clients without a broker, referencing the append-only `event` table. One database to back up, tune, and reason about.

**Node 22 + Fastify.** Fastify because it is fast enough to be boring, has first-class schema-driven serialization, and its plugin/decorator model maps cleanly onto the thin-adapter rule (§7.1). Node 22 is current LTS with stable `node:test`, native fetch, and good ESM ergonomics.

**Drizzle ORM.** SQL-first rather than object-graph-first. Nodes-with-ltree and hybrid search queries want real SQL, and Drizzle lets us drop to raw SQL for a single query without abandoning the type layer for the other ninety. Its migration story is plain SQL files we can read and edit.

**Zod** for the request/response schemas that generate the OpenAPI spec and the typed client (§7.2), shared verbatim between server and client.

**React + Vite + TanStack Query + Tailwind.** The tree view is virtualized because a studio tree reaches thousands of nodes and the node corpus is synced to the client anyway (§6.2). TanStack Query owns server cache, invalidation, and optimistic updates so we are not writing a state machine per screen.

**pnpm monorepo.** Workspace protocol dependencies, strict node_modules, one install, one lockfile.

**Auth**: email magic link for humans (no password reset flow to build, no credential storage to secure), scoped API tokens for agents and CLI (§7.5).

**Deploy**: a single container plus managed Postgres, on Fly.io, Render, or a Hetzner box. One environment. Backups are managed or Litestream. S3-compatible object storage for attachments, presigned upload and download so bytes never transit the app server.

### The three load-bearing choices

1. **Postgres does paths, search, and realtime.** There is no second datastore to run. No Redis for pub/sub, no Elasticsearch for text, no graph database for edges. A three-person team can operate exactly one stateful system well. This is the choice that most directly buys us the ability to ignore ops for long stretches.
2. **TypeScript shared types from the database to the MCP tool definitions to the UI.** A column change breaks the build in the MCP server and the web client on the same `pnpm build`. This is what makes the plugin promise credible: register a JSON Schema and a facet vocabulary, and search, API, and MCP pick it up without hand-written glue in three places.
3. **One service layer with thin adapters** (§7.1). Every capability is reachable by an agent the moment it is reachable by a human, because there is no second implementation to forget.

### Cheap to change later

The web framework is a client of a typed SDK, so swapping React for something else is an app rewrite, not a system rewrite. Tailwind is styling and nothing else depends on it. Fastify is one adapter file's worth of coupling. The `SearchProvider` interface exists precisely so a hosted vector index or an Elasticsearch cluster can be dropped in behind it later without touching call sites (§6.6). The hosting target is a container; moving between Fly, Render, and a rented box is a deployment config change. Drizzle is the stickiest of the "cheap" list, but because queries are already SQL-shaped, the migration path is mechanical.

### What we are deliberately not doing

No microservices; this is one process and will stay one process until a single machine is genuinely the constraint. No Kubernetes; a container and a managed database is the entire operational surface, and adding an orchestrator to a three-person studio is a second job. No Elasticsearch on day one; Postgres full-text plus trigram covers message search at studio scale, and the `SearchProvider` seam is the insurance policy. No multi-tenancy; there is one studio, one tree, and every row we do not tag with a tenant id is a join we do not write. No RBAC matrix; a small number of hardcoded roles plus token scopes, and we revisit only when someone is actually blocked. No native mobile apps; a responsive web client. And no event-sourcing purity; the `event` table is an append-only audit and realtime feed, not the system of record.

## 11. Integrations

### Git and Perforce

This is the near-term integration requirement: the studio wants asset work and checkins visible against the tasks they belong to. Both ship as plugins over the extension points in §9.2.

**Linkage, primary: explicit references.** Commit messages and changelist descriptions may name nodes, either inline as `#Game.Inventory.UI` or as a trailer line:

```
Fix stack-split rounding on partial pickups

Lattice: Game.Inventory.UI
```

Ingestion parses both forms, resolves the path through `path_alias` (so a reference written before a rename still lands), posts a system-class message into that node's channel, and creates an `implements` edge from the change record to the node. The system message is a real message: it is searchable, it can be replied to in the channel, and it sits in the same timeline as the design discussion.

**Linkage, secondary: path-mapping rules.** Artists will not tag anything, ever, and building a design that depends on them doing so is building a design that fails. So depot and repo path globs map to nodes and facets:

```
//depot/Art/UI/...        -> facet discipline=art, node Game.**.UI
//depot/Art/Characters/... -> facet discipline=art, node Game.Characters
refs/heads/*:Source/Inventory/** -> node Game.Inventory
```

Rules live in a config node inside the tree itself (`Meta.Integrations.Perforce`), stored as validated `ext` JSONB on that node. They are editable in-product by whoever notices the mapping is wrong, they version like anything else, and discussion about a rule happens in the rule's own channel.

**Fallback ordering** is strict and worth stating plainly: an explicit reference wins outright; if there is none, path rules apply and a change may attach to several nodes if it touches several mapped trees; if neither produces a match, the change lands in an unattributed bucket node (`Meta.Unattributed.Changes`). The bucket is the important part. Unmatched work is visible and triageable rather than silently discarded, and a persistently full bucket is the signal that the rules need editing.

**Transport.** Git arrives by provider webhook (GitHub or GitLab) for hosted repos, or a `post-receive` hook posting to the API for self-hosted. Perforce arrives by a `change-commit` trigger that posts the changelist to the API. Some studios cannot or will not install server triggers, so a polling fallback runs `p4 changes -l -s submitted` from a stored high-water counter and ingests anything new. Recommend the trigger, since it is immediate and cheap. Keep the poller, because it is trivially reliable, needs no server-side cooperation, and doubles as the backfill mechanism when the trigger was down. (See §14: which of these is actually available.)

**The `change` record.** One plugin-owned model covers both VCSes:

- `vcs` (`git` | `p4`), `repo_or_depot`, `revision_or_changelist`, `author_id`, `author_raw`, `description`, `timestamp`
- `files_summary`: counts by top-level path segment and by extension, plus the first N paths, stored inline
- full file list fetched lazily from the provider or the depot on demand

Changelists routinely touch thousands of assets. Storing every path inline turns the change table into the largest thing in the database and makes the per-node "Changes" view slow for no benefit, since nobody reads a two-thousand-line file list by default. Each node gets a Changes view listing changes attached directly plus, optionally, those attached to descendants.

**Author mapping.** A configurable table maps `p4 user` names and git author emails to principals. Unmapped authors are surfaced in an admin list with a one-click "map to principal" action, and their changes still ingest with `author_raw` populated. Silently dropping a contractor's checkins because nobody added their email is the failure mode to avoid; contractors are exactly the people whose identities will not be pre-registered.

With this in place a node's channel holds the design discussion, the decision that ended it, and the commits and changelists that implemented it, in one scrollback. "Which task was CL 48213 for" and "what work touched `//depot/Art/UI/Inventory`" are both single queries in the language of §6.4.

### Engines (UE5, Godot) — later, not near-term

An editor plugin reads the tree over the API and shows the node or nodes attached to the currently open asset, resolved through the same path-mapping rules the VCS integration uses. From the editor panel you can read the channel, post a message, and change node state without leaving the engine. Godot ships as a GDExtension or an `EditorPlugin`; UE5 ships as an editor module. Both are thin HTTP clients over the public API with no privileged access, which is only possible because the API is the product rather than a layer bolted onto the web app. Explicitly deferred until the core is stable and the path rules have been proven by the VCS integration.

### Flag: "lore"

The requirement listed "Git/lore/perforce". Git and Perforce are unambiguous; "lore" is not a tool we recognize in this context. It may be a narrative or wiki tool used in-studio, a typo, or an internal name. This is an open question (§14) and we should not design against a guess. Noting the likely shape of the answer: if "lore" is a narrative or worldbuilding database, the natural fit is a plugin providing a `lore-entry` node kind (validated `ext` fields, its own facet vocabulary) plus an integration provider syncing from the external source, not a core concept. Nothing about that is blocked by M1.

## 12. Milestone 1 build plan

**Scope statement.** M1 is the hierarchy plus auto-created channels, persisted, usable by both a human and an agent.

In scope:

- Node tree: create, rename, move, archive; ltree paths, immutable UUIDs, aliases on move and rename
- Channel auto-created in the same transaction as its node, channel id equal to node id
- Messages: post, read, paginate, plus `#Node.Path` references resolved on write
- HTTP API with generated OpenAPI and a typed SDK
- Realtime: append-only `event` table, `LISTEN/NOTIFY`, WebSocket fanout
- Web client: virtualized tree, node page, channel with posting
- Search: client-side node search (regex plus field filters) behind the `SearchProvider` interface, server-side message FTS
- MCP server with the tool set of §8.6
- Auth: magic link for humans, scoped tokens for agents

**Explicitly out of M1**, with reasons where they are not obvious:

- Lenses — the `lens` table and materialization strategy should be chosen after seeing real trees
- Edges beyond a basic `relates-to` — the `edge` table lands in M1, but the typed overlay graph earns its complexity once integrations produce edges; one link kind is enough to prove the join table
- Facet inheritance — the facet tables land in M1 schema, the resolution trigger and UI do not
- Plugins — the plugin API should be extracted from two real integrations, not invented ahead of them
- Git and Perforce — first consumer of the plugin API, therefore after it
- Agents-as-PM behaviors — MCP transport ships in M1; opinions about what agents should autonomously do do not
- Semantic search — the provider interface is the whole point; a second provider is not needed to validate it
- Attachments, reactions, threads — chat affordances that add storage, moderation, and UI surface without testing the core hypothesis

**Workstreams**, ordered so something is usable early.

1. **Repo, schema, migrations.** pnpm workspace, `packages/db` with Drizzle schema for `principal`, `node_kind`, `node`, `path_alias`, `message`, `message_reference`, `event`, and tokens. *Done when:* migrations apply to an empty Postgres and roll back cleanly in CI, and a seed script produces a three-level tree with channels.
2. **Core domain service.** `packages/core`: create, move, rename, archive; channel created in the same transaction as the node; subtree path rewrite on move; alias rows written for every old path. *Done when:* a test moves a node with fifty descendants and every descendant path is rewritten, every old path resolves through an alias to the same UUID, and an induced failure mid-move leaves zero nodes without channels.
3. **HTTP API, OpenAPI, typed SDK.** Fastify adapters over core, Zod request/response schemas, generated spec, `packages/sdk` derived from the same Zod types. *Done when:* the spec is generated in CI and a spec-vs-implementation drift check fails the build, and the SDK can drive every M1 operation from a script.
4. **Realtime.** `event` rows written in the same transaction as domain writes, `NOTIFY` on commit, WebSocket subscription per node subtree. *Done when:* two browser sessions on the same node see each other's messages and a rename propagate without reload, and a client that disconnects and reconnects replays missed events by `seq`.
5. **Web client.** Virtualized tree with keyboard navigation, node page, channel pane with posting and `#Node.Path` autocomplete rendering as live chips. *Done when:* the full M1 loop (create a node, navigate to it, post, follow a `#reference` to another node) is doable with no API calls by hand.
6. **Search.** Node corpus synced to the client behind `SearchProvider`, real regex plus field filters; server-side message search over `tsvector`. *Done when:* a regex query over a several-thousand-node corpus returns in the client without a server round trip, and a message search returns ranked results with the matched fragment highlighted.
7. **MCP server.** Tools `tree`, `node_get`, `node_create`, `channel_read`, `channel_post`, `search`, over the same service layer, as an agent principal with a scoped token. *Done when:* an agent with only a scoped token finds a node by search and posts to its channel in two tool calls, and its message renders in the web client with the agent shown as author.
8. **Dogfood.** Seed the studio's real tree, run actual project coordination in `Meta.*`. *Done when:* the team is using it for real work and the tool's own development is tracked in it.

Relative weight, since it is uneven: workstream 2 carries the most risk; 5 has the largest surface area and the lowest risk; 1, 3, and 7 are small.

**Milestone 1 is done when:**

1. Creating `Game.Inventory.UI` in the web app creates its channel in the same transaction, and an agent can find and post to it over MCP in two calls.
2. Renaming `Game.Inventory` rewrites every descendant path, and every pre-rename path and every `#reference` written against it still resolves.
3. A message posted in one browser appears in another within a second, with no polling.
4. A regex node search over the real studio tree returns instantly with no server round trip.
5. A message search finds a phrase posted a thousand messages ago, ranked and highlighted.
6. The OpenAPI spec is generated from the same Zod schemas the server validates with, and CI fails on drift.
7. A contractor can be invited by magic link and be productive without an account-setup conversation.
8. The team has run at least one real production decision through `Meta.*` and not fallen back to Slack for it.

**Risks and watch-items.**

- **ltree path rewrite correctness on move.** A partial rewrite corrupts the tree silently. Mitigation: rewrites happen in one transaction inside core, never from a transport adapter; property-based tests generate random trees and random move sequences and assert that every node's stored path matches its parent chain and that no path is orphaned; a periodic consistency check runs against production data.
- **Client snapshot sync drift.** The client-side node corpus is a cache and caches go stale. Mitigation: every snapshot carries the `event.seq` it was built at; the client resumes the event stream from that number and falls back to a full refetch if the server has compacted past it. Cheap and it fails loudly rather than serving wrong results.
- **Message table growth.** Chat volume dwarfs node volume and will dominate the database. Mitigation: index and partition assumptions decided in the M1 schema rather than retrofitted; `message` range-partitioned by `created_at` from the start; the FTS index maintained on a generated column so it cannot fall out of sync.
- **Plugin API churn before there are plugins.** Designing an extension API with zero consumers produces an API that fits nothing. Mitigation: M1 ships no plugin API at all. The JSONB and JSON Schema mechanism goes into the schema so the shape is reserved, and the actual API is extracted from the Git and Perforce integrations once they are written against internal calls.

## 13. Suggested repo layout

```
lattice/
├── apps/
│   ├── web/              # React + Vite client; talks only to packages/sdk
│   ├── server/           # Fastify: HTTP adapters, WebSocket, auth, mounts mcp
│   └── mcp/              # MCP server; thin tool adapters over packages/core
├── packages/
│   ├── core/             # Domain services. No HTTP, no MCP, no Fastify imports.
│   ├── db/               # Drizzle schema, migrations, seed scripts
│   ├── schema/           # Zod types shared server/client; source of the OpenAPI spec
│   ├── search/           # SearchProvider interface + client-corpus and pg providers
│   ├── sdk/              # Typed HTTP client used by web, cli, and integrations
│   └── cli/              # Scoped-token CLI; another thin adapter over the SDK
├── plugins/
│   ├── git/              # Ships post-M1; webhook ingest + path rules
│   └── perforce/         # Ships post-M1; trigger + polling ingest
└── pnpm-workspace.yaml
```

`apps/mcp` may instead live at `packages/mcp` and be mounted by `apps/server` so there is one process to deploy. That is a packaging decision, not an architectural one; either way the MCP tools call `packages/core` directly and never loop back through HTTP.

The rule that matters: **`packages/core` imports no transport.** No Fastify, no MCP SDK, no request or response objects, no WebSocket. It takes a principal and plain arguments and returns plain data. This is enforced by a dependency-boundary lint rule in CI, not by discipline, because discipline erodes under deadline. When core cannot import transport, the only place to put business logic is core, and every adapter is forced to stay a translation layer.

## 14. Open questions for nate

1. **"lore".** The requirement said "Git/lore/perforce". Git and Perforce are clear; "lore" is not — a wiki or narrative database, a typo, or something else? The answer decides whether it is a plugin (§9) or a core concept.
2. **The codename.** "Lattice" is a placeholder. Keep it or rename before the repo exists, since the package namespace, the `lattice://` MCP resource scheme, and the commit trailer all bake it in.
3. **Taxonomy shape.** Does the four-root scheme (`Game` / `Tech` / `Ops` / `Meta`) with discipline as a facet match how you actually think about the work? And is `Meta.*` worth having on day one, or is it dogfooding overhead?
4. **State granularity.** Is `idea` / `active` / `blocked` / `done` / `dropped` the right set, or do you want a per-node-kind state machine — art assets going blockout → first-pass → final → approved, for instance? This is the one decision that is expensive to reverse later.
5. **Perforce access.** Does the studio have server access to install a `change-commit` trigger, or is polling the realistic path? Also: which system is the source of truth for assets today, and roughly how many changelists land per day?
6. **Contractors.** Do they get full read of the whole tree, or is scoped read needed in v1? This decides whether permissions stay as thin as §7.5 proposes.
7. **Milestone 1 boundary.** Is a usable chat inside M1, or is M1 purely tree plus persistence with chat immediately after?
