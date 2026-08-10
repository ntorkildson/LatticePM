import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ensurePrincipal } from '@lattice/core';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { createMcpHarness, resultJson, type McpHarness } from './helpers/harness.js';
import { seedStudioTree } from './helpers/fixture.js';

describe('node_create', () => {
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

  it('creates a node in the initial state of the workflow its kind resolves to', async () => {
    const task = resultJson(
      await client.callTool({
        name: 'node_create',
        arguments: { parent: 'Game.Inventory', title: 'StackSplit', kind: 'task' },
      }),
    );
    // `task` uses the basic workflow, whose initial state is `idea`.
    expect(task).toMatchObject({
      path: 'Game.Inventory.StackSplit',
      kind: 'task',
      state: 'idea',
      category: 'open',
    });
    // The channel exists already: created in the same transaction, id equal to the node id.
    expect(task.channelId).toBe(task.id);
    expect(task.eventSeq).toMatch(/^\d+$/);

    const bug = resultJson(
      await client.callTool({
        name: 'node_create',
        arguments: { parent: 'Game.Inventory', title: 'StackSplitCrash', kind: 'bug' },
      }),
    );
    // `bug` uses the engineering workflow, whose initial state is spelled differently. Nothing in
    // the MCP layer knows either name — both come from the registry.
    expect(bug).toMatchObject({ state: 'todo', category: 'open' });
  });

  it('accepts an override state, and refuses one the workflow does not contain', async () => {
    const created = resultJson(
      await client.callTool({
        name: 'node_create',
        arguments: {
          parent: 'Game.Inventory',
          title: 'Hotfix',
          kind: 'bug',
          state: 'in_review',
          objective: 'Ship the stack-split fix.',
          assignee: 'dana',
        },
      }),
    );
    expect(created).toMatchObject({ state: 'in_review', category: 'active' });

    const brief = resultJson(
      await client.callTool({ name: 'node_brief', arguments: { node: created.path as string } }),
    );
    expect(brief.objective).toBe('Ship the stack-split fix.');
    expect(brief.assignee).toMatchObject({ handle: 'dana' });

    const rejected = await client.callTool({
      name: 'node_create',
      arguments: { parent: 'Game.Inventory', title: 'Wrong', kind: 'task', state: 'in_review' },
    });
    expect(rejected.isError).toBe(true);
    const error = resultJson(rejected);
    expect(error.error).toBe('invalid_state');
    // The list of valid states rides along, so the agent's next call is right.
    expect((error.details as { validStates: string[] }).validStates).toContain('active');
  });

  it('refuses an unregistered kind and names the registered ones', async () => {
    const result = await client.callTool({
      name: 'node_create',
      arguments: { parent: 'Game', title: 'Shader', kind: 'shader' },
    });
    expect(result.isError).toBe(true);
    const error = resultJson(result);
    expect(error.error).toBe('validation');
    expect((error.details as { validKinds: string[] }).validKinds).toContain('task');
  });

  it('creates a root when no parent is given, because there is no fixed set of roots (D1)', async () => {
    const created = resultJson(
      await client.callTool({ name: 'node_create', arguments: { title: 'Ops', kind: 'area' } }),
    );
    expect(created.path).toBe('Ops');
  });

  it('reports a sibling slug collision as a conflict, with the path that already holds it', async () => {
    const result = await client.callTool({
      name: 'node_create',
      arguments: { parent: 'Game.Inventory', title: 'UI', kind: 'task' },
    });
    expect(result.isError).toBe(true);
    const error = resultJson(result);
    expect(error.error).toBe('conflict');
    expect((error.details as { existingPath: string }).existingPath).toBe('Game.Inventory.UI');
  });
});
