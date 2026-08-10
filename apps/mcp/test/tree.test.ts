import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ensurePrincipal } from '@lattice/core';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { createMcpHarness, resultText, type McpHarness } from './helpers/harness.js';
import { seedStudioTree } from './helpers/fixture.js';

describe('tree', () => {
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

  it('respects the depth limit', async () => {
    const shallow = resultText(
      await client.callTool({ name: 'tree', arguments: { root: 'Game', depth: 1 } }),
    );
    expect(shallow).toContain('Game');
    expect(shallow).toContain('Inventory');
    expect(shallow).not.toContain('UI  task');
    expect(shallow).not.toContain('DragDrop');

    const deep = resultText(
      await client.callTool({ name: 'tree', arguments: { root: 'Game', depth: 3 } }),
    );
    expect(deep).toContain('DragDrop');
  });

  it('rolls up every descendant by category, past the depth limit', async () => {
    const outline = resultText(
      await client.callTool({ name: 'tree', arguments: { root: 'Game', depth: 1 } }),
    );

    // Game has 6 descendants: Inventory, UI, DragDrop, ControllerNav, IconSet, Persistence.
    // 1 blocked, 3 active, 1 open, 1 done — counted even though depth 1 hides most of them.
    const gameLine = outline.split('\n')[0] ?? '';
    expect(gameLine).toContain('[1 blocked, 3 active, 1 open, 1 done]');

    // The collapsed branch says so, rather than looking like a leaf.
    const inventoryLine = outline.split('\n')[1] ?? '';
    expect(inventoryLine).toContain('1 blocked, 2 active, 1 open, 1 done');
    expect(inventoryLine).toContain('collapsed');
  });

  it('counts by category, not by literal state', async () => {
    // Two workflows, two vocabularies, one rollup. A `bug` uses the engineering workflow, whose
    // active states are `in_progress` and `in_review` — neither is spelled `active`.
    await harness.service.createNode(harness.nate, {
      parent: { path: 'Game.Inventory' },
      title: 'StackSplitCrash',
      kind: 'bug',
    });
    await harness.service.setState(harness.nate, {
      node: { path: 'Game.Inventory.StackSplitCrash' },
      state: 'in_review',
    });

    const outline = resultText(
      await client.callTool({ name: 'tree', arguments: { root: 'Game.Inventory', depth: 0 } }),
    );
    // 1 blocked, 3 active (UI, ControllerNav, StackSplitCrash/in_review), 1 open, 1 done —
    // three different literal states rolled into `active`, from two different workflows.
    expect(outline).toContain('[1 blocked, 3 active, 1 open, 1 done, collapsed]');
  });

  it('is an outline: one line per node, slug-relative, with kind, state, assignee, title', async () => {
    const outline = resultText(
      await client.callTool({ name: 'tree', arguments: { root: 'Game.Inventory.UI', depth: 1 } }),
    );
    const lines = outline.split('\n');

    // The root carries its full path; children carry their slug, because the path is the indent.
    expect(lines[0]).toMatch(/^Game\.Inventory\.UI {2}task\/active {2}@dana/);
    expect(lines.some((line) => line.startsWith('  DragDrop  task/blocked  @dana'))).toBe(true);

    // No JSON, no ids, no sortKey, no timestamps: an agent picking where to read next needs none.
    expect(outline).not.toContain('{');
    expect(outline).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}/);
  });

  it('lists the roots when no root is given, because there is no single root (D1)', async () => {
    const outline = resultText(await client.callTool({ name: 'tree', arguments: { depth: 0 } }));
    expect(outline.split('\n')).toHaveLength(2);
    expect(outline).toContain('Game');
    expect(outline).toContain('Tech');
  });

  it('says the tree is empty rather than returning nothing', async () => {
    await harness.reset();
    const empty = await harness.connectAs(harness.agent);
    const outline = resultText(await empty.callTool({ name: 'tree', arguments: {} }));
    expect(outline).toContain('empty');
    expect(outline).toContain('lattice://registry');
  });
});
