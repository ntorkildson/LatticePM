import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { loadTemplate } from '@lattice/db';
import { templateSchema } from '@lattice/schema';
import { applyTemplate } from '../src/templates.js';
import { allPaths, assertTreeConsistent, createHarness, type Harness } from './helpers/harness.js';

let h: Harness;

beforeAll(async () => {
  h = await createHarness();
});
beforeEach(async () => {
  await h.reset();
});
afterAll(async () => {
  await h.close();
});

describe('starter templates are data, never a default (D1)', () => {
  it('ships a valid game-studio template that is not applied by anything', async () => {
    const template = await loadTemplate('game-studio');
    expect(template.name).toBe('game-studio');
    expect(template.nodes.length).toBeGreaterThan(0);

    // A fresh database has an empty tree. The template exists on disk and has done nothing.
    expect(await allPaths(h.db)).toEqual([]);
  });

  it('creates workflows, kinds, facets, and a tree when someone asks for it', async () => {
    const template = await loadTemplate('game-studio');
    const result = await applyTemplate(h.service, h.nate, template);

    expect(result.workflowsCreated).toEqual(['audio-asset']);
    expect(result.nodeKindsCreated).toEqual(['art-asset', 'audio-asset', 'epic']);
    expect(result.facetKeysCreated).toEqual([
      'discipline',
      'platform',
      'milestone',
      'system',
      'risk',
    ]);
    expect(result.facetValuesCreated).toBeGreaterThan(20);
    expect(result.nodesCreated).toEqual(template.nodes.map((n) => n.path));

    const paths = await allPaths(h.db);
    expect(paths).toContain('Game.Inventory.UI');
    expect(paths).toContain('Tech.Pipeline.AssetImport');
    await assertTreeConsistent(h.db);
  });

  it('applies facets listed on template nodes', async () => {
    await applyTemplate(h.service, h.nate, await loadTemplate('game-studio'));

    const facets = await h.service.listFacets(h.nate, { path: 'Game.Inventory.Persistence' });
    expect(facets.map((f) => `${f.key}:${f.value}`).sort()).toEqual([
      'discipline:eng',
      'risk:high',
    ]);
  });

  it('goes through createNode, so every templated node has a channel and an event', async () => {
    const template = await loadTemplate('game-studio');
    await applyTemplate(h.service, h.nate, template);

    const channelless = await h.db.execute<{ count: string }>(sql`
      SELECT count(*) AS count FROM node n
       WHERE NOT EXISTS (SELECT 1 FROM channel c WHERE c.id = n.id)
    `);
    expect(Number(channelless.rows[0]!.count)).toBe(0);

    const created = (await h.service.listEvents(h.nate, { limit: 1000 })).filter(
      (e) => e.kind === 'node.created',
    );
    expect(created).toHaveLength(template.nodes.length);
  });

  it('is idempotent: applying twice adds nothing and errors on nothing', async () => {
    const template = await loadTemplate('game-studio');
    await applyTemplate(h.service, h.nate, template);
    const before = await allPaths(h.db);

    const second = await applyTemplate(h.service, h.nate, template);
    expect(second.workflowsCreated).toEqual([]);
    expect(second.nodeKindsCreated).toEqual([]);
    expect(second.nodesCreated).toEqual([]);
    expect(second.nodesSkipped).toEqual(template.nodes.map((n) => n.path));
    expect(await allPaths(h.db)).toEqual(before);
  });

  it('leaves an existing tree alone — a template adds, it does not reorganise', async () => {
    await h.service.createNode(h.nate, { title: 'Pillars', kind: 'area' });
    await applyTemplate(h.service, h.nate, await loadTemplate('game-studio'));

    const roots = (await h.service.listRoots(h.nate)).map((r) => r.path).sort();
    expect(roots).toEqual(['Game', 'Ops', 'Pillars', 'Tech']);
  });

  it('applies a template that defines only a vocabulary and no tree', async () => {
    const template = templateSchema.parse({
      name: 'audio-only',
      facets: [{ key: 'mic', values: ['sm7b', 'u87'] }],
    });
    const result = await applyTemplate(h.service, h.nate, template);

    expect(result.facetKeysCreated).toEqual(['mic']);
    expect(result.nodesCreated).toEqual([]);
    expect(await allPaths(h.db)).toEqual([]);
  });

  it('rejects a node kind pointing at a workflow that does not exist', async () => {
    const template = templateSchema.parse({
      name: 'broken',
      nodeKinds: [{ key: 'shader', label: 'Shader', workflow: 'nonexistent' }],
    });
    await expect(applyTemplate(h.service, h.nate, template)).rejects.toMatchObject({
      code: 'validation',
    });
  });

  it('defines a workflow and a kind that uses it in the same template', async () => {
    const template = templateSchema.parse({
      name: 'shaders',
      workflows: [
        {
          key: 'shader',
          label: 'Shader',
          states: [
            { key: 'sketch', label: 'Sketch', category: 'open' },
            { key: 'compiling', label: 'Compiling', category: 'active' },
            { key: 'shipped', label: 'Shipped', category: 'done' },
          ],
        },
      ],
      nodeKinds: [{ key: 'shader', label: 'Shader', workflow: 'shader' }],
      nodes: [{ path: 'Effects', title: 'Effects', kind: 'shader' }],
    });

    await applyTemplate(h.service, h.nate, template);
    const node = await h.service.getNode(h.nate, { path: 'Effects' });
    expect(node.node.state).toBe('sketch');
    expect(node.node.stateCategory).toBe('open');
  });
});
