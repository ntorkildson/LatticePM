import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ensurePrincipal } from '@lattice/core';
import type { Principal } from '@lattice/schema';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { createMcpHarness, resultJson, type McpHarness } from './helpers/harness.js';
import { seedStudioTree } from './helpers/fixture.js';

/**
 * `node_update`, and the two fields on it that cost a different permission.
 *
 * M3 gave a node an owner AND a PM, and made both of them `assign` rather than `write` — the verb
 * had been in the `Action` union since M1 with no call site, which made it decorative. The tool
 * exposes both fields in one patch precisely so that the distinction is visible: a credential
 * that may do the work here does not automatically get to decide whose work it is.
 */
describe('node_update', () => {
  let harness: McpHarness;
  let client: Client;
  let dana: Principal;

  beforeAll(async () => {
    harness = await createMcpHarness();
  });

  afterAll(async () => {
    await harness.close();
  });

  beforeEach(async () => {
    await harness.reset();
    dana = await ensurePrincipal(harness.db, {
      kind: 'human',
      handle: 'dana',
      displayName: 'Dana',
    });
    await seedStudioTree(harness.service, harness.nate, dana);
    client = await harness.connectAs(harness.nate);
  });

  it('patches plain fields, and reports honestly when nothing changed', async () => {
    const changed = resultJson(
      await client.callTool({
        name: 'node_update',
        arguments: {
          node: 'Game.Inventory.Persistence',
          title: 'Save and load',
          objective: 'Inventory survives a quit.',
          progress: 25,
          ext: { jira: 'INV-12' },
        },
      }),
    );
    expect(changed.path).toBe('Game.Inventory.Persistence');
    expect(changed.changed).toBe(true);

    const node = resultJson(
      await client.callTool({
        name: 'node_get',
        arguments: { node: 'Game.Inventory.Persistence' },
      }),
    );
    expect(node.title).toBe('Save and load');
    expect(node.progress).toBe(25);
    expect(node.ext).toEqual({ jira: 'INV-12' });
    // The path did not change: renaming the TITLE is not renaming the node.
    expect(node.path).toBe('Game.Inventory.Persistence');

    // Sending values the node already holds writes nothing and says so. Reporting a change
    // nobody made is how an agent concludes it has finished a job it has not started.
    const again = resultJson(
      await client.callTool({
        name: 'node_update',
        arguments: { node: 'Game.Inventory.Persistence', title: 'Save and load' },
      }),
    );
    expect(again.changed).toBe(false);
    expect(again.eventSeqs).toEqual([]);
  });

  it('clears a nullable field with an explicit null, which an omitted key cannot do', async () => {
    const cleared = resultJson(
      await client.callTool({
        name: 'node_update',
        arguments: { node: 'Game.Inventory.UI', objective: null, progress: null },
      }),
    );
    expect(cleared.changed).toBe(true);

    const node = resultJson(
      await client.callTool({ name: 'node_get', arguments: { node: 'Game.Inventory.UI' } }),
    );
    expect(node.objective).toBeUndefined();
    expect(node.progress).toBeUndefined();
  });

  it('takes an assignee and a PM by handle, and the brief renders both', async () => {
    await client.callTool({
      name: 'node_update',
      arguments: { node: 'Game.Inventory', assignee: 'dana', pm: 'nate' },
    });

    const brief = resultJson(
      await client.callTool({ name: 'node_brief', arguments: { node: 'Game.Inventory' } }),
    );
    expect(brief.assignee).toMatchObject({ handle: 'dana', kind: 'human' });
    // The PM is rendered — this phase's call. "Who owns the work" and "who is driving it" are
    // different questions, and an agent that cannot see the second one asks the wrong person.
    expect(brief.pm).toMatchObject({ handle: 'nate', kind: 'human' });

    // And null clears it, the same as any other nullable field.
    await client.callTool({
      name: 'node_update',
      arguments: { node: 'Game.Inventory', pm: null },
    });
    const after = resultJson(
      await client.callTool({ name: 'node_brief', arguments: { node: 'Game.Inventory' } }),
    );
    expect(after.pm).toBeUndefined();
    expect(after.assignee).toMatchObject({ handle: 'dana' });
  });

  it('refuses an assignment from a credential that holds write but not assign', async () => {
    // A contractor with a `write` grant over the subtree and no `assign` grant. This is the case
    // the verb exists for, and the tightening it represents: before M3 this patch would have
    // succeeded because assignment was authorized as `write`.
    const contractor = await ensurePrincipal(harness.db, {
      kind: 'agent',
      handle: 'inv-helper',
      displayName: 'Inventory Helper',
      role: 'contractor',
    });
    await harness.service.createPathGrant(harness.nate, {
      principalId: contractor.id,
      node: { path: 'Game.Inventory' },
      actions: ['write'],
    });
    const helper = await harness.connectAs(contractor);

    const wrote = await helper.callTool({
      name: 'node_update',
      arguments: { node: 'Game.Inventory.UI', objective: 'Allowed: this is write.' },
    });
    expect(wrote.isError).toBeFalsy();

    const assigned = await helper.callTool({
      name: 'node_update',
      arguments: { node: 'Game.Inventory.UI', assignee: 'dana' },
    });
    expect(assigned.isError).toBe(true);
    expect(resultJson(assigned).error).toBe('forbidden');
    expect(String(resultJson(assigned).message)).toContain('assign');

    // whoami says so up front, which is the whole reason it reports per verb: the agent could
    // have known without the failed call.
    const me = resultJson(await helper.callTool({ name: 'whoami', arguments: {} })) as Record<
      string,
      unknown
    >;
    expect(me.pathGrants).toEqual([{ path: 'Game.Inventory', actions: ['write'] }]);
    const authority = me.authority as Record<string, unknown>;
    expect(authority.write).toEqual(['Game.Inventory']);
    expect(authority.assign).toBe('nothing');
    expect(authority.post).toBe('the whole tree');
  });

  it('renames through node_move, leaving the old path resolving', async () => {
    const moved = resultJson(
      await client.callTool({
        name: 'node_move',
        arguments: { node: 'Game.Inventory.Persistence', newSlug: 'Saves' },
      }),
    );
    expect(moved.from).toBe('Game.Inventory.Persistence');
    expect(moved.to).toBe('Game.Inventory.Saves');
    expect(moved.pathsRewritten).toBe(1);

    // §7.3: the old path still lands on the node, and the answer says that it did.
    const stale = resultJson(
      await client.callTool({
        name: 'node_get',
        arguments: { node: 'Game.Inventory.Persistence' },
      }),
    );
    expect(stale.path).toBe('Game.Inventory.Saves');
    expect(stale.resolvedFromAlias).toBe('Game.Inventory.Persistence');
  });

  it('archives and restores exactly the set one archive hid', async () => {
    const archived = resultJson(
      await client.callTool({ name: 'node_archive', arguments: { node: 'Game.Inventory.UI' } }),
    );
    expect(archived.archived).toBe(4);

    // Gone from the default view, counted nowhere.
    const tree = resultJson(
      await client.callTool({ name: 'node_brief', arguments: { node: 'Game.Inventory' } }),
    );
    expect((tree.children as { count: number }).count).toBe(1);

    const restored = resultJson(
      await client.callTool({ name: 'node_unarchive', arguments: { node: 'Game.Inventory.UI' } }),
    );
    expect(restored.restored).toBe(4);
    const back = resultJson(
      await client.callTool({ name: 'node_brief', arguments: { node: 'Game.Inventory' } }),
    );
    expect((back.children as { count: number }).count).toBe(2);
  });

  it('creates and deletes an edge, addressed by the id the brief hands out', async () => {
    const created = resultJson(
      await client.callTool({
        name: 'edge_create',
        arguments: {
          kind: 'blocks',
          src: 'Game.Inventory.Persistence',
          dst: 'Game.Inventory.UI.DragDrop',
          note: 'needs the save format first',
        },
      }),
    );
    expect(created.kind).toBe('blocks');

    const brief = resultJson(
      await client.callTool({
        name: 'node_brief',
        arguments: { node: 'Game.Inventory.UI.DragDrop' },
      }),
    );
    const blockers = brief.blockers as { edgeId: string; path: string; note: string }[];
    expect(blockers).toHaveLength(1);
    expect(blockers[0]?.edgeId).toBe(created.id);
    expect(blockers[0]?.note).toBe('needs the save format first');

    const deleted = await client.callTool({
      name: 'edge_delete',
      arguments: { id: blockers[0]?.edgeId },
    });
    expect(deleted.isError).toBeFalsy();

    const after = resultJson(
      await client.callTool({
        name: 'node_brief',
        arguments: { node: 'Game.Inventory.UI.DragDrop' },
      }),
    );
    expect(after.blockers).toBeUndefined();
  });

  it('refuses a state outside the workflow with the list of states that are in it', async () => {
    const result = await client.callTool({
      name: 'node_set_state',
      arguments: { node: 'Game.Inventory.Persistence', state: 'approved' },
    });
    expect(result.isError).toBe(true);
    const error = resultJson(result);
    expect(error.error).toBe('invalid_state');
    // Recoverable without a second call: the message names what would have worked.
    expect(String(error.message)).toContain('approved');
    expect(JSON.stringify(error.details)).toContain('active');
  });
});
