import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createNode, ensurePrincipal } from '@lattice/core';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { createMcpHarness, resultJson, type McpHarness } from './helpers/harness.js';
import { seedStudioTree } from './helpers/fixture.js';

interface ChangelogPage {
  events: { seq: string; kind: string; path?: string; actor?: string; what: string }[];
  cursor: string | null;
  more: boolean;
}

describe('changelog', () => {
  let harness: McpHarness;
  let client: Client;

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
    client = await harness.connectAs(harness.agent);
  });

  const changelog = async (args: Record<string, unknown>): Promise<ChangelogPage> =>
    resultJson<ChangelogPage>(await client.callTool({ name: 'changelog', arguments: args }));

  it('cursors correctly across a subtree move', async () => {
    // An agent watching the inventory subtree takes its position.
    const first = await changelog({ scope: 'Game.Inventory', limit: 500 });
    expect(first.events.length).toBeGreaterThan(0);
    const cursor = first.cursor as string;

    // The whole subtree is reorganised under a different root while the agent is away, and work
    // continues inside it afterwards.
    await harness.service.moveNode(harness.nate, {
      node: { path: 'Game.Inventory' },
      newParent: { path: 'Tech' },
    });
    await harness.service.setState(harness.nate, {
      node: { path: 'Tech.Inventory.UI.DragDrop' },
      state: 'active',
    });

    // Scope follows the node, not the path: the same scope argument still works because the
    // service resolves it through the alias table, and the move itself is reported.
    const afterMove = await changelog({ scope: 'Game.Inventory', cursor, limit: 500 });
    const kinds = afterMove.events.map((event) => event.kind);
    expect(kinds).toContain('node.moved');
    expect(kinds).toContain('state.changed');

    // Paths in the feed are current, so an agent can act on them immediately.
    const moved = afterMove.events.find((event) => event.kind === 'node.moved');
    expect(moved?.path).toBe('Tech.Inventory');
    expect(moved?.what).toBe('moved Game.Inventory -> Tech.Inventory');
    const stateChange = afterMove.events.find((event) => event.kind === 'state.changed');
    expect(stateChange?.path).toBe('Tech.Inventory.UI.DragDrop');
    expect(stateChange?.what).toBe('state blocked -> active');

    // Nothing before the cursor comes back twice.
    const seqs = afterMove.events.map((event) => BigInt(event.seq));
    expect(seqs.every((seq) => seq > BigInt(cursor))).toBe(true);

    // The descendant's own events are still in scope after the reparent, addressed by the new
    // path as well as the old one.
    const byNewPath = await changelog({ scope: 'Tech.Inventory', cursor, limit: 500 });
    expect(byNewPath.events.map((event) => event.seq)).toEqual(
      afterMove.events.map((event) => event.seq),
    );
  });

  it('returns a monotonic cursor and treats a gap as nothing at all', async () => {
    const page = await changelog({ limit: 500 });
    const seqs = page.events.map((event) => BigInt(event.seq));
    for (let index = 1; index < seqs.length; index += 1) {
      expect(seqs[index] as bigint).toBeGreaterThan(seqs[index - 1] as bigint);
    }

    // A rolled-back write burns a sequence value: `GENERATED ALWAYS AS IDENTITY` is not
    // transactional. The cursor must survive that, because the alternative is an agent that
    // reports a lost event every time a write failed halfway.
    await expect(
      harness.service.transaction(harness.nate, async (ctx) => {
        await createNode(ctx, {
          parent: { path: 'Game.Inventory' },
          title: 'Doomed',
          kind: 'task',
        });
        throw new Error('rolled back after the event was appended');
      }),
    ).rejects.toThrow('rolled back');

    const after = await changelog({ cursor: page.cursor as string, limit: 500 });
    expect(after.events).toHaveLength(0);
    // An empty page echoes the cursor back, so the next poll is identical to this one.
    expect(after.cursor).toBe(page.cursor);
    expect(after.more).toBe(false);

    await harness.service.setState(harness.nate, {
      node: { path: 'Game.Inventory.Persistence' },
      state: 'active',
    });
    const next = await changelog({ cursor: page.cursor as string, limit: 500 });
    expect(next.events).toHaveLength(1);
    // The gap is real and is not reported anywhere: monotonic, not gapless.
    expect(BigInt(next.events[0]?.seq ?? '0')).toBeGreaterThan(BigInt(page.cursor as string) + 1n);
  });

  it('pages, and says when there may be more', async () => {
    const page = await changelog({ limit: 3 });
    expect(page.events).toHaveLength(3);
    expect(page.more).toBe(true);

    const second = await changelog({ cursor: page.cursor as string, limit: 3 });
    expect(BigInt(second.events[0]?.seq ?? '0')).toBeGreaterThan(BigInt(page.cursor as string));
  });

  it('keeps the raw payload, because a summary cannot answer "changed from what"', async () => {
    const page = await changelog({ scope: 'Game.Inventory.UI.IconSet', limit: 50 });
    const stateChange = page.events.find((event) => event.kind === 'state.changed') as unknown as {
      payload: Record<string, unknown>;
    };
    expect(stateChange.payload).toMatchObject({
      from: 'idea',
      to: 'done',
      from_category: 'open',
      to_category: 'done',
    });
  });
});
