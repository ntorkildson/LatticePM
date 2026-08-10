import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApiHarness, raw, registerFacet, type ApiHarness } from './helpers/harness.js';

/**
 * Workflows, node kinds, and the facet vocabulary.
 *
 * These endpoints are the practical content of D1 and D2: a studio that cannot add a state or a
 * facet value through the API has fixed states and a fixed vocabulary, whatever the schema says.
 */
describe('registry endpoints', () => {
  let h: ApiHarness;

  beforeAll(async () => {
    h = await createApiHarness({ realtime: false });
  });
  afterAll(async () => {
    await h.close();
  });
  beforeEach(async () => {
    await h.reset();
  });

  describe('workflows', () => {
    it('lists the seeded workflows with their states and transitions', async () => {
      const workflows = await h.client.workflows.list();
      const keys = workflows.map((w) => w.key).sort();
      expect(keys).toEqual(['art-asset', 'basic', 'design', 'engineering']);

      const art = workflows.find((w) => w.key === 'art-asset');
      expect(art?.states.map((s) => s.key)).toContain('blockout');
      // Every state rolls up to one of the five fixed categories; that is the only vocabulary
      // any client is allowed to reason about generically.
      for (const state of art?.states ?? []) {
        expect(['open', 'active', 'blocked', 'done', 'dropped']).toContain(state.category);
      }
      expect(art?.states.filter((s) => s.isInitial)).toHaveLength(1);
    });

    it('gets a workflow by key and by id', async () => {
      const byKey = await h.client.workflows.get('engineering');
      const byId = await h.client.workflows.get(byKey.id);
      expect(byId.key).toBe('engineering');
    });

    it('answers 404 for an unknown workflow', async () => {
      const response = await raw(h, 'GET', '/workflows/no-such-workflow');
      expect(response.status).toBe(404);
      expect(response.body).toMatchObject({ error: { code: 'not_found' } });
    });

    it('creates a workflow and refuses a duplicate key', async () => {
      const created = await h.client.workflows.create({
        key: 'audio',
        label: 'Audio',
        enforceTransitions: false,
        transitions: [],
        states: [
          { key: 'requested', label: 'Requested', category: 'open' },
          { key: 'recording', label: 'Recording', category: 'active' },
          { key: 'mixed', label: 'Mixed', category: 'done' },
          { key: 'waiting_vo', label: 'Waiting on VO', category: 'blocked' },
          { key: 'cut', label: 'Cut', category: 'dropped' },
        ],
      });

      expect(created.states.map((s) => s.position)).toEqual([0, 1, 2, 3, 4]);
      expect(created.states[0]?.isInitial).toBe(true);

      const duplicate = await raw(h, 'POST', '/workflows', {
        body: {
          key: 'audio',
          label: 'Audio again',
          states: [{ key: 'x', label: 'X', category: 'open' }],
        },
      });
      expect(duplicate.status).toBe(409);
    });

    it('reorders states, which the position uniqueness constraint would otherwise block', async () => {
      const basic = await h.client.workflows.get('basic');
      const reversed = [...basic.states].reverse().map((state) => ({
        key: state.key,
        label: state.label,
        category: state.category,
        color: state.color ?? null,
      }));

      const updated = await h.client.workflows.update(basic.id, { states: reversed });
      expect(updated.states.map((s) => s.key)).toEqual(reversed.map((s) => s.key));
      expect(updated.states[0]?.isInitial).toBe(true);
    });

    it('refuses to delete a state that nodes are still in', async () => {
      const basic = await h.client.workflows.get('basic');
      await h.client.nodes.create({ title: 'Game', slug: 'Game', kind: 'area' });

      const withoutIdea = basic.states
        .filter((state) => state.key !== 'idea')
        .map((state) => ({ key: state.key, label: state.label, category: state.category }));

      const response = await raw(h, 'PATCH', `/workflows/${basic.id}`, {
        body: { states: withoutIdea },
      });
      expect(response.status).toBe(409);
      expect(response.body).toMatchObject({ error: { code: 'conflict' } });
    });

    it('enforces transitions once a workflow opts in', async () => {
      const engineering = await h.client.workflows.get('engineering');
      await h.client.workflows.update(engineering.id, {
        enforceTransitions: true,
        transitions: [
          ['todo', 'in_progress'],
          ['in_progress', 'in_review'],
        ],
      });

      const bug = await h.client.nodes.create({ title: 'Crash', slug: 'Crash', kind: 'bug' });
      await h.client.nodes.patch(bug.node.id, { state: 'in_progress' });

      const illegal = await raw(h, 'PATCH', `/nodes/${bug.node.id}`, { body: { state: 'merged' } });
      expect(illegal.status).toBe(422);
      expect(illegal.body).toMatchObject({ error: { code: 'invalid_transition' } });
    });
  });

  describe('node kinds', () => {
    it('lists the seeded kinds and creates a new one', async () => {
      const kinds = await h.client.nodeKinds.list();
      expect(kinds.map((k) => k.key)).toContain('area');

      const created = await h.client.nodeKinds.create({
        key: 'art-asset',
        label: 'Art asset',
        workflowKey: 'art-asset',
      });
      expect(created.workflowId).toBe((await h.client.workflows.get('art-asset')).id);

      // A node of the new kind picks up that workflow's initial state, not `basic`'s.
      const node = await h.client.nodes.create({
        title: 'Sword',
        slug: 'Sword',
        kind: 'art-asset',
      });
      expect(node.node.state).toBe('requested');
    });

    it('answers 404 when the workflow does not exist and 409 on a duplicate key', async () => {
      const missing = await raw(h, 'POST', '/node-kinds', {
        body: { key: 'ghost', label: 'Ghost', workflowKey: 'no-such-workflow' },
      });
      expect(missing.status).toBe(404);

      const duplicate = await raw(h, 'POST', '/node-kinds', {
        body: { key: 'area', label: 'Area again', workflowKey: 'basic' },
      });
      expect(duplicate.status).toBe(409);
    });
  });

  describe('facets', () => {
    it('lists an empty vocabulary on a fresh install (D1: nothing is seeded)', async () => {
      expect(await h.client.facets.vocabulary()).toEqual([]);
    });

    it('registers a key with values and adds more later', async () => {
      const created = await h.client.facets.createKey({
        key: 'discipline',
        description: 'Which craft owns this',
        multi: true,
        inheritable: true,
        values: ['art', { value: 'engineering', label: 'Engineering' }],
      });
      expect(created.values.map((v) => v.value).sort()).toEqual(['art', 'engineering']);

      const extended = await h.client.facets.addValues('discipline', { values: ['design'] });
      expect(extended.values.map((v) => v.value).sort()).toEqual(['art', 'design', 'engineering']);

      const duplicate = await raw(h, 'POST', '/facet-keys', {
        body: { key: 'discipline', values: [] },
      });
      expect(duplicate.status).toBe(409);

      const unknownKey = await raw(h, 'POST', '/facet-keys/nope/values', {
        body: { values: ['x'] },
      });
      expect(unknownKey.status).toBe(404);
    });

    it('sets, lists, and removes facets on a node', async () => {
      await registerFacet(h.db, 'platform', ['switch', 'pc']);
      const node = await h.client.nodes.create({ title: 'Game', slug: 'Game', kind: 'area' });

      const set = await h.client.facets.set(node.node.id, { key: 'platform', value: 'switch' });
      expect(set.facet.negated).toBe(false);
      expect(set.facet.setBy).toBe(h.nate.id);

      expect(await h.client.facets.list(node.node.id)).toHaveLength(1);

      await h.client.facets.remove(node.node.id, { key: 'platform', value: 'switch' });
      expect(await h.client.facets.list(node.node.id)).toHaveLength(0);
    });

    it('refuses an unregistered facet value and says which are valid', async () => {
      await registerFacet(h.db, 'platform', ['switch']);
      const node = await h.client.nodes.create({ title: 'Game', slug: 'Game', kind: 'area' });

      const response = await raw(h, 'PUT', `/nodes/${node.node.id}/facets`, {
        body: { key: 'platform', value: 'dreamcast' },
      });
      expect(response.status).toBe(400);
      const details = (response.body as { error: { details: { validValues: string[] } } }).error
        .details;
      expect(details.validValues).toEqual(['switch']);
    });

    it('answers 404 when removing a facet the node does not carry', async () => {
      await registerFacet(h.db, 'platform', ['switch']);
      const node = await h.client.nodes.create({ title: 'Game', slug: 'Game', kind: 'area' });

      const response = await raw(h, 'DELETE', `/nodes/${node.node.id}/facets`, {
        body: { key: 'platform', value: 'switch' },
      });
      expect(response.status).toBe(404);
    });
  });
});
