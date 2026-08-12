import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ensurePrincipal } from '@lattice/core';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { createMcpHarness, resultJson, type McpHarness } from './helpers/harness.js';
import { seedStudioTree } from './helpers/fixture.js';

/**
 * The chat surface an agent can actually use.
 *
 * M2 built messages, `#path` references, and Decisions, and shipped zero MCP tools for any of it.
 * The consequence was not "chat is missing a feature": an agent could do work nobody could find
 * the reason for, and — after M3 — could file a proposal into a channel it had no way to read the
 * answer in.
 *
 * The round trip is what these tests assert, in both directions and through the real transport,
 * because the point of the tools is that a sentence written by an agent and a sentence written by
 * a person are the same kind of object in the same channel.
 */
describe('chat tools', () => {
  let harness: McpHarness;
  let agent: Client;
  let human: Client;

  beforeAll(async () => {
    harness = await createMcpHarness();
  });

  afterAll(async () => {
    await harness.close();
  });

  beforeEach(async () => {
    await harness.reset();
    const dana = await ensurePrincipal(harness.db, {
      kind: 'human',
      handle: 'dana',
      displayName: 'Dana',
    });
    await seedStudioTree(harness.service, harness.nate, dana);
    agent = await harness.connectAs(harness.agent);
    human = await harness.connectAs(harness.nate);
  });

  it('round-trips a message between the agent and a human, with handles rather than ids', async () => {
    const posted = resultJson(
      await agent.callTool({
        name: 'message_post',
        arguments: {
          node: 'Game.Inventory.UI',
          text: 'Controller nav is blocked on SVG import.',
        },
      }),
    );
    expect(typeof posted.id).toBe('string');
    expect(posted.eventSeq).toBeTruthy();

    await human.callTool({
      name: 'message_post',
      arguments: { node: 'Game.Inventory.UI', text: 'Chased it, landing tomorrow.' },
    });

    const page = resultJson(
      await agent.callTool({
        name: 'messages_list',
        arguments: { node: 'Game.Inventory.UI', order: 'oldest' },
      }),
    );
    const messages = page.messages as { author: string; text: string; id: string }[];
    expect(messages.map((message) => message.author)).toEqual(['inv-pm', 'nate']);
    expect(messages[0]?.text).toBe('Controller nav is blocked on SVG import.');
    expect(messages[1]?.text).toBe('Chased it, landing tomorrow.');
    // The body is a block array in the database; an agent reads the sentence, not the blocks.
    expect(messages[0]).not.toHaveProperty('body');
  });

  it('resolves #path references without reimplementing the parser, and reports the ones that miss', async () => {
    const posted = resultJson(
      await agent.callTool({
        name: 'message_post',
        arguments: {
          node: 'Game.Inventory.UI',
          text: 'Waiting on #Tech.Pipeline.AssetImport before #Game.Inventory.Persistence can start. Not #1234, and not #Game.Nope either.',
        },
      }),
    );

    // Both real paths resolved, in the order they were typed.
    expect(posted.references).toEqual(['Tech.Pipeline.AssetImport', 'Game.Inventory.Persistence']);
    // `#1234` is issue-tracker muscle memory and must never resolve to a node named 1234, so the
    // parser never offers it — which is why it is absent here rather than listed as unresolved.
    expect(posted.unresolvedReferences).toEqual(['#Game.Nope']);

    // The reference is real: it is visible from the node that was mentioned, not just from the
    // channel it was typed in.
    const inbound = await harness.service.listInboundReferences(harness.nate, {
      path: 'Tech.Pipeline.AssetImport',
    });
    expect(inbound.references).toHaveLength(1);
    expect(inbound.references[0]?.source.path).toBe('Game.Inventory.UI');
    expect(inbound.references[0]?.reference.refText).toBe('#Tech.Pipeline.AssetImport');
  });

  it('replies in a thread and reads that thread back', async () => {
    const root = resultJson(
      await human.callTool({
        name: 'message_post',
        arguments: { node: 'Game.Inventory.UI', text: 'Do we ship controller nav in the slice?' },
      }),
    );

    await agent.callTool({
      name: 'message_post',
      arguments: {
        node: 'Game.Inventory.UI',
        text: 'It is blocked, so probably not.',
        replyTo: root.id,
      },
    });

    // The top level does not include replies: a reply read out of its thread is out of context.
    const top = resultJson(
      await agent.callTool({ name: 'messages_list', arguments: { node: 'Game.Inventory.UI' } }),
    );
    expect((top.messages as unknown[]).length).toBe(1);

    const thread = resultJson(
      await agent.callTool({
        name: 'messages_list',
        arguments: { node: 'Game.Inventory.UI', thread: root.id },
      }),
    );
    const replies = thread.messages as { text: string; replyTo: string }[];
    expect(replies).toHaveLength(1);
    expect(replies[0]?.replyTo).toBe(root.id);
    expect(replies[0]?.text).toContain('blocked');
  });

  it('pages a channel with an opaque cursor rather than an offset', async () => {
    for (let index = 0; index < 5; index += 1) {
      await agent.callTool({
        name: 'message_post',
        arguments: { node: 'Game.Inventory.UI', text: `note ${index}` },
      });
    }

    const first = resultJson(
      await agent.callTool({
        name: 'messages_list',
        arguments: { node: 'Game.Inventory.UI', order: 'oldest', limit: 2 },
      }),
    );
    expect((first.messages as unknown[]).length).toBe(2);
    expect(first.hasMore).toBe(true);
    expect(typeof first.nextCursor).toBe('string');

    const second = resultJson(
      await agent.callTool({
        name: 'messages_list',
        arguments: {
          node: 'Game.Inventory.UI',
          order: 'oldest',
          limit: 2,
          cursor: first.nextCursor,
        },
      }),
    );
    const texts = (second.messages as { text: string }[]).map((message) => message.text);
    expect(texts).toEqual(['note 2', 'note 3']);

    // The last page ends without a `hasMore` key at all, which is the house rule: no key means
    // nothing there, so an agent never has to distinguish `false` from absent.
    const last = resultJson(
      await agent.callTool({
        name: 'messages_list',
        arguments: {
          node: 'Game.Inventory.UI',
          order: 'oldest',
          limit: 2,
          cursor: second.nextCursor,
        },
      }),
    );
    expect((last.messages as { text: string }[]).map((m) => m.text)).toEqual(['note 4']);
    expect(last).not.toHaveProperty('hasMore');
  });

  it('reads pinned Decisions, which are messages a human promoted', async () => {
    const said = resultJson(
      await human.callTool({
        name: 'message_post',
        arguments: {
          node: 'Game.Inventory.UI',
          text: 'Grid stays 6x5 for the slice. Revisit after playtest.',
        },
      }),
    );
    // Promotion is a human editorial act on the node, not something an agent proposes; the tool
    // surface has no `message_decide` and this uses the service the way the web client does.
    await harness.service.decideMessage(harness.nate, {
      id: said.id,
      note: 'Locked for the vertical slice.',
    });
    await agent.callTool({
      name: 'message_post',
      arguments: { node: 'Game.Inventory.UI', text: 'Noted, sizing the grid at 6x5.' },
    });

    const decisions = resultJson(
      await agent.callTool({ name: 'decisions_list', arguments: { node: 'Game.Inventory.UI' } }),
    );
    const list = decisions.decisions as Record<string, unknown>[];
    expect(list).toHaveLength(1);
    expect(list[0]?.text).toContain('6x5');
    expect(list[0]?.decidedBy).toBe('nate');
    expect(list[0]?.decisionNote).toBe('Locked for the vertical slice.');

    // And the same Decision shows up in the brief, which is where an agent orienting on the node
    // meets it without having to know decisions_list exists.
    const brief = resultJson(
      await agent.callTool({ name: 'node_brief', arguments: { node: 'Game.Inventory.UI' } }),
    );
    expect((brief.decisions as unknown[]).length).toBe(1);

    // Rolled up from a leaf to the area it belongs to, with no copying.
    const rolled = resultJson(
      await agent.callTool({
        name: 'decisions_list',
        arguments: { node: 'Game', includeDescendants: true },
      }),
    );
    expect((rolled.decisions as unknown[]).length).toBe(1);
  });

  it('lets a contractor comment where it may not write', async () => {
    // `post` is open to every principal on purpose: a contractor who can see a node and cannot
    // say anything about it mails somebody instead, and the reason the node is in the state it is
    // stops being in the system.
    const contractor = await ensurePrincipal(harness.db, {
      kind: 'agent',
      handle: 'audio-bot',
      displayName: 'Audio Bot',
      role: 'contractor',
    });
    const client = await harness.connectAs(contractor);

    const posted = await client.callTool({
      name: 'message_post',
      arguments: { node: 'Game.Inventory.UI', text: 'The import path here also affects audio.' },
    });
    expect(posted.isError).toBeFalsy();

    const write = await client.callTool({
      name: 'node_update',
      arguments: { node: 'Game.Inventory.UI', objective: 'Mine now.' },
    });
    expect(write.isError).toBe(true);
    expect(resultJson(write).error).toBe('forbidden');
  });
});
