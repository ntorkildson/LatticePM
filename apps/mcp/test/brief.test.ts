import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ensurePrincipal } from '@lattice/core';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { createMcpHarness, resultJson, type McpHarness } from './helpers/harness.js';
import { seedStudioTree } from './helpers/fixture.js';

/**
 * `node_brief` is the money tool (§8.4): one call, everything needed to act.
 *
 * The test that matters is not "each field is present" but "an agent that reads only this knows
 * what to do next". So it asserts on the questions an agent actually has — who owns this, what is
 * stopping it, what is underneath, what changed — and it asserts that the answer arrives in ONE
 * call, because the whole design is a reaction to trackers where it takes twenty.
 */
describe('node_brief', () => {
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

  it('answers every question an agent has about a node, in one call', async () => {
    const result = await client.callTool({
      name: 'node_brief',
      // A wider activity window than the default 5, because this test is about completeness.
      arguments: { node: 'Game.Inventory.UI', activityLimit: 12 },
    });
    expect(result.isError).toBeFalsy();
    const brief = resultJson(result);

    // Identity and objective.
    expect(brief.path).toBe('Game.Inventory.UI');
    expect(brief.title).toBe('UI');
    expect(brief.objective).toContain('Grid inventory');
    expect(brief.progress).toBe(60);
    expect(brief.parent).toBe('Game.Inventory');

    // Literal state AND its category — the two are different under D2 and an agent needs both:
    // the literal key to write back, the category to compare across disciplines.
    expect(brief.state).toEqual({
      key: 'active',
      label: 'Active',
      category: 'active',
      workflow: 'basic',
    });

    // Assignee as a handle, not a UUID.
    expect(brief.assignee).toEqual({ handle: 'dana', name: 'Dana', kind: 'human' });

    // Facets: the EFFECTIVE set, which on this node happens to be what it authored.
    expect(brief.facets).toEqual({ resolved: { milestone: ['vertical-slice'], system: ['ui'] } });

    // Children, summarised by category, with the notable ones named worst-news-first.
    const children = brief.children as Record<string, unknown>;
    expect(children.count).toBe(3);
    expect(children.byCategory).toEqual({ blocked: 1, active: 1, done: 1, total: 3 });
    const notable = children.notable as { path: string; category: string }[];
    expect(notable[0]).toMatchObject({
      path: 'Game.Inventory.UI.DragDrop',
      category: 'blocked',
      assignee: 'dana',
    });
    expect(notable.map((child) => child.category)).toEqual(['blocked', 'active', 'done']);

    // The open blocker, with the blocking node's own state and the note explaining it. The
    // resolved blocker is counted, not listed: a done blocker is not an obstacle.
    // `edgeId` rides along because an edge has no path and `edge_delete` addresses one by id:
    // an agent that can see a stale dependency and cannot name it has to guess.
    expect(brief.blockers).toEqual([
      {
        edgeId: expect.stringMatching(
          /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
        ),
        path: 'Tech.Pipeline.AssetImport',
        title: 'AssetImport',
        state: 'active',
        category: 'active',
        note: 'controller nav needs SVG import',
      },
    ]);
    expect(brief.resolvedBlockers).toBe(1);
    expect(brief.relatedEdges).toEqual({ 'relates-to': 1 });

    // Recent activity from the event log, summarised rather than dumped.
    const activity = brief.activity as Record<string, unknown>;
    expect(activity.events7d).toBeGreaterThan(0);
    expect(typeof activity.lastAt).toBe('string');
    const recent = activity.recent as { what: string; actor: string }[];
    expect(recent.length).toBeGreaterThan(0);
    expect(recent.every((event) => event.actor === 'nate')).toBe(true);
    expect(recent.map((event) => event.what)).toContain('state idea -> active');
    expect(recent.map((event) => event.what)).toContain(
      'blocks: Tech.Pipeline.AssetImport -> Game.Inventory.UI',
    );

    // The trailing cursor, so the agent can changelog instead of re-reading the brief.
    expect(brief.cursor).toMatch(/^\d+$/);
  });

  it('omits what is absent instead of faking it: no decisions, no digest, no empty lists', async () => {
    const result = await client.callTool({
      name: 'node_brief',
      arguments: { node: 'Game.Inventory.Persistence' },
    });
    const brief = resultJson(result);

    // Chat is not in M1 (D3). An agent must not conclude "nobody has decided anything".
    expect(brief).not.toHaveProperty('pinnedDecisions');
    expect(brief).not.toHaveProperty('messages');
    expect(brief).not.toHaveProperty('digest');

    // A leaf with no facets, no children, no blockers says none of those words at all.
    expect(brief).not.toHaveProperty('children');
    expect(brief).not.toHaveProperty('facets');
    expect(brief).not.toHaveProperty('blockers');
    expect(brief).not.toHaveProperty('assignee');
    expect(brief.state).toMatchObject({ key: 'idea', category: 'open' });
  });

  it('reports a facet its ancestor authored, so it agrees with the search that found it', async () => {
    // `Game.Inventory.UI.DragDrop` authors nothing. `facet:system=ui` returns it anyway, because
    // its parent is tagged and inheritance is real (migration 0007) — so a brief that listed only
    // authored rows told an agent this node had no facets immediately after a search told it the
    // opposite. That disagreement is the whole reason `facets` reports the resolved set.
    const result = await client.callTool({
      name: 'node_brief',
      arguments: { node: 'Game.Inventory.UI.DragDrop' },
    });
    const brief = resultJson(result);

    expect(brief.facets).toEqual({ resolved: { milestone: ['vertical-slice'], system: ['ui'] } });
  });

  it('stays small enough that an agent can afford to read it every time', async () => {
    const result = await client.callTool({
      name: 'node_brief',
      arguments: { node: 'Game.Inventory.UI' },
    });
    const bytes = JSON.stringify(resultJson(result)).length;
    // §8.4's target is "under a kilobyte" for a node of this shape. The bound is generous
    // because activity is included; if this ever fails, something has started dumping.
    expect(bytes).toBeLessThan(2500);
  });

  it('gets cheaper on request without getting wrong', async () => {
    const result = await client.callTool({
      name: 'node_brief',
      arguments: { node: 'Game.Inventory.UI', activityLimit: 0, notableLimit: 0 },
    });
    const brief = resultJson(result);
    // activityLimit 0 keeps the counts and drops the detail — a cheaper brief, not a broken one.
    expect((brief.activity as Record<string, unknown>).events7d).toBeGreaterThan(0);
    expect(brief.activity).not.toHaveProperty('recent');
    expect((brief.children as Record<string, unknown>).count).toBe(3);
  });
});
