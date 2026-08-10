import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ensurePrincipal } from '@lattice/core';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { createMcpHarness, type McpHarness } from './helpers/harness.js';
import { seedStudioTree } from './helpers/fixture.js';

/**
 * Resources are the documents an agent reads once and caches (§8.3).
 *
 * The registry is the load-bearing one. Node kinds, workflows, states, and facet values are all
 * user-defined, so an agent with no way to enumerate them invents `discipline:artwork` and
 * `state:"in progress"`. Publishing the vocabulary is what keeps a taxonomy a taxonomy.
 */
describe('resources', () => {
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

  const read = async (uri: string): Promise<string> => {
    const result = await client.readResource({ uri });
    return contentsText(result);
  };

  /** Resource contents are text or blob; every resource here is text. */
  const contentsText = (result: unknown): string =>
    String((result as { contents: { text?: string }[] }).contents[0]?.text ?? '');

  it('lists the stable documents plus the node template', async () => {
    const resources = await client.listResources();
    const fixed = resources.resources
      .map((resource) => resource.uri)
      .filter((uri) => !uri.startsWith('lattice://node/'))
      .sort();
    expect(fixed).toEqual(['lattice://query-reference', 'lattice://registry']);

    const templates = await client.listResourceTemplates();
    expect(templates.resourceTemplates.map((template) => template.uriTemplate)).toEqual([
      'lattice://node/{path}',
    ]);
  });

  it('publishes the whole vocabulary: workflows with states, kinds, and facet values', async () => {
    const registry = JSON.parse(await read('lattice://registry'));

    expect(registry.stateCategories).toEqual(['open', 'active', 'blocked', 'done', 'dropped']);

    const basic = registry.workflows.find((w: { key: string }) => w.key === 'basic');
    expect(basic.states).toContainEqual({
      key: 'idea',
      label: 'Idea',
      category: 'open',
      initial: true,
    });
    const engineering = registry.workflows.find((w: { key: string }) => w.key === 'engineering');
    // The point of publishing this: `in_review` is an active state whose name an agent could
    // never guess, and `merged` is what "done" is called here.
    expect(engineering.states.map((s: { key: string }) => s.key)).toContain('in_review');
    expect(engineering.states.find((s: { key: string }) => s.key === 'merged').category).toBe(
      'done',
    );

    expect(registry.nodeKinds).toContainEqual({
      key: 'bug',
      label: 'Bug',
      workflow: 'engineering',
    });

    const keys = registry.facets.keys as { key: string; values: string[] }[];
    expect(keys.find((entry) => entry.key === 'discipline')?.values).toEqual([
      'art',
      'design',
      'eng',
    ]);
  });

  it('says so when no facet vocabulary is registered, rather than implying there are none to use', async () => {
    await harness.reset();
    const empty = await harness.connectAs(harness.agent);
    const registry = JSON.parse(
      contentsText(await empty.readResource({ uri: 'lattice://registry' })),
    );
    expect(registry.facets.keys).toEqual([]);
    expect(registry.facets.note).toContain('deliberate act');
  });

  it('documents the query language and which clauses the mounted engine can evaluate', async () => {
    const reference = await read('lattice://query-reference');
    expect(reference).toContain('Literal substring, case-insensitive');
    // The filter table is generated from `FILTERS` in `@lattice/search`, so an agent reading
    // this resource is reading the parser rather than a paraphrase of it.
    expect(reference).toContain('facet:discipline=art');
    expect(reference).toContain('`in:Game.Audio`');

    // The reconciliation, stated where an agent will actually read it.
    expect(reference).toContain('Read `is:open` as the `open` category and nothing else');
    expect(reference).toContain('"Still live work" is `is:live`');
    expect(reference).not.toContain('not done and not dropped — i.e. live work');

    // And what this deployment can answer, generated from the providers' capabilities.
    expect(reference).toContain('`nodes-local` — node results, read-only');
    expect(reference).toContain('Not evaluable here:');
    expect(reference).toContain('`has:blocker`');
  });

  it('resolves lattice://node/<path> to the same brief the tool returns', async () => {
    const viaResource = JSON.parse(await read('lattice://node/Game.Inventory.UI'));
    expect(viaResource.path).toBe('Game.Inventory.UI');
    expect(viaResource.blockers).toHaveLength(1);
    expect(viaResource.children.count).toBe(3);
  });

  it('resolves a stale path in a resource URI, because standing instructions outlive layouts', async () => {
    await harness.service.moveNode(harness.nate, {
      node: { path: 'Game.Inventory' },
      newParent: { path: 'Tech' },
    });
    const brief = JSON.parse(await read('lattice://node/Game.Inventory.UI'));
    expect(brief.path).toBe('Tech.Inventory.UI');
    expect(brief.resolvedFromAlias).toBe('Game.Inventory.UI');
  });

  it('lists roots as resources, not every node', async () => {
    const resources = await client.listResources();
    const nodeUris = resources.resources
      .map((resource) => resource.uri)
      .filter((uri) => uri.startsWith('lattice://node/'));
    expect(nodeUris.sort()).toEqual(['lattice://node/Game', 'lattice://node/Tech']);
  });
});
