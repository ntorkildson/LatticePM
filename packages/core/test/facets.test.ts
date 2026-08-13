import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { NotFoundError, ValidationError } from '../src/errors.js';
import { createHarness, registerFacet, type Harness } from './helpers/harness.js';

let h: Harness;

beforeAll(async () => {
  h = await createHarness();
});
beforeEach(async () => {
  await h.reset();
  await registerFacet(h.db, 'discipline', ['art', 'eng', 'audio']);
  await registerFacet(h.db, 'platform', ['pc', 'switch']);
});
afterAll(async () => {
  await h.close();
});

describe('setFacet', () => {
  it('tags a node with a registered value and emits facet.set', async () => {
    const node = await h.service.createNode(h.nate, { title: 'Icon set', kind: 'task' });
    const { facet } = await h.service.setFacet(h.nate, {
      node: { id: node.node.id },
      key: 'discipline',
      value: 'art',
    });

    expect(facet).toMatchObject({ key: 'discipline', value: 'art', negated: false });
    expect(facet.setBy).toBe(h.nate.id);

    const events = await h.service.listEvents(h.nate, { nodeId: node.node.id });
    expect(events.at(-1)!.kind).toBe('facet.set');
    expect(events.at(-1)!.payload).toMatchObject({ key: 'discipline', value: 'art' });
  });

  it('rejects an unregistered value and lists the registered ones', async () => {
    const node = await h.service.createNode(h.nate, { title: 'Icon set', kind: 'task' });

    // The failure mode this prevents: an agent inventing `discipline:artwork` on Monday and
    // `discipline:Art` on Tuesday, leaving a permanent hole in every later query.
    await expect(
      h.service.setFacet(h.nate, {
        node: { id: node.node.id },
        key: 'discipline',
        value: 'artwork',
      }),
    ).rejects.toMatchObject({
      code: 'validation',
      details: expect.objectContaining({ validValues: ['art', 'eng', 'audio'] }),
    });
  });

  it('rejects an unregistered key', async () => {
    const node = await h.service.createNode(h.nate, { title: 'Icon set', kind: 'task' });
    await expect(
      h.service.setFacet(h.nate, { node: { id: node.node.id }, key: 'vibes', value: 'good' }),
    ).rejects.toBeInstanceOf(ValidationError);
  });

  it('supports explicit negation and flips it on re-set', async () => {
    const node = await h.service.createNode(h.nate, { title: 'Icon set', kind: 'task' });

    await h.service.setFacet(h.nate, {
      node: { id: node.node.id },
      key: 'platform',
      value: 'switch',
    });
    const negated = await h.service.setFacet(h.nate, {
      node: { id: node.node.id },
      key: 'platform',
      value: 'switch',
      negated: true,
    });

    expect(negated.facet.negated).toBe(true);
    expect(await h.service.listFacets(h.nate, { id: node.node.id })).toHaveLength(1);
  });

  it('holds multiple values for one key', async () => {
    const node = await h.service.createNode(h.nate, { title: 'Grid layout', kind: 'task' });
    await h.service.setFacet(h.nate, {
      node: { id: node.node.id },
      key: 'discipline',
      value: 'art',
    });
    await h.service.setFacet(h.nate, {
      node: { id: node.node.id },
      key: 'discipline',
      value: 'eng',
    });

    const facets = await h.service.listFacets(h.nate, { id: node.node.id });
    expect(facets.map((f) => f.value).sort()).toEqual(['art', 'eng']);
  });

  it('survives a move, because facets reference the node id', async () => {
    const root = await h.service.createNode(h.nate, { title: 'Game', kind: 'area' });
    const other = await h.service.createNode(h.nate, { title: 'Tech', kind: 'area' });
    const node = await h.service.createNode(h.nate, {
      parent: { id: root.node.id },
      title: 'Icon set',
      kind: 'task',
    });
    await h.service.setFacet(h.nate, {
      node: { id: node.node.id },
      key: 'discipline',
      value: 'art',
    });

    await h.service.moveNode(h.nate, {
      node: { id: node.node.id },
      newParent: { id: other.node.id },
    });

    const facets = await h.service.listFacets(h.nate, { path: 'Tech.IconSet' });
    expect(facets.map((f) => f.value)).toEqual(['art']);
  });
});

describe('removeFacet', () => {
  it('removes a facet and emits facet.removed', async () => {
    const node = await h.service.createNode(h.nate, { title: 'Icon set', kind: 'task' });
    await h.service.setFacet(h.nate, {
      node: { id: node.node.id },
      key: 'discipline',
      value: 'art',
    });
    await h.service.removeFacet(h.nate, {
      node: { id: node.node.id },
      key: 'discipline',
      value: 'art',
    });

    expect(await h.service.listFacets(h.nate, { id: node.node.id })).toEqual([]);
    const events = await h.service.listEvents(h.nate, { nodeId: node.node.id });
    expect(events.at(-1)!.kind).toBe('facet.removed');
  });

  it('reports a facet the node does not carry', async () => {
    const node = await h.service.createNode(h.nate, { title: 'Icon set', kind: 'task' });
    await expect(
      h.service.removeFacet(h.nate, {
        node: { id: node.node.id },
        key: 'discipline',
        value: 'art',
      }),
    ).rejects.toBeInstanceOf(NotFoundError);
  });
});

/**
 * Inheritance (§12, migration 0007).
 *
 * `node.facets_resolved` is maintained by the database, not by this service, so these tests do
 * what any other writer would do — set a facet, move a node, create a child — and then read the
 * column back. Nothing here calls a resolve function, because nothing in production can.
 */
describe('facets_resolved', () => {
  /** The resolved set for a path, read the way every consumer reads it. */
  const resolved = async (path: string): Promise<Record<string, string[]>> =>
    (await h.service.getNode(h.nate, { path })).node.facetsResolved;

  /** `Game > UI > HUD > Meters`, a chain deep enough that transitivity is actually tested. */
  async function chain(): Promise<void> {
    const game = await h.service.createNode(h.nate, { title: 'Game', kind: 'area' });
    const ui = await h.service.createNode(h.nate, {
      parent: { id: game.node.id },
      title: 'UI',
      kind: 'feature',
    });
    const hud = await h.service.createNode(h.nate, {
      parent: { id: ui.node.id },
      title: 'HUD',
      kind: 'task',
    });
    await h.service.createNode(h.nate, {
      parent: { id: hud.node.id },
      title: 'Meters',
      kind: 'task',
    });
  }

  it('flows a facet down the whole subtree, not just to the children', async () => {
    await chain();
    await h.service.setFacet(h.nate, {
      node: { path: 'Game.UI' },
      key: 'discipline',
      value: 'art',
    });

    // Down, transitively — `Game.UI.HUD.Meters` is two levels below the tag.
    expect(await resolved('Game.UI')).toEqual({ discipline: ['art'] });
    expect(await resolved('Game.UI.HUD')).toEqual({ discipline: ['art'] });
    expect(await resolved('Game.UI.HUD.Meters')).toEqual({ discipline: ['art'] });
    // And not up. Inheritance has a direction; a parent does not acquire its child's aspect.
    expect(await resolved('Game')).toEqual({});
  });

  it('a node created under a tagged parent is born with the inherited set', async () => {
    await chain();
    await h.service.setFacet(h.nate, {
      node: { path: 'Game.UI' },
      key: 'discipline',
      value: 'art',
    });

    const later = await h.service.createNode(h.nate, {
      parent: { path: 'Game.UI' },
      title: 'Menu',
      kind: 'task',
    });

    // Not "resolved on the next write" — resolved in the INSERT itself, because a node that is
    // briefly missing its inherited facets is a node a query briefly fails to return.
    expect(later.node.facetsResolved).toEqual({ discipline: ['art'] });
  });

  it('holds several values for one key, sorted, and merges them down the tree', async () => {
    await chain();
    await h.service.setFacet(h.nate, {
      node: { path: 'Game' },
      key: 'discipline',
      value: 'eng',
    });
    await h.service.setFacet(h.nate, {
      node: { path: 'Game.UI' },
      key: 'discipline',
      value: 'art',
    });

    // Sorted and deduplicated in SQL: two nodes with the same effective set must serialise
    // identically, which is what lets the trigger skip rewriting rows that did not change.
    expect(await resolved('Game.UI')).toEqual({ discipline: ['art', 'eng'] });
    expect(await resolved('Game.UI.HUD')).toEqual({ discipline: ['art', 'eng'] });
  });

  it('a non-inheritable key stops at the node it was set on', async () => {
    await registerFacet(h.db, 'sprintish', ['now'], { inheritable: false });
    await chain();
    await h.service.setFacet(h.nate, { node: { path: 'Game.UI' }, key: 'sprintish', value: 'now' });
    await h.service.setFacet(h.nate, {
      node: { path: 'Game.UI' },
      key: 'discipline',
      value: 'art',
    });

    // `inheritable` governs propagation, not applicability: the tagged node itself carries the
    // value, so `facet:sprintish=now` finds it. Its children do not.
    expect(await resolved('Game.UI')).toEqual({ discipline: ['art'], sprintish: ['now'] });
    expect(await resolved('Game.UI.HUD')).toEqual({ discipline: ['art'] });
    expect(await resolved('Game.UI.HUD.Meters')).toEqual({ discipline: ['art'] });
  });

  it('flipping inheritable re-resolves the forest in both directions', async () => {
    await chain();
    await h.service.setFacet(h.nate, {
      node: { path: 'Game.UI' },
      key: 'discipline',
      value: 'art',
    });
    expect(await resolved('Game.UI.HUD')).toEqual({ discipline: ['art'] });

    await h.db.execute(sql`UPDATE facet_key SET inheritable = false WHERE key = 'discipline'`);
    expect(await resolved('Game.UI')).toEqual({ discipline: ['art'] });
    expect(await resolved('Game.UI.HUD')).toEqual({});

    await h.db.execute(sql`UPDATE facet_key SET inheritable = true WHERE key = 'discipline'`);
    expect(await resolved('Game.UI.HUD')).toEqual({ discipline: ['art'] });
  });

  it('a negation suppresses an inherited value for the node and everything below it', async () => {
    await chain();
    await h.service.setFacet(h.nate, {
      node: { path: 'Game.UI' },
      key: 'discipline',
      value: 'art',
    });
    await h.service.setFacet(h.nate, {
      node: { path: 'Game.UI.HUD' },
      key: 'discipline',
      value: 'art',
      negated: true,
    });

    expect(await resolved('Game.UI')).toEqual({ discipline: ['art'] });
    // Total, not local. Inheritance chains through the resolved set, so a value struck out here
    // never reaches anything beneath — which is what "this subtree does not carry it" has to mean
    // to be worth having.
    expect(await resolved('Game.UI.HUD')).toEqual({});
    expect(await resolved('Game.UI.HUD.Meters')).toEqual({});
  });

  it('a re-authored value below a negation flows on again', async () => {
    await chain();
    await h.service.setFacet(h.nate, {
      node: { path: 'Game.UI' },
      key: 'discipline',
      value: 'art',
    });
    await h.service.setFacet(h.nate, {
      node: { path: 'Game.UI.HUD' },
      key: 'discipline',
      value: 'art',
      negated: true,
    });
    await h.service.setFacet(h.nate, {
      node: { path: 'Game.UI.HUD.Meters' },
      key: 'discipline',
      value: 'art',
    });

    expect(await resolved('Game.UI.HUD')).toEqual({});
    expect(await resolved('Game.UI.HUD.Meters')).toEqual({ discipline: ['art'] });
  });

  it('removing the authored row takes the value off the whole subtree', async () => {
    await chain();
    await h.service.setFacet(h.nate, {
      node: { path: 'Game.UI' },
      key: 'discipline',
      value: 'art',
    });
    await h.service.removeFacet(h.nate, {
      node: { path: 'Game.UI' },
      key: 'discipline',
      value: 'art',
    });

    expect(await resolved('Game.UI')).toEqual({});
    expect(await resolved('Game.UI.HUD.Meters')).toEqual({});
  });

  it('a moved subtree re-resolves under its new parent', async () => {
    await chain();
    const tech = await h.service.createNode(h.nate, { title: 'Tech', kind: 'area' });
    await h.service.setFacet(h.nate, {
      node: { path: 'Game' },
      key: 'discipline',
      value: 'art',
    });
    await h.service.setFacet(h.nate, { node: { id: tech.node.id }, key: 'platform', value: 'pc' });

    expect(await resolved('Game.UI.HUD')).toEqual({ discipline: ['art'] });

    await h.service.moveNode(h.nate, {
      node: { path: 'Game.UI' },
      newParent: { id: tech.node.id },
    });

    // The whole subtree, not just the node that moved: `moveNode` rewrites every descendant's
    // path in one statement and the recompute has to reach all of them.
    expect(await resolved('Tech.UI')).toEqual({ platform: ['pc'] });
    expect(await resolved('Tech.UI.HUD')).toEqual({ platform: ['pc'] });
    expect(await resolved('Tech.UI.HUD.Meters')).toEqual({ platform: ['pc'] });
    // What it left behind is untouched.
    expect(await resolved('Game')).toEqual({ discipline: ['art'] });
  });

  it('promoting a subtree to a root drops what it used to inherit', async () => {
    await chain();
    await h.service.setFacet(h.nate, {
      node: { path: 'Game' },
      key: 'discipline',
      value: 'art',
    });

    await h.service.moveNode(h.nate, { node: { path: 'Game.UI' }, newParent: null });

    expect(await resolved('UI')).toEqual({});
    expect(await resolved('UI.HUD.Meters')).toEqual({});
  });

  it('a rename within the same parent changes nothing about the resolved set', async () => {
    await chain();
    await h.service.setFacet(h.nate, {
      node: { path: 'Game' },
      key: 'discipline',
      value: 'art',
    });

    await h.service.moveNode(h.nate, { node: { path: 'Game.UI' }, newSlug: 'Interface' });

    expect(await resolved('Game.Interface')).toEqual({ discipline: ['art'] });
    expect(await resolved('Game.Interface.HUD.Meters')).toEqual({ discipline: ['art'] });
  });
});

describe('listFacets', () => {
  it('reports authored, inherited, and negated together, each saying which it is', async () => {
    const game = await h.service.createNode(h.nate, { title: 'Game', kind: 'area' });
    const ui = await h.service.createNode(h.nate, {
      parent: { id: game.node.id },
      title: 'UI',
      kind: 'feature',
    });

    await h.service.setFacet(h.nate, { node: { id: game.node.id }, key: 'platform', value: 'pc' });
    await h.service.setFacet(h.nate, {
      node: { id: game.node.id },
      key: 'discipline',
      value: 'art',
    });
    await h.service.setFacet(h.nate, { node: { id: ui.node.id }, key: 'discipline', value: 'eng' });
    await h.service.setFacet(h.nate, {
      node: { id: ui.node.id },
      key: 'platform',
      value: 'pc',
      negated: true,
    });

    const facets = await h.service.listFacets(h.nate, { id: ui.node.id });
    expect(facets.map((f) => ({ key: f.key, value: f.value, origin: f.origin }))).toEqual([
      // Sorted by key then value, which is the only ordering a UI can rely on.
      { key: 'discipline', value: 'art', origin: 'inherited' },
      { key: 'discipline', value: 'eng', origin: 'authored' },
      { key: 'platform', value: 'pc', origin: 'negated' },
    ]);

    // `platform=pc` is negated here, so it is NOT in the effective set even though the ancestor
    // still carries it. Reporting the row and resolving the value are different questions.
    expect((await h.service.getNode(h.nate, { id: ui.node.id })).node.facetsResolved).toEqual({
      discipline: ['art', 'eng'],
    });
  });

  it('names the ancestor an inherited value came from, with enough to link to it', async () => {
    const game = await h.service.createNode(h.nate, { title: 'Game', kind: 'area' });
    const ui = await h.service.createNode(h.nate, {
      parent: { id: game.node.id },
      title: 'UI',
      kind: 'feature',
    });
    const hud = await h.service.createNode(h.nate, {
      parent: { id: ui.node.id },
      title: 'HUD',
      kind: 'task',
    });
    await h.service.setFacet(h.nate, {
      node: { id: game.node.id },
      key: 'discipline',
      value: 'art',
    });

    const [inherited] = await h.service.listFacets(h.nate, { id: hud.node.id });
    expect(inherited).toMatchObject({
      key: 'discipline',
      value: 'art',
      origin: 'inherited',
      nodeId: hud.node.id,
      source: { id: game.node.id, path: 'Game', title: 'Game' },
    });
    // The authoring principal travels with it: "who decided this subtree is art, and when".
    expect(inherited!.setBy).toBe(h.nate.id);
    expect(inherited!.setAt).toBeInstanceOf(Date);
  });

  it('names the NEAREST authoring ancestor, not the highest one', async () => {
    const game = await h.service.createNode(h.nate, { title: 'Game', kind: 'area' });
    const ui = await h.service.createNode(h.nate, {
      parent: { id: game.node.id },
      title: 'UI',
      kind: 'feature',
    });
    const hud = await h.service.createNode(h.nate, {
      parent: { id: ui.node.id },
      title: 'HUD',
      kind: 'task',
    });
    const meters = await h.service.createNode(h.nate, {
      parent: { id: hud.node.id },
      title: 'Meters',
      kind: 'task',
    });

    // Game says art, UI says not-art, HUD says art again. The honest source for Meters is HUD:
    // the value it holds arrived from there, and pointing at Game would send somebody to a
    // decision that was overruled two levels above them.
    await h.service.setFacet(h.nate, {
      node: { id: game.node.id },
      key: 'discipline',
      value: 'art',
    });
    await h.service.setFacet(h.nate, {
      node: { id: ui.node.id },
      key: 'discipline',
      value: 'art',
      negated: true,
    });
    await h.service.setFacet(h.nate, {
      node: { id: hud.node.id },
      key: 'discipline',
      value: 'art',
    });

    const [inherited] = await h.service.listFacets(h.nate, { id: meters.node.id });
    expect(inherited!.source).toEqual({ id: hud.node.id, path: 'Game.UI.HUD', title: 'HUD' });
  });

  it('says nothing at all about a node with no facets anywhere above it', async () => {
    const node = await h.service.createNode(h.nate, { title: 'Icon set', kind: 'task' });
    expect(await h.service.listFacets(h.nate, { id: node.node.id })).toEqual([]);
  });
});

/**
 * The brief agrees with the search that found the node (§8.4).
 *
 * This is the invariant, not an incidental field check: `facet:discipline=art` matches on
 * `node.facets_resolved`, so an agent that finds a node that way and then orients on its brief has
 * to see the facet it searched for. The brief reported authored rows only until this was fixed,
 * which made the two surfaces disagree about what a facet means on exactly the read an agent makes
 * before every action.
 */
describe('the brief’s facets', () => {
  it('reports a facet authored on an ancestor, not just the rows on this node', async () => {
    const game = await h.service.createNode(h.nate, { title: 'Game', kind: 'area' });
    const ui = await h.service.createNode(h.nate, {
      parent: { id: game.node.id },
      title: 'UI',
      kind: 'feature',
    });
    const hud = await h.service.createNode(h.nate, {
      parent: { id: ui.node.id },
      title: 'HUD',
      kind: 'task',
    });

    await h.service.setFacet(h.nate, {
      node: { id: game.node.id },
      key: 'discipline',
      value: 'art',
    });
    await h.service.setFacet(h.nate, { node: { id: hud.node.id }, key: 'platform', value: 'pc' });

    // Two levels below the authoring node, and with a facet of its own: both are here, in one
    // set, because "what applies to this node" is one question.
    const brief = await h.service.getNodeBrief(h.nate, { id: hud.node.id });
    expect(brief.facets.resolved).toEqual({ discipline: ['art'], platform: ['pc'] });
    expect(brief.facets.negated).toEqual({});

    // And it is the same set the search index matches — read off the row, not recomputed here.
    expect(brief.facets.resolved).toEqual(brief.node.facetsResolved);
  });

  it('keeps a negation visible, because the effective set cannot show an absence', async () => {
    const game = await h.service.createNode(h.nate, { title: 'Game', kind: 'area' });
    const ui = await h.service.createNode(h.nate, {
      parent: { id: game.node.id },
      title: 'UI',
      kind: 'feature',
    });
    await h.service.setFacet(h.nate, {
      node: { id: game.node.id },
      key: 'discipline',
      value: 'art',
    });
    await h.service.setFacet(h.nate, {
      node: { id: ui.node.id },
      key: 'discipline',
      value: 'art',
      negated: true,
    });

    const brief = await h.service.getNodeBrief(h.nate, { id: ui.node.id });
    // `resolved` is empty — correctly, the value does not apply — and the only way to know that
    // somebody decided that on purpose rather than never tagging the ancestor is `negated`.
    expect(brief.facets.resolved).toEqual({});
    expect(brief.facets.negated).toEqual({ discipline: ['art'] });
  });
});
