import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { LatticeApiError } from '@lattice/sdk';
import { issueToken, revokeToken } from '../src/auth.js';
import { createApiHarness, raw, type ApiHarness } from './helpers/harness.js';

/**
 * Authentication.
 *
 * The one access-control behaviour the studio needs on day one is that a token going quiet
 * actually goes quiet (§7.5). Everything else — scopes, prefixes, capabilities — is deliberately
 * not built, and these tests are careful not to imply it is.
 */
describe('authentication', () => {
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

  it('rejects every authenticated endpoint without a token', async () => {
    const endpoints: [string, string, unknown?][] = [
      ['GET', '/nodes'],
      ['POST', '/nodes', { title: 'X', kind: 'area' }],
      ['GET', '/events'],
      ['GET', '/workflows'],
      ['GET', '/node-kinds'],
      ['GET', '/facet-keys'],
      ['POST', '/edges', { kind: 'blocks', src: { path: 'A' }, dst: { path: 'B' } }],
      ['GET', '/search?q=x'],
    ];

    for (const [method, path, body] of endpoints) {
      const response = await raw(h, method, path, { token: null, ...(body ? { body } : {}) });
      expect(response.status, `${method} ${path}`).toBe(401);
      expect(response.body).toMatchObject({ error: { code: 'unauthenticated' } });
    }
  });

  it('leaves the public endpoints open', async () => {
    for (const path of ['/health', '/ready', '/openapi.json', '/docs']) {
      const response = await raw(h, 'GET', path, { token: null });
      expect(response.status, path).toBe(200);
    }
  });

  it('rejects an unknown token', async () => {
    const response = await raw(h, 'GET', '/nodes', { token: 'lat_not-a-real-token' });
    expect(response.status).toBe(401);
  });

  it('rejects a revoked token', async () => {
    const issued = await issueToken(h.db, { principalId: h.nate.id, name: 'temporary' });
    expect((await raw(h, 'GET', '/nodes', { token: issued.token })).status).toBe(200);

    await revokeToken(h.db, issued.id);
    expect((await raw(h, 'GET', '/nodes', { token: issued.token })).status).toBe(401);
  });

  it('rejects an expired token', async () => {
    const issued = await issueToken(h.db, {
      principalId: h.nate.id,
      name: 'expired',
      expiresAt: new Date(Date.now() - 1000),
    });
    expect((await raw(h, 'GET', '/nodes', { token: issued.token })).status).toBe(401);
  });

  it('rejects a disabled principal even with a valid token', async () => {
    await h.db.execute(
      sql`UPDATE principal SET disabled_at = now() WHERE id = ${h.agent.id}::uuid`,
    );
    const response = await raw(h, 'GET', '/nodes', { token: h.agentToken });
    expect(response.status).toBe(401);
    expect(String((response.body as { error: { message: string } }).error.message)).toContain(
      'disabled',
    );
  });

  it('attributes writes to the principal behind the token', async () => {
    const agentClient = h.anonymous;
    agentClient.setToken(h.agentToken);

    const created = await agentClient.nodes.create({ title: 'Agent work', kind: 'task' });
    expect(created.node.createdBy).toBe(h.agent.id);

    const page = await h.client.events.list({});
    expect(page.events.at(-1)?.actorId).toBe(h.agent.id);
    agentClient.setToken(undefined);
  });

  it('surfaces a 401 through the SDK as a typed error', async () => {
    await expect(h.anonymous.nodes.listRoots()).rejects.toBeInstanceOf(LatticeApiError);
    await expect(h.anonymous.nodes.listRoots()).rejects.toMatchObject({
      status: 401,
      code: 'unauthenticated',
      retryable: false,
    });
  });

  it('runs unauthenticated requests as the dev principal in dev mode only', async () => {
    const dev = await createApiHarness({
      realtime: false,
      config: { authMode: 'dev', devPrincipal: 'dev-escape-hatch' },
    });
    try {
      await dev.reset();
      const response = await raw(dev, 'GET', '/nodes', { token: null });
      expect(response.status).toBe(200);

      const created = await raw(dev, 'POST', '/nodes', {
        token: null,
        body: { title: 'Dev node', kind: 'area' },
      });
      expect(created.status).toBe(201);
      // A dev-mode write is attributed, not anonymous.
      const node = (created.body as { node: { createdBy: string } }).node;
      const principals = await dev.db.execute<{ handle: string }>(
        sql`SELECT handle FROM principal WHERE id = ${node.createdBy}::uuid`,
      );
      expect(principals.rows[0]?.handle).toBe('dev-escape-hatch');
    } finally {
      await dev.close();
    }
  });
});
