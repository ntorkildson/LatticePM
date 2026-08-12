import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { MessageBody } from '@lattice/schema';
import { ensurePrincipal } from '../src/principals.js';
import { ForbiddenError, NotFoundError, ValidationError } from '../src/errors.js';
import { createHarness, type Harness } from './helpers/harness.js';

/**
 * Chat behaviour, against a real database.
 *
 * The things worth testing here are the ones that only exist once several pieces are joined:
 * `parseNodeReferences` meeting `resolveNodeRef` meeting a `message_reference` row meeting an
 * event; a soft delete meeting four different reads; a keyset cursor meeting concurrent writes;
 * and an ltree subtree query meeting the opt-in flag. The parser has 169 tests of its own next
 * door and is not re-tested here.
 */

let h: Harness;

/** The block shape M1's own search fixtures use, so chat and search agree on what a body is. */
function text(...lines: string[]): MessageBody {
  return lines.map((line) => ({ type: 'text', spans: [{ text: line }] }));
}

async function tree(): Promise<{ game: string; combat: string; hud: string; inventory: string }> {
  const game = await h.service.createNode(h.nate, { title: 'Game', kind: 'area' });
  const combat = await h.service.createNode(h.nate, {
    parent: { id: game.node.id },
    title: 'Combat',
    kind: 'feature',
  });
  const hud = await h.service.createNode(h.nate, {
    parent: { id: combat.node.id },
    title: 'HUD',
    kind: 'task',
  });
  const inventory = await h.service.createNode(h.nate, {
    parent: { id: game.node.id },
    title: 'Inventory',
    kind: 'feature',
  });
  return {
    game: game.node.id,
    combat: combat.node.id,
    hud: hud.node.id,
    inventory: inventory.node.id,
  };
}

beforeAll(async () => {
  h = await createHarness();
});
beforeEach(async () => {
  await h.reset();
});
afterAll(async () => {
  await h.close();
});

describe('posting, editing, deleting', () => {
  it('posts a message into a node’s channel, and the channel is the node', async () => {
    const t = await tree();
    const posted = await h.service.postMessage(h.nate, {
      channel: { id: t.hud },
      body: text('the meters need a drop shadow'),
    });

    expect(posted.message.channelId).toBe(t.hud);
    expect(posted.message.authorId).toBe(h.nate.id);
    expect(posted.message.class).toBe('user');
    expect(posted.message.revision).toBe(0);
    expect(posted.message.threadTs).toBeNull();
    expect(posted.eventSeq).toBeGreaterThan(0n);

    const events = await h.service.listEvents(h.nate, { nodeId: t.hud });
    const event = events.find((e) => e.kind === 'message.posted');
    expect(event?.payload).toMatchObject({
      message_id: posted.message.id,
      channel_id: t.hud,
      excerpt: 'the meters need a drop shadow',
      reference_count: 0,
    });
  });

  it('addresses a channel by path as readily as by id', async () => {
    await tree();
    const posted = await h.service.postMessage(h.nate, {
      channel: { path: 'Game.Combat.HUD' },
      body: text('by path'),
    });
    const page = await h.service.listChannelMessages(h.nate, { path: 'Game.Combat.HUD' });
    expect(page.messages.map((m) => m.id)).toEqual([posted.message.id]);
  });

  it('refuses an empty body before it reaches the database', async () => {
    const t = await tree();
    await expect(
      h.service.postMessage(h.nate, { channel: { id: t.hud }, body: [] }),
    ).rejects.toThrow();
  });

  it('edits the author’s own message, bumping revision and stamping editedAt', async () => {
    const t = await tree();
    const posted = await h.service.postMessage(h.nate, {
      channel: { id: t.hud },
      body: text('frist draft'),
    });
    const edited = await h.service.editMessage(h.nate, {
      id: posted.message.id,
      body: text('first draft'),
    });

    expect(edited.message.revision).toBe(1);
    expect(edited.message.editedAt).not.toBeNull();
    expect(edited.message.body).toEqual(text('first draft'));
    expect(edited.eventSeqs.length).toBe(1);
  });

  it('refuses an edit of somebody else’s message, even by an admin', async () => {
    const t = await tree();
    // `nate` is an admin in this harness. The rule is about authorship, not power: an edit keeps
    // the author's name on the message, so an admin editing it would put words in their mouth.
    const posted = await h.service.postMessage(h.agent, {
      channel: { id: t.hud },
      body: text('the agent said this'),
    });
    await expect(
      h.service.editMessage(h.nate, { id: posted.message.id, body: text('no it did not') }),
    ).rejects.toBeInstanceOf(ForbiddenError);
  });

  it('lets the author delete their own message', async () => {
    const t = await tree();
    const posted = await h.service.postMessage(h.agent, {
      channel: { id: t.hud },
      body: text('never mind'),
    });
    const deleted = await h.service.deleteMessage(h.agent, { id: posted.message.id });
    expect(deleted.message.deletedAt).not.toBeNull();

    const page = await h.service.listChannelMessages(h.nate, { id: t.hud });
    expect(page.messages).toHaveLength(0);
    const withDeleted = await h.service.listChannelMessages(
      h.nate,
      { id: t.hud },
      { includeDeleted: true },
    );
    expect(withDeleted.messages).toHaveLength(1);
  });

  it('lets an admin delete somebody else’s message, and refuses a member the same', async () => {
    const t = await tree();
    const member = await ensurePrincipal(h.db, {
      kind: 'human',
      handle: 'mem',
      displayName: 'Mem',
      role: 'member',
    });
    const posted = await h.service.postMessage(h.agent, {
      channel: { id: t.hud },
      body: text('contentious'),
    });

    await expect(h.service.deleteMessage(member, { id: posted.message.id })).rejects.toBeInstanceOf(
      ForbiddenError,
    );

    const deleted = await h.service.deleteMessage(h.nate, { id: posted.message.id });
    const events = await h.service.listEvents(h.nate, { nodeId: t.hud });
    expect(events.find((e) => e.kind === 'message.deleted')?.payload).toMatchObject({
      author_id: h.agent.id,
      deleted_by: h.nate.id,
      was_decision: false,
    });
    expect(deleted.message.deletedAt).not.toBeNull();
  });

  it('keeps the body of a deleted message: a soft delete is not a shredder', async () => {
    const t = await tree();
    const posted = await h.service.postMessage(h.nate, {
      channel: { id: t.hud },
      body: text('the argument above the decision'),
    });
    await h.service.deleteMessage(h.nate, { id: posted.message.id });

    const stored = await h.db.execute<{ body: unknown }>(
      sql`SELECT body FROM message WHERE id = ${posted.message.id}::uuid`,
    );
    expect(stored.rows[0]!.body).toEqual(text('the argument above the decision'));
  });

  it('refuses a second delete rather than logging a second deletion', async () => {
    const t = await tree();
    const posted = await h.service.postMessage(h.nate, {
      channel: { id: t.hud },
      body: text('gone'),
    });
    await h.service.deleteMessage(h.nate, { id: posted.message.id });
    await expect(h.service.deleteMessage(h.nate, { id: posted.message.id })).rejects.toBeInstanceOf(
      ValidationError,
    );
  });
});

describe('threads', () => {
  it('hangs replies under a top-level message and keeps them out of the top level', async () => {
    const t = await tree();
    const root = await h.service.postMessage(h.nate, {
      channel: { id: t.hud },
      body: text('what colour is the meter?'),
    });
    const reply = await h.service.postMessage(h.agent, {
      channel: { id: t.hud },
      body: text('amber'),
      threadTs: root.message.id,
    });

    const top = await h.service.listChannelMessages(h.nate, { id: t.hud });
    expect(top.messages.map((m) => m.id)).toEqual([root.message.id]);

    const thread = await h.service.listChannelMessages(
      h.nate,
      { id: t.hud },
      { threadTs: root.message.id },
    );
    expect(thread.messages.map((m) => m.id)).toEqual([reply.message.id]);
  });

  it('refuses a reply to a reply: a thread is one level deep', async () => {
    const t = await tree();
    const root = await h.service.postMessage(h.nate, {
      channel: { id: t.hud },
      body: text('root'),
    });
    const reply = await h.service.postMessage(h.nate, {
      channel: { id: t.hud },
      body: text('reply'),
      threadTs: root.message.id,
    });
    await expect(
      h.service.postMessage(h.nate, {
        channel: { id: t.hud },
        body: text('reply to a reply'),
        threadTs: reply.message.id,
      }),
    ).rejects.toBeInstanceOf(ValidationError);
  });

  it('refuses a reply to a message in another channel', async () => {
    const t = await tree();
    const elsewhere = await h.service.postMessage(h.nate, {
      channel: { id: t.inventory },
      body: text('over here'),
    });
    await expect(
      h.service.postMessage(h.nate, {
        channel: { id: t.hud },
        body: text('wrong channel'),
        threadTs: elsewhere.message.id,
      }),
    ).rejects.toBeInstanceOf(ValidationError);
  });
});

describe('#path references', () => {
  it('extracts, resolves, and stores a mention, emitting an event on the TARGET node', async () => {
    const t = await tree();
    const posted = await h.service.postMessage(h.nate, {
      channel: { id: t.hud },
      body: text('this depends on #Game.Inventory landing first'),
    });

    expect(posted.references).toHaveLength(1);
    expect(posted.references[0]!.reference.targetNodeId).toBe(t.inventory);
    expect(posted.references[0]!.reference.refText).toBe('#Game.Inventory');
    expect(posted.references[0]!.target.path).toBe('Game.Inventory');
    expect(posted.unresolvedReferences).toEqual([]);

    // The event's node is the target, not the source channel. That is the whole mechanism by
    // which a referenced node's channel surfaces a mention made somewhere else.
    const onTarget = await h.service.listEvents(h.nate, { nodeId: t.inventory });
    const created = onTarget.find((e) => e.kind === 'reference.created');
    expect(created).toBeDefined();
    expect(created!.payload).toMatchObject({
      message_id: posted.message.id,
      source_channel_id: t.hud,
      source_path: 'Game.Combat.HUD',
      target_node_id: t.inventory,
      ref_text: '#Game.Inventory',
      via_alias: false,
    });

    const onSource = await h.service.listEvents(h.nate, { nodeId: t.hud });
    expect(onSource.some((e) => e.kind === 'reference.created')).toBe(false);
  });

  it('reads the mention back from the referenced node, from anywhere in the tree', async () => {
    const t = await tree();
    const posted = await h.service.postMessage(h.nate, {
      channel: { id: t.hud },
      body: text('blocked on #Game.Inventory'),
    });

    const inbound = await h.service.listInboundReferences(h.nate, { id: t.inventory });
    expect(inbound.references).toHaveLength(1);
    expect(inbound.references[0]!.message.id).toBe(posted.message.id);
    expect(inbound.references[0]!.source.path).toBe('Game.Combat.HUD');

    const outbound = await h.service.listOutboundReferences(h.nate, posted.message.id);
    expect(outbound.map((r) => r.target.path)).toEqual(['Game.Inventory']);
  });

  it('rolls inbound mentions up a subtree on request', async () => {
    const t = await tree();
    await h.service.postMessage(h.nate, {
      channel: { id: t.inventory },
      body: text('see #Game.Combat.HUD'),
    });

    const onHud = await h.service.listInboundReferences(h.nate, { id: t.hud });
    expect(onHud.references).toHaveLength(1);

    const onCombatDirect = await h.service.listInboundReferences(h.nate, { id: t.combat });
    expect(onCombatDirect.references).toHaveLength(0);

    const onCombatSubtree = await h.service.listInboundReferences(
      h.nate,
      { id: t.combat },
      {
        includeDescendants: true,
      },
    );
    expect(onCombatSubtree.references).toHaveLength(1);
  });

  it('ignores a #path inside a fenced code block or an inline code span', async () => {
    const t = await tree();
    const posted = await h.service.postMessage(h.nate, {
      channel: { id: t.hud },
      body: [
        { type: 'text', spans: [{ text: 'the shell script reads' }] },
        {
          type: 'text',
          spans: [{ text: '```sh\n# comment\ngrep #Game.Inventory foo\n```' }],
        },
        { type: 'text', spans: [{ text: 'and `#Game.Combat` is a literal' }] },
      ],
    });
    expect(posted.references).toEqual([]);
    expect(posted.unresolvedReferences).toEqual([]);
  });

  it('ignores a #path inside a code BLOCK, whose whole content is source', async () => {
    const t = await tree();
    const posted = await h.service.postMessage(h.nate, {
      channel: { id: t.hud },
      body: [
        { type: 'text', spans: [{ text: 'like this:' }] },
        { type: 'code', lang: 'sh', code: 'grep -r #Game.Inventory .', src: '#Game.Combat' },
      ],
    });
    expect(posted.references).toEqual([]);
  });

  it('reports an unresolvable mention without refusing the message', async () => {
    const t = await tree();
    const posted = await h.service.postMessage(h.nate, {
      channel: { id: t.hud },
      body: text('see #Game.Nowhere and #Game.Inventory'),
    });
    expect(posted.message.id).toBeDefined();
    expect(posted.unresolvedReferences).toEqual(['#Game.Nowhere']);
    expect(posted.references.map((r) => r.target.path)).toEqual(['Game.Inventory']);
  });

  it('does not treat #1234 as a reference', async () => {
    const t = await tree();
    const posted = await h.service.postMessage(h.nate, {
      channel: { id: t.hud },
      body: text('fixes #1234'),
    });
    expect(posted.references).toEqual([]);
    expect(posted.unresolvedReferences).toEqual([]);
  });

  it('collapses two spellings of one node into one reference row', async () => {
    const t = await tree();
    const posted = await h.service.postMessage(h.nate, {
      channel: { id: t.hud },
      body: text('#Game.Inventory again #Game.Inventory'),
    });
    expect(posted.references).toHaveLength(1);
  });

  it('reconciles on edit: keeps what stayed, removes what went, adds what arrived', async () => {
    const t = await tree();
    const posted = await h.service.postMessage(h.nate, {
      channel: { id: t.hud },
      body: text('#Game.Inventory and #Game.Combat'),
    });
    const kept = posted.references.find((r) => r.target.path === 'Game.Inventory')!;

    const edited = await h.service.editMessage(h.nate, {
      id: posted.message.id,
      body: text('#Game.Inventory and #Game.Combat.HUD'),
    });

    expect(edited.references.map((r) => r.target.path).sort()).toEqual([
      'Game.Combat.HUD',
      'Game.Inventory',
    ]);
    // The surviving mention keeps its row, so an unrelated edit does not re-notify the node.
    expect(edited.references.find((r) => r.target.path === 'Game.Inventory')!.reference.id).toBe(
      kept.reference.id,
    );

    const removed = await h.service.listEvents(h.nate, { nodeId: t.combat });
    expect(removed.find((e) => e.kind === 'reference.removed')?.payload).toMatchObject({
      target_node_id: t.combat,
      message_id: posted.message.id,
    });
    const added = await h.service.listEvents(h.nate, { nodeId: t.hud });
    expect(added.some((e) => e.kind === 'reference.created')).toBe(true);

    const rows = await h.db.execute<{ count: string }>(
      sql`SELECT count(*) AS count FROM message_reference WHERE message_id = ${posted.message.id}::uuid`,
    );
    expect(Number(rows.rows[0]!.count)).toBe(2);
  });

  it('emits no reference event when an edit changes only prose', async () => {
    const t = await tree();
    const posted = await h.service.postMessage(h.nate, {
      channel: { id: t.hud },
      body: text('blocked on #Game.Inventory'),
    });
    const edited = await h.service.editMessage(h.nate, {
      id: posted.message.id,
      body: text('still blocked on #Game.Inventory'),
    });
    // One event: the edit. No reference churned.
    expect(edited.eventSeqs).toHaveLength(1);
  });

  /**
   * A mention that survives an edit, and a mention whose message is deleted, both change what the
   * REFERENCED node shows — and neither emits a reference event, by design. So the ids have to
   * ride on the message event itself, whose `node_id` is the source channel. Without them a
   * reader with the mentioned node's Mentions view open sees the old text, or a mention whose
   * sentence has been deleted, until something unrelated makes them refetch.
   */
  it('names the mentioned nodes on the edit and delete events, since neither emits a reference event', async () => {
    const t = await tree();
    const posted = await h.service.postMessage(h.nate, {
      channel: { id: t.hud },
      body: text('blocked on #Game.Inventory'),
    });

    await h.service.editMessage(h.nate, {
      id: posted.message.id,
      body: text('still blocked on #Game.Inventory, sorry'),
    });

    const afterEdit = await h.service.listEvents(h.nate, { nodeId: t.hud });
    expect(afterEdit.find((e) => e.kind === 'message.edited')?.payload).toMatchObject({
      is_decision: false,
      reference_targets: [t.inventory],
    });

    // And the flag that says an edit changed a pinned Decision's excerpt.
    await h.service.decideMessage(h.nate, { id: posted.message.id });
    await h.service.editMessage(h.nate, {
      id: posted.message.id,
      body: text('settled: #Game.Inventory owns it'),
    });
    const afterDecidedEdit = await h.service.listEvents(h.nate, { nodeId: t.hud });
    const edits = afterDecidedEdit.filter((e) => e.kind === 'message.edited');
    // By sequence, so this reads the SECOND edit whichever way the list is ordered.
    const latestEdit = edits.reduce((a, b) => (a.seq > b.seq ? a : b));
    expect(latestEdit.payload).toMatchObject({ is_decision: true });

    await h.service.deleteMessage(h.nate, { id: posted.message.id });
    const afterDelete = await h.service.listEvents(h.nate, { nodeId: t.hud });
    expect(afterDelete.find((e) => e.kind === 'message.deleted')?.payload).toMatchObject({
      reference_targets: [t.inventory],
    });

    // The rows themselves survive the soft delete — `deleted_at` is the filter, and the read
    // applies it — which is why there is no `reference.removed` to carry the news instead.
    const rows = await h.db.execute<{ count: string }>(
      sql`SELECT count(*) AS count FROM message_reference WHERE message_id = ${posted.message.id}::uuid`,
    );
    expect(Number(rows.rows[0]!.count)).toBe(1);
    expect(
      (await h.service.listInboundReferences(h.nate, { id: t.inventory }, {})).references,
    ).toHaveLength(0);
  });

  it('survives a move of the target, because a reference stores the node id', async () => {
    const t = await tree();
    const posted = await h.service.postMessage(h.nate, {
      channel: { id: t.hud },
      body: text('blocked on #Game.Inventory'),
    });

    await h.service.moveNode(h.nate, { node: { id: t.inventory }, newParent: null });

    const outbound = await h.service.listOutboundReferences(h.nate, posted.message.id);
    expect(outbound).toHaveLength(1);
    // The row still points at the node; the target's path is now the new one, while `refText`
    // still says what the author actually typed.
    expect(outbound[0]!.reference.targetNodeId).toBe(t.inventory);
    expect(outbound[0]!.target.path).toBe('Inventory');
    expect(outbound[0]!.reference.refText).toBe('#Game.Inventory');

    const inbound = await h.service.listInboundReferences(h.nate, { path: 'Inventory' });
    expect(inbound.references).toHaveLength(1);
  });

  it('resolves a stale path through the alias table and records that it did', async () => {
    const t = await tree();
    await h.service.moveNode(h.nate, { node: { id: t.inventory }, newParent: null });

    const posted = await h.service.postMessage(h.nate, {
      channel: { id: t.hud },
      // The old address. `resolveNodeRef` follows `path_alias` to the node.
      body: text('see #Game.Inventory'),
    });
    expect(posted.references).toHaveLength(1);
    expect(posted.references[0]!.reference.targetNodeId).toBe(t.inventory);

    const events = await h.service.listEvents(h.nate, { nodeId: t.inventory });
    expect(events.find((e) => e.kind === 'reference.created')?.payload).toMatchObject({
      via_alias: true,
      ref_text: '#Game.Inventory',
    });
  });

  it('hides a deleted message’s mentions from the node it named', async () => {
    const t = await tree();
    const posted = await h.service.postMessage(h.nate, {
      channel: { id: t.hud },
      body: text('#Game.Inventory'),
    });
    await h.service.deleteMessage(h.nate, { id: posted.message.id });
    const inbound = await h.service.listInboundReferences(h.nate, { id: t.inventory });
    expect(inbound.references).toHaveLength(0);
  });
});

describe('decisions', () => {
  it('promotes a message, and the brief surfaces it', async () => {
    const t = await tree();
    const posted = await h.service.postMessage(h.nate, {
      channel: { id: t.hud },
      body: text('we ship the HUD at 60hz and cap the meter animation'),
    });

    const decided = await h.service.decideMessage(h.nate, {
      id: posted.message.id,
      note: 'settled in the Thursday review',
    });
    expect(decided.message.isDecision).toBe(true);
    expect(decided.message.decidedBy).toBe(h.nate.id);

    const brief = await h.service.getNodeBrief(h.nate, { id: t.hud });
    expect(brief.decisions).toHaveLength(1);
    expect(brief.decisions[0]).toMatchObject({
      messageId: posted.message.id,
      decidedBy: 'nate',
      note: 'settled in the Thursday review',
      excerpt: 'we ship the HUD at 60hz and cap the meter animation',
    });
  });

  it('leaves the brief’s decisions empty — not absent — when nothing is decided', async () => {
    const t = await tree();
    const brief = await h.service.getNodeBrief(h.nate, { id: t.hud });
    expect(brief.decisions).toEqual([]);
  });

  it('supersedes an earlier decision, and the default list shows only what holds', async () => {
    const t = await tree();
    const first = await h.service.postMessage(h.nate, {
      channel: { id: t.hud },
      body: text('amber meters'),
    });
    const second = await h.service.postMessage(h.nate, {
      channel: { id: t.hud },
      body: text('red meters, after playtest'),
    });
    await h.service.decideMessage(h.nate, { id: first.message.id });
    const replaced = await h.service.decideMessage(h.nate, {
      id: second.message.id,
      supersedes: first.message.id,
    });
    expect(replaced.superseded?.id).toBe(first.message.id);
    expect(replaced.superseded?.supersededBy).toBe(second.message.id);

    const holds = await h.service.listDecisions(h.nate, { id: t.hud });
    expect(holds.decisions.map((d) => d.id)).toEqual([second.message.id]);

    const history = await h.service.listDecisions(
      h.nate,
      { id: t.hud },
      {
        includeSuperseded: true,
      },
    );
    expect(history.decisions).toHaveLength(2);

    const brief = await h.service.getNodeBrief(h.nate, { id: t.hud });
    expect(brief.decisions.map((d) => d.messageId)).toEqual([second.message.id]);
  });

  it('demoting un-supersedes what it replaced', async () => {
    const t = await tree();
    const first = await h.service.postMessage(h.nate, {
      channel: { id: t.hud },
      body: text('amber'),
    });
    const second = await h.service.postMessage(h.nate, {
      channel: { id: t.hud },
      body: text('red'),
    });
    await h.service.decideMessage(h.nate, { id: first.message.id });
    await h.service.decideMessage(h.nate, {
      id: second.message.id,
      supersedes: first.message.id,
    });
    await h.service.undecideMessage(h.nate, { id: second.message.id });

    const holds = await h.service.listDecisions(h.nate, { id: t.hud });
    expect(holds.decisions.map((d) => d.id)).toEqual([first.message.id]);
  });

  it('rolls decisions up a subtree on request, and not by default', async () => {
    const t = await tree();
    const leaf = await h.service.postMessage(h.nate, {
      channel: { id: t.hud },
      body: text('60hz'),
    });
    await h.service.decideMessage(h.nate, { id: leaf.message.id });

    const own = await h.service.listDecisions(h.nate, { id: t.game });
    expect(own.decisions).toHaveLength(0);

    const rolled = await h.service.listDecisions(
      h.nate,
      { id: t.game },
      {
        includeDescendants: true,
      },
    );
    expect(rolled.decisions.map((d) => d.id)).toEqual([leaf.message.id]);
  });

  it('is `write`, not `post`: a contractor may argue here and may not settle it', async () => {
    const t = await tree();
    const dana = await ensurePrincipal(h.db, {
      kind: 'human',
      handle: 'dana',
      displayName: 'Dana',
      role: 'contractor',
    });

    // Posting is allowed everywhere for every role, with no grant.
    const posted = await h.service.postMessage(dana, {
      channel: { id: t.hud },
      body: text('I think it should be amber'),
    });
    expect(posted.message.id).toBeDefined();

    await expect(h.service.decideMessage(dana, { id: posted.message.id })).rejects.toBeInstanceOf(
      ForbiddenError,
    );
  });

  it('keeps a deleted decision out of both the list and the brief', async () => {
    const t = await tree();
    const posted = await h.service.postMessage(h.nate, {
      channel: { id: t.hud },
      body: text('settled'),
    });
    await h.service.decideMessage(h.nate, { id: posted.message.id });
    await h.service.deleteMessage(h.nate, { id: posted.message.id });

    expect((await h.service.listDecisions(h.nate, { id: t.hud })).decisions).toHaveLength(0);
    expect((await h.service.getNodeBrief(h.nate, { id: t.hud })).decisions).toHaveLength(0);

    const events = await h.service.listEvents(h.nate, { nodeId: t.hud });
    expect(events.find((e) => e.kind === 'message.deleted')?.payload).toMatchObject({
      was_decision: true,
    });
  });
});

describe('the descendant digest', () => {
  it('is off by default and toggling it emits an event', async () => {
    const t = await tree();
    expect((await h.service.getChannelSettings(h.nate, { id: t.game })).digestDescendants).toBe(
      false,
    );

    const changed = await h.service.setChannelDigest(h.nate, {
      node: { id: t.game },
      digestDescendants: true,
    });
    expect(changed.settings.digestDescendants).toBe(true);

    const events = await h.service.listEvents(h.nate, { nodeId: t.game });
    expect(events.find((e) => e.kind === 'channel.digest.changed')?.payload).toMatchObject({
      channel_id: t.game,
      digest_descendants: true,
    });

    expect((await h.service.getChannelSettings(h.nate, { id: t.game })).digestDescendants).toBe(
      true,
    );
  });

  it('reports the opt-in with the rollup, so a client knows whether to merge it', async () => {
    const t = await tree();
    await h.service.postMessage(h.nate, { channel: { id: t.hud }, body: text('deep') });

    const before = await h.service.getChannelDigest(h.nate, { id: t.game });
    expect(before.digestDescendants).toBe(false);
    await h.service.setChannelDigest(h.nate, {
      node: { id: t.game },
      digestDescendants: true,
    });
    const after = await h.service.getChannelDigest(h.nate, { id: t.game });
    expect(after.digestDescendants).toBe(true);
    // The entries are the same either way: the flag governs merging, not availability.
    expect(after.entries.map((e) => e.message.id)).toEqual(before.entries.map((e) => e.message.id));
  });

  it('never merges rows into the parent’s own channel, opted in or not', async () => {
    const t = await tree();
    await h.service.setChannelDigest(h.nate, {
      node: { id: t.game },
      digestDescendants: true,
    });
    await h.service.postMessage(h.nate, { channel: { id: t.hud }, body: text('in the HUD') });
    await h.service.postMessage(h.nate, { channel: { id: t.game }, body: text('in Game') });

    const own = await h.service.listChannelMessages(h.nate, { id: t.game });
    expect(own.messages.map((m) => m.body)).toEqual([text('in Game')]);
  });

  it('respects the subtree boundary and the descendantsOnly switch', async () => {
    const t = await tree();
    await h.service.postMessage(h.nate, { channel: { id: t.game }, body: text('root talk') });
    await h.service.postMessage(h.nate, { channel: { id: t.hud }, body: text('hud talk') });
    await h.service.postMessage(h.nate, { channel: { id: t.inventory }, body: text('inv talk') });

    const underCombat = await h.service.getChannelDigest(h.nate, { id: t.combat });
    expect(underCombat.entries.map((e) => e.channel.path)).toEqual(['Game.Combat.HUD']);

    const underGame = await h.service.getChannelDigest(h.nate, { id: t.game });
    expect(underGame.entries.map((e) => e.channel.path).sort()).toEqual([
      'Game',
      'Game.Combat.HUD',
      'Game.Inventory',
    ]);

    const descendantsOnly = await h.service.getChannelDigest(
      h.nate,
      { id: t.game },
      {
        descendantsOnly: true,
      },
    );
    expect(descendantsOnly.entries.map((e) => e.channel.path).sort()).toEqual([
      'Game.Combat.HUD',
      'Game.Inventory',
    ]);
  });

  it('is newest-first and respects soft deletes', async () => {
    const t = await tree();
    const first = await h.service.postMessage(h.nate, {
      channel: { id: t.hud },
      body: text('one'),
    });
    const second = await h.service.postMessage(h.nate, {
      channel: { id: t.inventory },
      body: text('two'),
    });
    const digest = await h.service.getChannelDigest(h.nate, { id: t.game });
    expect(digest.entries.map((e) => e.message.id)).toEqual([second.message.id, first.message.id]);

    await h.service.deleteMessage(h.nate, { id: second.message.id });
    const after = await h.service.getChannelDigest(h.nate, { id: t.game });
    expect(after.entries.map((e) => e.message.id)).toEqual([first.message.id]);
  });
});

describe('pagination', () => {
  it('walks a channel newest-first with a keyset cursor that does not repeat or skip', async () => {
    const t = await tree();
    const ids: string[] = [];
    for (let i = 0; i < 7; i++) {
      const posted = await h.service.postMessage(h.nate, {
        channel: { id: t.hud },
        body: text(`message ${i}`),
      });
      ids.push(posted.message.id);
    }

    const first = await h.service.listChannelMessages(h.nate, { id: t.hud }, { limit: 3 });
    expect(first.messages).toHaveLength(3);
    expect(first.hasMore).toBe(true);

    // A message posted between the two pages must not shift the second one.
    await h.service.postMessage(h.nate, { channel: { id: t.hud }, body: text('interleaved') });

    const second = await h.service.listChannelMessages(
      h.nate,
      { id: t.hud },
      {
        limit: 3,
        cursor: first.nextCursor!,
      },
    );
    const seen = [...first.messages, ...second.messages].map((m) => m.id);
    expect(new Set(seen).size).toBe(seen.length);
    expect(seen).toEqual([...ids].reverse().slice(0, 6));
  });

  it('walks oldest-first for a client filling a gap', async () => {
    const t = await tree();
    const ids: string[] = [];
    for (let i = 0; i < 4; i++) {
      const posted = await h.service.postMessage(h.nate, {
        channel: { id: t.hud },
        body: text(`m${i}`),
      });
      ids.push(posted.message.id);
    }
    const page = await h.service.listChannelMessages(
      h.nate,
      { id: t.hud },
      {
        order: 'oldest',
        limit: 2,
      },
    );
    expect(page.messages.map((m) => m.id)).toEqual(ids.slice(0, 2));
    const next = await h.service.listChannelMessages(
      h.nate,
      { id: t.hud },
      {
        order: 'oldest',
        limit: 2,
        cursor: page.nextCursor!,
      },
    );
    expect(next.messages.map((m) => m.id)).toEqual(ids.slice(2));
    expect(next.hasMore).toBe(false);
  });

  it('refuses a cursor it did not mint rather than silently answering page one', async () => {
    const t = await tree();
    await expect(
      h.service.listChannelMessages(h.nate, { id: t.hud }, { cursor: 'notacursor' }),
    ).rejects.toBeInstanceOf(ValidationError);
  });
});

describe('read state', () => {
  it('counts what somebody else said and never what you said yourself', async () => {
    const t = await tree();
    await h.service.postMessage(h.agent, { channel: { id: t.hud }, body: text('a') });
    await h.service.postMessage(h.agent, { channel: { id: t.hud }, body: text('b') });
    await h.service.postMessage(h.nate, { channel: { id: t.hud }, body: text('mine') });

    const unread = await h.service.listUnread(h.nate);
    expect(unread).toHaveLength(1);
    expect(unread[0]).toMatchObject({ channelId: t.hud, path: 'Game.Combat.HUD', unread: 2 });
    expect(unread[0]!.lastReadAt).toBeNull();
  });

  it('marks everything read, and the channel drops off the list', async () => {
    const t = await tree();
    await h.service.postMessage(h.agent, { channel: { id: t.hud }, body: text('a') });
    const receipt = await h.service.markChannelRead(h.nate, { channel: { id: t.hud } });

    expect(receipt.unread).toBe(0);
    expect(receipt.lastReadMessageId).not.toBeNull();
    expect(await h.service.listUnread(h.nate)).toEqual([]);

    await h.service.postMessage(h.agent, { channel: { id: t.hud }, body: text('b') });
    const after = await h.service.listUnread(h.nate);
    expect(after[0]!.unread).toBe(1);
    expect(after[0]!.lastReadAt).not.toBeNull();
  });

  it('marks up to a named message and no further', async () => {
    const t = await tree();
    const first = await h.service.postMessage(h.agent, {
      channel: { id: t.hud },
      body: text('a'),
    });
    await h.service.postMessage(h.agent, { channel: { id: t.hud }, body: text('b') });
    await h.service.postMessage(h.agent, { channel: { id: t.hud }, body: text('c') });

    const receipt = await h.service.markChannelRead(h.nate, {
      channel: { id: t.hud },
      messageId: first.message.id,
    });
    expect(receipt.unread).toBe(2);
    expect(receipt.lastReadMessageId).toBe(first.message.id);
  });

  it('is per principal', async () => {
    const t = await tree();
    await h.service.postMessage(h.agent, { channel: { id: t.hud }, body: text('a') });
    await h.service.markChannelRead(h.nate, { channel: { id: t.hud } });

    expect(await h.service.listUnread(h.nate)).toEqual([]);
    // The agent wrote it, so it is not unread for the agent either — but a third principal is
    // behind on it.
    const mem = await ensurePrincipal(h.db, {
      kind: 'human',
      handle: 'mem',
      displayName: 'Mem',
      role: 'member',
    });
    expect((await h.service.listUnread(mem))[0]).toMatchObject({ unread: 1 });
  });

  it('excludes deleted messages from the count', async () => {
    const t = await tree();
    const posted = await h.service.postMessage(h.agent, {
      channel: { id: t.hud },
      body: text('a'),
    });
    await h.service.deleteMessage(h.agent, { id: posted.message.id });
    expect(await h.service.listUnread(h.nate)).toEqual([]);
  });

  it('restricts to a subtree on request', async () => {
    const t = await tree();
    await h.service.postMessage(h.agent, { channel: { id: t.hud }, body: text('hud') });
    await h.service.postMessage(h.agent, { channel: { id: t.inventory }, body: text('inv') });

    const all = await h.service.listUnread(h.nate);
    expect(all).toHaveLength(2);

    const combatOnly = await h.service.listUnread(h.nate, { under: 'Game.Combat' });
    expect(combatOnly.map((c) => c.path)).toEqual(['Game.Combat.HUD']);
  });

  it('refuses to mark read against a message in another channel', async () => {
    const t = await tree();
    const elsewhere = await h.service.postMessage(h.nate, {
      channel: { id: t.inventory },
      body: text('x'),
    });
    await expect(
      h.service.markChannelRead(h.nate, {
        channel: { id: t.hud },
        messageId: elsewhere.message.id,
      }),
    ).rejects.toBeInstanceOf(ValidationError);
  });

  it('marks an empty channel read without inventing a message', async () => {
    const t = await tree();
    const receipt = await h.service.markChannelRead(h.nate, { channel: { id: t.hud } });
    expect(receipt.lastReadMessageId).toBeNull();
    expect(receipt.unread).toBe(0);
  });
});

describe('errors', () => {
  it('404s an unknown message rather than pretending it is empty', async () => {
    await tree();
    await expect(
      h.service.getMessage(h.nate, '00000000-0000-0000-0000-0000000000ff'),
    ).rejects.toBeInstanceOf(NotFoundError);
  });

  it('refuses to supersede a message that is not a decision', async () => {
    const t = await tree();
    const a = await h.service.postMessage(h.nate, { channel: { id: t.hud }, body: text('a') });
    const b = await h.service.postMessage(h.nate, { channel: { id: t.hud }, body: text('b') });
    await expect(
      h.service.decideMessage(h.nate, { id: b.message.id, supersedes: a.message.id }),
    ).rejects.toBeInstanceOf(ValidationError);
  });
});
