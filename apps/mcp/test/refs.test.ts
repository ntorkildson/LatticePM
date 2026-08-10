import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ensurePrincipal } from '@lattice/core';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { createMcpHarness, resultJson, resultText, type McpHarness } from './helpers/harness.js';
import { seedStudioTree } from './helpers/fixture.js';

/**
 * Addressing (§7.3). A path is what an agent types and a UUID is what the database means, and
 * every tool takes either without being told which.
 *
 * The alias case is the one that earns its keep: an agent's standing instruction, written weeks
 * ago, names `Game.Inventory.UI`. Someone reorganises. The instruction must still land on the
 * right node, and the agent must be able to tell that it did.
 */
describe('node references', () => {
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

  it('takes a path or a UUID interchangeably, on every tool that takes a node', async () => {
    const byPath = resultJson(
      await client.callTool({ name: 'node_get', arguments: { node: 'Game.Inventory.UI' } }),
    );
    const id = byPath.id as string;
    expect(id).toMatch(/^[0-9a-f-]{36}$/);

    const byId = resultJson(await client.callTool({ name: 'node_get', arguments: { node: id } }));
    expect(byId).toEqual(byPath);

    const briefByPath = resultJson(
      await client.callTool({
        name: 'node_brief',
        arguments: { node: 'Game.Inventory.UI', activityLimit: 0 },
      }),
    );
    const briefById = resultJson(
      await client.callTool({ name: 'node_brief', arguments: { node: id, activityLimit: 0 } }),
    );
    expect(briefById).toEqual(briefByPath);

    // And on the write path: a child created under a UUID parent lands where the path says.
    const created = resultJson(
      await client.callTool({
        name: 'node_create',
        arguments: { parent: id, title: 'Tooltip', kind: 'task' },
      }),
    );
    expect(created.path).toBe('Game.Inventory.UI.Tooltip');

    // And on the outline.
    expect(
      resultText(await client.callTool({ name: 'tree', arguments: { root: id, depth: 0 } })),
    ).toContain('Game.Inventory.UI');
  });

  it('resolves a stale path through the alias table, and says that it did', async () => {
    await harness.service.moveNode(harness.nate, {
      node: { path: 'Game.Inventory' },
      newParent: { path: 'Tech' },
    });

    // The old path an agent memorised weeks ago.
    const node = resultJson(
      await client.callTool({ name: 'node_get', arguments: { node: 'Game.Inventory.UI' } }),
    );
    expect(node.path).toBe('Tech.Inventory.UI');
    expect(node.resolvedFromAlias).toBe('Game.Inventory.UI');

    const brief = resultJson(
      await client.callTool({
        name: 'node_brief',
        arguments: { node: 'Game.Inventory.UI.DragDrop', activityLimit: 0 },
      }),
    );
    expect(brief.path).toBe('Tech.Inventory.UI.DragDrop');
    expect(brief.resolvedFromAlias).toBe('Game.Inventory.UI.DragDrop');

    // A UUID never goes stale in the first place, which is why edges and events store those.
    const byId = resultJson(
      await client.callTool({ name: 'node_get', arguments: { node: node.id as string } }),
    );
    expect(byId).not.toHaveProperty('resolvedFromAlias');
  });

  it('refuses a reference that is neither, with a message that says what a reference is', async () => {
    const result = await client.callTool({
      name: 'node_get',
      arguments: { node: 'not a path!' },
    });
    expect(result.isError).toBe(true);
    const error = resultJson(result);
    expect(error.error).toBe('validation');
    expect(error.message).toContain('neither a UUID nor a valid dot path');
  });

  it('reports a missing node as not_found, not as an empty answer', async () => {
    const result = await client.callTool({
      name: 'node_get',
      arguments: { node: 'Game.Nope.Missing' },
    });
    expect(result.isError).toBe(true);
    expect(resultJson(result).error).toBe('not_found');
  });
});
