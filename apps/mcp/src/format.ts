import { messageText, type NodeBrief, type BriefEvent } from '@lattice/core';
import type {
  Event,
  Message,
  Node,
  Proposal,
  StateCategory,
  StateRollup,
  SubtreeNode,
  TokenScope,
} from '@lattice/schema';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';

/**
 * Response shaping.
 *
 * This file is where "an agent must be able to orient in two or three calls" (§8.1) is cashed
 * out. Three rules, applied everywhere:
 *
 *   1. **Omit what is empty.** A zero count, a null field, and an absent list all mean the same
 *      thing to a reader and cost tokens to say three times. `"blockers": []` earns its place
 *      only when its absence would be ambiguous, and it never is: no key means nothing there.
 *   2. **Summarise rather than dump.** An event's payload is eight fields; what a reader needs
 *      is "state todo -> in_progress". The full payload is one `changelog` call away.
 *   3. **Outline where a human would draw a tree.** `tree` returns indented text, not nested
 *      JSON, because the JSON spends half its bytes on braces and field names that repeat on
 *      every node, and no agent has ever needed `sortKey` to decide what to read next.
 *
 * JSON goes out minified. Whitespace in a machine-to-machine payload is tokens spent on nothing.
 */

/** RFC 3339, the same encoding `@lattice/schema`'s wire codecs use. */
function iso(value: Date): string {
  return value.toISOString();
}

/** `event.seq` as a decimal string: a JSON number is a silent precision bug past 2^53. */
function seq(value: bigint): string {
  return value.toString();
}

export function jsonResult(payload: unknown): CallToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(payload) }] };
}

export function textResult(text: string): CallToolResult {
  return { content: [{ type: 'text', text }] };
}

/** Non-zero categories only, plus the total. `{done: 3, active: 2, total: 5}`. */
export function compactRollup(rollup: StateRollup): Record<string, number> | undefined {
  if (rollup.total === 0) return undefined;
  const out: Record<string, number> = {};
  for (const key of ['blocked', 'active', 'open', 'done', 'dropped'] as const) {
    if (rollup[key] > 0) out[key] = rollup[key];
  }
  out.total = rollup.total;
  return out;
}

function rollupPhrase(rollup: StateRollup): string {
  const parts: string[] = [];
  for (const key of ['blocked', 'active', 'open', 'done', 'dropped'] as const) {
    if (rollup[key] > 0) parts.push(`${rollup[key]} ${key}`);
  }
  return parts.join(', ');
}

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------

function str(payload: Record<string, unknown>, key: string): string | undefined {
  const value = payload[key];
  return typeof value === 'string' ? value : undefined;
}

/**
 * One line per event, in the vocabulary of `docs/decisions.md`.
 *
 * Unknown kinds fall through to the kind name rather than to an error: `event.kind` is text in
 * the database precisely so plugins can add kinds, and an adapter that treats an unknown kind as
 * a failure would break the first time one did.
 */
export function summarizeEvent(kind: string, payload: Record<string, unknown>): string {
  switch (kind) {
    case 'node.created':
      return `created ${str(payload, 'path') ?? ''} (${str(payload, 'kind') ?? '?'}, ${str(payload, 'state') ?? '?'})`.trim();
    case 'node.updated': {
      // `renameNode` writes one `field`; `patchNode` writes a `fields` array. Both are
      // `node.updated`, so the summary reads either.
      const fields = Array.isArray(payload.fields)
        ? (payload.fields as unknown[]).map(String)
        : [str(payload, 'field') ?? 'fields'];
      return `${fields.join(', ')} changed`;
    }
    case 'node.moved': {
      const verb = payload.renamed === true && payload.reparented !== true ? 'renamed' : 'moved';
      return `${verb} ${str(payload, 'from_path') ?? '?'} -> ${str(payload, 'to_path') ?? '?'}`;
    }
    case 'node.archived':
      return `archived (${String(payload.archived_count ?? '?')} nodes)`;
    case 'state.changed':
      return `state ${str(payload, 'from') ?? '?'} -> ${str(payload, 'to') ?? '?'}`;
    case 'facet.set':
      return `facet ${str(payload, 'key') ?? '?'}=${str(payload, 'value') ?? '?'}${payload.negated === true ? ' (negated)' : ''}`;
    case 'facet.removed':
      return `facet removed ${str(payload, 'key') ?? '?'}=${str(payload, 'value') ?? '?'}`;
    case 'edge.created':
      return `${str(payload, 'kind') ?? 'edge'}: ${str(payload, 'src_path') ?? '?'} -> ${str(payload, 'dst_path') ?? '?'}`;
    case 'edge.deleted':
      return `${str(payload, 'kind') ?? 'edge'} removed`;
    default:
      return kind;
  }
}

function encodeBriefEvent(event: BriefEvent): Record<string, unknown> {
  return {
    seq: seq(event.seq),
    at: iso(event.at),
    kind: event.kind,
    ...(event.path === null ? {} : { path: event.path }),
    ...(event.actor === null ? {} : { actor: event.actor }),
    what: summarizeEvent(event.kind, event.payload),
  };
}

/**
 * `changelog` keeps the raw payload.
 *
 * The brief summarises because it is a glance; the changelog is what an agent replays to find
 * out precisely what changed while it was asleep, and a summary there would force a second call
 * to answer "changed from what".
 */
export function encodeEvent(event: Event, path: string | null, actor: string | null): unknown {
  return {
    seq: seq(event.seq),
    at: iso(event.at),
    kind: event.kind,
    ...(path === null ? {} : { path }),
    ...(actor === null ? {} : { actor }),
    what: summarizeEvent(event.kind, event.payload),
    payload: event.payload,
  };
}

// ---------------------------------------------------------------------------
// Nodes
// ---------------------------------------------------------------------------

/** The full record, for `node_get`. Nulls are dropped; `ext` survives even when empty. */
export function encodeNode(node: Node): Record<string, unknown> {
  return {
    id: node.id,
    path: node.path,
    title: node.title,
    kind: node.kind,
    state: node.state,
    category: node.stateCategory,
    ...(node.progress === null ? {} : { progress: node.progress }),
    ...(node.objective === null ? {} : { objective: node.objective }),
    ...(node.body === null ? {} : { body: node.body }),
    ...(node.assigneeId === null ? {} : { assigneeId: node.assigneeId }),
    ...(node.pmId === null ? {} : { pmId: node.pmId }),
    ...(node.parentId === null ? {} : { parentId: node.parentId }),
    ext: node.ext,
    createdAt: iso(node.createdAt),
    updatedAt: iso(node.updatedAt),
    ...(node.archivedAt === null ? {} : { archivedAt: iso(node.archivedAt) }),
  };
}

/** A one-line node summary, for search results and lists. */
export function nodeLine(node: Node, assignee: string | null): string {
  const parts = [node.path, `${node.kind}/${node.state}`];
  if (assignee !== null) parts.push(`@${assignee}`);
  if (node.title !== node.slug) parts.push(`- ${node.title}`);
  return parts.join('  ');
}

// ---------------------------------------------------------------------------
// Tree
// ---------------------------------------------------------------------------

export interface TreeRenderOptions {
  rootPath: string;
  depth: number;
  assignees: ReadonlyMap<string, string>;
}

/**
 * An indented outline of a subtree.
 *
 * The root line carries the full path; every other line carries its slug, because the path is
 * the indentation. A node with descendants gets a category rollup covering ALL of them, not just
 * the ones inside the depth limit — a collapsed branch that says nothing would make the limit
 * look like an empty subtree, and a summary that lies is worse than no summary.
 */
export function renderTree(nodes: readonly SubtreeNode[], options: TreeRenderOptions): string {
  if (nodes.length === 0) return `${options.rootPath}: no matching nodes`;

  const lines: string[] = [];
  for (const entry of nodes) {
    const { node, depth, rollup, childCount } = entry;
    const indent = '  '.repeat(depth);
    const label = depth === 0 ? node.path : node.slug;
    const assignee =
      node.assigneeId === null ? null : (options.assignees.get(node.assigneeId) ?? null);

    let line = `${indent}${label}  ${node.kind}/${node.state}`;
    if (assignee !== null) line += `  @${assignee}`;
    if (node.title !== node.slug) line += `  - ${node.title}`;
    if (rollup.total > 0) {
      // `+N deeper` is the honest way to show a branch the depth limit cut off.
      const hidden = rollup.total > 0 && depth === options.depth && childCount > 0;
      line += `  [${rollupPhrase(rollup)}${hidden ? ', collapsed' : ''}]`;
    }
    lines.push(line);
  }
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Brief
// ---------------------------------------------------------------------------

const CATEGORY_ORDER: readonly StateCategory[] = ['blocked', 'active', 'open', 'done', 'dropped'];

/**
 * The §8.4 brief, encoded.
 *
 * Field names are camelCase and dates are ISO strings, matching `@lattice/schema`'s wire codecs
 * rather than the design doc's snake_case sketch. One JSON dialect across HTTP, the SDK, and MCP
 * beats matching a sketch: an agent that reads a node from `/nodes/:ref` and a brief from here
 * should not have to translate between two spellings of the same field.
 *
 * `decisions` are the node's pinned Decisions, most recently settled first, and the key is
 * OMITTED when there are none — the same rule every other optional section here follows, and the
 * reason M1's version of this comment said they were absent rather than empty: `"decisions": []`
 * would have told an agent that nobody had decided anything. Chat exists now, so when the key is
 * there it means what it says.
 *
 * A message DIGEST is still not here. Descendant activity is opt-in per node and unbounded, and
 * folding it into the one call an agent makes to orient is how a brief stops being cheap.
 *
 * THE `pm` IS RENDERED, and that was this phase's call to make (M3 G2 added the column and left
 * the formatter alone on purpose). It earns its place on the same test every other field here
 * passes: a handle is four tokens, it is present on a minority of nodes so it costs nothing on
 * the rest, and it answers a question an agent otherwise burns a turn on. "Who do I ask about
 * this" and "who owns the work" are different questions with different answers, and an agent that
 * cannot see the second one either guesses or asks the assignee, who may not be driving it.
 *
 * The same handle rides on each notable child, for the same reason and at the same price. It is
 * NOT on `tree`'s outline: that line is emitted once per node in a fifty-node subtree, most of
 * them have no PM, and a second `@handle` per line is where a compact outline stops being one.
 *
 * `blockers` and `blocking` carry their `edgeId`. `edge_delete` takes an edge id and nothing else
 * — an id is what an edge is addressed by, since an edge has no path — so without it here the
 * only way an agent could remove a stale dependency would be to guess. Blockers are a short list
 * by construction, so this is a handful of uuids on the briefs that have any.
 */
export function encodeBrief(brief: NodeBrief): Record<string, unknown> {
  const node = brief.node;
  // `resolved`, not the authored rows: an agent that found this node with `facet:discipline=art`
  // has to see that facet here, and until this read `node.facets_resolved` it did not. Both keys
  // are omitted when empty, which is why a leaf with no facets says the word `facets` nowhere.
  const facets: Record<string, unknown> = {};
  if (Object.keys(brief.facets.resolved).length > 0) facets.resolved = brief.facets.resolved;
  if (Object.keys(brief.facets.negated).length > 0) facets.negated = brief.facets.negated;

  const children: Record<string, unknown> = {};
  if (brief.children.count > 0) {
    children.count = brief.children.count;
    children.byCategory = compactRollup(brief.children.byCategory);
    children.notable = brief.children.notable.map((child) => ({
      path: child.path,
      state: child.state,
      category: child.category,
      ...(child.assignee === null ? {} : { assignee: child.assignee }),
      ...(child.pm === null ? {} : { pm: child.pm }),
      ...(child.childCount > 0 ? { children: child.childCount } : {}),
    }));
  }

  const edge = (entry: NodeBrief['blockers'][number]): Record<string, unknown> => ({
    edgeId: entry.edgeId,
    path: entry.path,
    title: entry.title,
    state: entry.state,
    category: entry.category,
    ...(entry.note === null ? {} : { note: entry.note }),
  });

  return {
    id: node.id,
    path: node.path,
    title: node.title,
    kind: node.kind,
    state: {
      key: brief.state.key,
      label: brief.state.label,
      category: brief.state.category,
      workflow: brief.state.workflow,
    },
    ...(node.progress === null ? {} : { progress: node.progress }),
    ...(node.objective === null ? {} : { objective: node.objective }),
    ...(brief.assignee === null
      ? {}
      : {
          assignee: {
            handle: brief.assignee.handle,
            name: brief.assignee.displayName,
            kind: brief.assignee.kind,
          },
        }),
    ...(brief.pm === null
      ? {}
      : {
          pm: {
            handle: brief.pm.handle,
            name: brief.pm.displayName,
            kind: brief.pm.kind,
          },
        }),
    ...(brief.parent === null ? {} : { parent: brief.parent.path }),
    ...(node.archivedAt === null ? {} : { archived: iso(node.archivedAt) }),
    ...(brief.viaAlias ? { resolvedFromAlias: brief.requestedPath } : {}),
    ...(Object.keys(facets).length > 0 ? { facets } : {}),
    ...(Object.keys(children).length > 0 ? { children } : {}),
    ...(brief.descendants.total > 0 ? { descendants: compactRollup(brief.descendants) } : {}),
    ...(brief.blockers.length > 0 ? { blockers: brief.blockers.map(edge) } : {}),
    ...(brief.resolvedBlockers > 0 ? { resolvedBlockers: brief.resolvedBlockers } : {}),
    ...(brief.blocking.length > 0 ? { blocking: brief.blocking.map(edge) } : {}),
    ...(Object.keys(brief.relatedCounts).length > 0 ? { relatedEdges: brief.relatedCounts } : {}),
    // The counts say how many; this says which. Both, because `relatedEdges` is the whole truth
    // and this list is capped — a node with forty `references` reports forty and names 25.
    ...(brief.related.length > 0
      ? {
          related: brief.related.map((entry) => ({
            edgeId: entry.edgeId,
            kind: entry.kind,
            direction: entry.direction,
            path: entry.path,
            title: entry.title,
            state: entry.state,
            category: entry.category,
            ...(entry.note === null ? {} : { note: entry.note }),
          })),
        }
      : {}),
    ...(brief.decisions.length > 0
      ? {
          decisions: brief.decisions.map((decision) => ({
            at: iso(decision.decidedAt),
            ...(decision.decidedBy === null ? {} : { by: decision.decidedBy }),
            ...(decision.note === null ? {} : { note: decision.note }),
            said: decision.excerpt,
            messageId: decision.messageId,
          })),
        }
      : {}),
    activity: {
      events7d: brief.activity.events7d,
      ...(brief.activity.lastEventAt === null ? {} : { lastAt: iso(brief.activity.lastEventAt) }),
      ...(brief.activity.recent.length > 0
        ? { recent: brief.activity.recent.map(encodeBriefEvent) }
        : {}),
    },
    ...(brief.cursor === null ? {} : { cursor: seq(brief.cursor) }),
  };
}

// ---------------------------------------------------------------------------
// Token scope
// ---------------------------------------------------------------------------

/**
 * A token scope as one line of English.
 *
 * Used on stderr at startup and inside `whoami`, from one definition, because those two are the
 * only places anybody finds out what a credential reaches — and two wordings of the same fact is
 * how an operator ends up believing the wrong one.
 */
export function describeScope(scope: TokenScope | null): string {
  if (scope === null) return 'unscoped token (this credential reaches as far as its principal)';
  const paths = scope.paths.map((entry) => entry.path).join(', ');
  const verbs =
    scope.actions === undefined ? 'every verb its principal holds' : scope.actions.join(', ');
  return `token scoped to ${paths} for ${verbs} (reads are never scoped)`;
}

/** The same scope as data, for a tool result. `null` renders as the string `unscoped`. */
export function encodeScope(scope: TokenScope | null): unknown {
  if (scope === null) return 'unscoped';
  return {
    paths: scope.paths.map((entry) => entry.path),
    ...(scope.actions === undefined ? {} : { actions: scope.actions }),
    note: 'Reads are never attenuated by a scope. Writes outside these subtrees are refused, and so is any write over the whole tree (creating a root, editing the registry).',
  };
}

// ---------------------------------------------------------------------------
// Messages
// ---------------------------------------------------------------------------

/**
 * One message, flattened.
 *
 * `text` rather than `body`: a body is a block array whose shape belongs to whatever composes and
 * renders it, and an agent reading a channel wants the sentence. `messageText` is `packages/core`'s
 * own flattener — the twin of `jsonb_block_text()` — so what an agent reads here is exactly what
 * search indexed, rather than a third opinion about which keys carry text.
 *
 * The id is present because every write in the chat surface addresses a message by it: replying,
 * paging a thread, quoting a Decision.
 */
export function encodeMessage(message: Message, author: string | null): Record<string, unknown> {
  return {
    id: message.id,
    at: iso(message.createdAt),
    ...(author === null ? { authorId: message.authorId } : { author }),
    ...(message.class === 'user' ? {} : { class: message.class }),
    ...(message.threadTs === null ? {} : { replyTo: message.threadTs }),
    text: messageText(message.body),
    ...(message.isDecision ? { decision: true } : {}),
    ...(message.decisionNote === null ? {} : { decisionNote: message.decisionNote }),
    ...(message.supersededBy === null ? {} : { supersededBy: message.supersededBy }),
    ...(message.editedAt === null ? {} : { editedAt: iso(message.editedAt) }),
    ...(message.deletedAt === null ? {} : { deleted: iso(message.deletedAt) }),
  };
}

// ---------------------------------------------------------------------------
// Proposals
// ---------------------------------------------------------------------------

/**
 * A proposal, compact enough to list.
 *
 * `summary` is the field that matters and it is derived in `packages/core`, never stored and
 * never restated here: "archive Game.Inventory.UI and 3 descendants" is the sentence a human read
 * in the channel, and an agent reporting on its own request should be quoting that rather than
 * re-rendering `params` into a second wording of it.
 *
 * `params` is omitted from the list form and present on `proposal_get`. A list answers "what is
 * outstanding"; the detail answers "what exactly did I ask for".
 */
export function encodeProposal(
  proposal: Proposal,
  handles: ReadonlyMap<string, string>,
  options: { params?: boolean } = {},
): Record<string, unknown> {
  return {
    id: proposal.id,
    status: proposal.status,
    operation: proposal.operation,
    summary: proposal.summary,
    target: proposal.targetPath,
    ...(proposal.targetArchived ? { targetArchived: true } : {}),
    proposedBy: handles.get(proposal.proposedBy) ?? proposal.proposedBy,
    createdAt: iso(proposal.createdAt),
    ...(options.params === true ? { params: proposal.params } : {}),
    ...(proposal.decidedBy === null
      ? {}
      : { decidedBy: handles.get(proposal.decidedBy) ?? proposal.decidedBy }),
    ...(proposal.decidedAt === null ? {} : { decidedAt: iso(proposal.decidedAt) }),
    ...(proposal.decisionNote === null ? {} : { decisionNote: proposal.decisionNote }),
    ...(proposal.appliedAt === null ? {} : { appliedAt: iso(proposal.appliedAt) }),
    ...(proposal.result === null ? {} : { result: proposal.result }),
    ...(proposal.error === null ? {} : { error: proposal.error }),
    ...(proposal.messageId === null ? {} : { announcedAs: proposal.messageId }),
  };
}

export { iso, seq, CATEGORY_ORDER };
