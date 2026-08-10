import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { countRows, createApiHarness, raw, type ApiHarness } from './helpers/harness.js';

/**
 * `Idempotency-Key` (§7.4).
 *
 * The property worth proving is not that the second call returns something sensible — it is that
 * the second call does not *write*. A retrying agent and a flaky mobile connection both produce
 * the same request twice, and a tree that grows a duplicate node each time is the failure this
 * header exists to prevent.
 */
describe('idempotency', () => {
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

  const body = { title: 'Inventory', slug: 'Inventory', kind: 'feature' };

  it('replays the identical response and performs no second write', async () => {
    const first = await raw(h, 'POST', '/nodes', {
      body,
      headers: { 'idempotency-key': 'create-inventory-1' },
    });
    expect(first.status).toBe(201);

    const nodesAfterFirst = await countRows(h.db, 'node');
    const eventsAfterFirst = await countRows(h.db, 'event');

    const second = await raw(h, 'POST', '/nodes', {
      body,
      headers: { 'idempotency-key': 'create-inventory-1' },
    });

    expect(second.status).toBe(201);
    expect(second.body).toEqual(first.body);
    expect(second.headers.get('idempotency-replay')).toBe('true');
    expect(first.headers.get('idempotency-replay')).toBeNull();

    expect(await countRows(h.db, 'node')).toBe(nodesAfterFirst);
    expect(await countRows(h.db, 'event')).toBe(eventsAfterFirst);
  });

  it('answers 409 when the same key arrives with a different body', async () => {
    await raw(h, 'POST', '/nodes', { body, headers: { 'idempotency-key': 'k2' } });

    const different = await raw(h, 'POST', '/nodes', {
      body: { ...body, title: 'Something else' },
      headers: { 'idempotency-key': 'k2' },
    });

    expect(different.status).toBe(409);
    expect(different.body).toMatchObject({ error: { code: 'conflict' } });
    expect(String((different.body as { error: { message: string } }).error.message)).toContain(
      'different request body',
    );
  });

  it('is insensitive to key order in the body, since that is not semantics', async () => {
    const first = await raw(h, 'POST', '/nodes', {
      body: { title: 'A', slug: 'A', kind: 'area' },
      headers: { 'idempotency-key': 'k3' },
    });
    const reordered = await raw(h, 'POST', '/nodes', {
      body: { kind: 'area', slug: 'A', title: 'A' },
      headers: { 'idempotency-key': 'k3' },
    });

    expect(reordered.status).toBe(201);
    expect(reordered.body).toEqual(first.body);
  });

  it('scopes keys per principal, so two agents cannot collide', async () => {
    const mine = await raw(h, 'POST', '/nodes', {
      body,
      headers: { 'idempotency-key': 'shared-key' },
    });
    expect(mine.status).toBe(201);

    const theirs = await raw(h, 'POST', '/nodes', {
      token: h.agentToken,
      body: { title: 'Their node', slug: 'Theirs', kind: 'area' },
      headers: { 'idempotency-key': 'shared-key' },
    });
    expect(theirs.status).toBe(201);
    expect(theirs.body).not.toEqual(mine.body);
  });

  it('releases the key when the write fails, so the same key can be retried', async () => {
    const failed = await raw(h, 'POST', '/nodes', {
      body: { title: 'Bad', kind: 'not-a-kind' },
      headers: { 'idempotency-key': 'retry-me' },
    });
    expect(failed.status).toBe(400);

    const retried = await raw(h, 'POST', '/nodes', {
      body: { title: 'Good', slug: 'Good', kind: 'area' },
      headers: { 'idempotency-key': 'retry-me' },
    });
    expect(retried.status).toBe(201);
  });

  it('covers every write verb, not only create', async () => {
    const created = await h.client.nodes.create({ title: 'Game', slug: 'Game', kind: 'area' });

    const first = await raw(h, 'PATCH', `/nodes/${created.node.id}`, {
      body: { title: 'Renamed' },
      headers: { 'idempotency-key': 'patch-1' },
    });
    const eventsAfter = await countRows(h.db, 'event');

    const second = await raw(h, 'PATCH', `/nodes/${created.node.id}`, {
      body: { title: 'Renamed' },
      headers: { 'idempotency-key': 'patch-1' },
    });

    expect(second.status).toBe(first.status);
    expect(second.body).toEqual(first.body);
    expect(second.headers.get('idempotency-replay')).toBe('true');
    expect(await countRows(h.db, 'event')).toBe(eventsAfter);
  });

  it('ignores the header on reads', async () => {
    const first = await raw(h, 'GET', '/nodes', { headers: { 'idempotency-key': 'read-key' } });
    await h.client.nodes.create({ title: 'New', slug: 'New', kind: 'area' });
    const second = await raw(h, 'GET', '/nodes', { headers: { 'idempotency-key': 'read-key' } });

    expect((first.body as { nodes: unknown[] }).nodes).toHaveLength(0);
    // A cached read would be a bug: idempotency is about not repeating writes.
    expect((second.body as { nodes: unknown[] }).nodes).toHaveLength(1);
  });

  it('rejects an absurdly long key with 400', async () => {
    const response = await raw(h, 'POST', '/nodes', {
      body,
      headers: { 'idempotency-key': 'x'.repeat(300) },
    });
    expect(response.status).toBe(400);
  });
});
