import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ensurePrincipal } from '@lattice/core';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { createMcpHarness, resultJson, type McpHarness } from './helpers/harness.js';
import { seedStudioTree } from './helpers/fixture.js';

/**
 * `lens_create` and `lens_eval`.
 *
 * The evaluator is proved in `packages/core`; what is proved here is the two things that are the
 * TOOL's job rather than the service's. First, that the result is SHAPED (§8.1): the counts come
 * first and one page of rows follows, so an agent can answer "how is UI going" without paging.
 * Second, that a clause the evaluator could not apply is an ERROR here rather than a note on the
 * side — a UI can render a warning beside a list, and a tool result has no beside.
 */
describe('lens tools', () => {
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

  it('creates a lens with a channel, and refuses a query that does not parse', async () => {
    const created = resultJson(
      await client.callTool({
        name: 'lens_create',
        arguments: {
          title: 'UI',
          query: 'facet:system=ui -state:dropped',
          groupBy: 'path:2',
          pinned: true,
        },
      }),
    );
    expect(created).toMatchObject({ path: 'UI', groupBy: 'path:2', pinned: true });
    expect(created.channelId).toBe(created.id);

    const broken = await client.callTool({
      name: 'lens_create',
      arguments: { title: 'Broken', query: 'is:sideways' },
    });
    expect(broken.isError).toBe(true);
    expect(JSON.stringify(broken.content)).toContain('unknown-is-value');
  });

  it('leads with the counts and follows with a page of rows', async () => {
    await client.callTool({
      name: 'lens_create',
      arguments: { title: 'Inventory', slug: 'Inventory', query: 'in:Game.Inventory' },
    });

    const result = resultJson(
      await client.callTool({ name: 'lens_eval', arguments: { lens: 'Inventory', limit: 2 } }),
    );

    // Six nodes under Game.Inventory, in four different literal states rolling up to three
    // categories. The counts describe all six; the rows are the two that were asked for.
    expect(result).toMatchObject({ lens: 'Inventory', total: 6 });
    expect(result.byCategory).toMatchObject({ total: 6 });
    expect(result.rows).toHaveLength(2);
    expect(result.hasMore).toBe(true);
    expect(typeof result.cursor).toBe('string');
  });

  it('runs an inline query with a grouping override', async () => {
    const result = resultJson(
      await client.callTool({
        name: 'lens_eval',
        arguments: { query: 'in:Game.Inventory.UI', groupBy: 'state', limit: 50 },
      }),
    );
    const groups = result.groups as { group: string; byCategory: Record<string, number> }[];
    expect(new Set(groups.map((group) => group.group))).toEqual(
      new Set(['active', 'blocked', 'done']),
    );
    // Two nodes are `active` — the UI task and ControllerNav — and both roll up as `active`.
    expect(groups.find((group) => group.group === 'active')!.byCategory).toMatchObject({
      active: 2,
    });
  });

  it('carries each row’s edges, so blockers need no second call', async () => {
    const result = resultJson(
      await client.callTool({
        name: 'lens_eval',
        arguments: { query: 'in:Game.Inventory.UI', limit: 50 },
      }),
    );
    const rows = result.rows as {
      path: string;
      edges?: { kind: string; direction: string; path: string }[];
    }[];
    const ui = rows.find((row) => row.path === 'Game.Inventory.UI')!;
    expect(ui.edges).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'blocks',
          direction: 'in',
          path: 'Tech.Pipeline.AssetImport',
        }),
      ]),
    );
  });

  it('ESCALATES an unevaluable clause instead of returning a superset', async () => {
    const result = await client.callTool({
      name: 'lens_eval',
      arguments: { query: 'in:Game /Drag/' },
    });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain('could not be evaluated');
  });

  it('refuses both a lens and a query, and neither', async () => {
    for (const args of [{}, { lens: 'UI', query: 'in:Game' }]) {
      const result = await client.callTool({ name: 'lens_eval', arguments: args });
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result.content)).toContain('exactly one');
    }
  });

  it('excludes lenses from results unless the query asks for them', async () => {
    await client.callTool({
      name: 'lens_create',
      arguments: { title: 'Everything', slug: 'Everything', query: 'is:live' },
    });

    const excluded = resultJson(
      await client.callTool({ name: 'lens_eval', arguments: { lens: 'Everything', limit: 50 } }),
    );
    expect((excluded.rows as { kind: string }[]).some((row) => row.kind === 'lens')).toBe(false);

    const included = resultJson(
      await client.callTool({ name: 'lens_eval', arguments: { query: 'kind:lens', limit: 50 } }),
    );
    expect((included.rows as { kind: string }[]).every((row) => row.kind === 'lens')).toBe(true);
    expect((included.rows as unknown[]).length).toBe(1);
  });

  it('names the cycle when two lenses reference each other', async () => {
    await client.callTool({
      name: 'lens_create',
      arguments: { title: 'A', slug: 'A', query: 'is:open' },
    });
    await client.callTool({
      name: 'lens_create',
      arguments: { title: 'B', slug: 'B', query: 'lens:A' },
    });
    // An agent may edit a lens: changing a view changes no work, so it is not gated.
    await harness.service.updateLens(harness.nate, { path: 'A' }, { query: 'lens:B' });

    const result = await client.callTool({ name: 'lens_eval', arguments: { lens: 'A' } });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain('references itself');
  });
});
