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

describe('facets_resolved', () => {
  it('stays empty in M1 — inheritance resolution is M2', async () => {
    const node = await h.service.createNode(h.nate, { title: 'Icon set', kind: 'task' });
    await h.service.setFacet(h.nate, {
      node: { id: node.node.id },
      key: 'discipline',
      value: 'art',
    });

    const after = await h.service.getNode(h.nate, { id: node.node.id });
    expect(after.node.facetsResolved).toEqual({});
  });
});
