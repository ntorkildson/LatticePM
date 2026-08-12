import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { ensurePrincipal, getPrincipal, issueToken } from '@lattice/core';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { hashToken, resolveCaller, UnauthenticatedError } from '../src/auth.js';
import { createMcpHarness, resultJson, type McpHarness } from './helpers/harness.js';
import { seedStudioTree } from './helpers/fixture.js';

/**
 * Authentication is the door; `authorize()` in `packages/core` is the decision (§7.5).
 *
 * Both are tested here because the MCP surface is where an agent's reach is defined, and because
 * the token is the same credential the HTTP server takes — a claim worth proving rather than
 * commenting, which is why this file mints one with `issueToken` — the same function
 * `apps/server` calls, now that hashing, minting, and verification live in one place
 * (`packages/core/src/tokens.ts`) instead of once per adapter.
 */
describe('authentication and authorization', () => {
  let harness: McpHarness;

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
  });

  it('accepts a token minted by the HTTP server, and resolves the same principal', async () => {
    const issued = await issueToken(harness.db, {
      principalId: harness.agent.id,
      name: 'mcp',
      // M3: `api_token.scope` is real and validated at mint time. The old shape here
      // (`{ prefix, caps }`) was never read by anything; this is the same intent in the shape
      // `tokenScopeSchema` defines.
      scope: { paths: [{ path: 'Game.Inventory' }], actions: ['write'] },
    });

    const caller = await resolveCaller(harness.db, {
      ...harness.config,
      authMode: 'token',
      token: issued.token,
    });
    expect(caller.principal.id).toBe(harness.agent.id);
    expect(caller.principal.kind).toBe('agent');
    // And the scope comes back with it. A caller that resolved the principal and dropped the
    // scope is the failure mode this whole M3 integration exists to prevent.
    expect(caller.scope?.paths.map((entry) => entry.path)).toEqual(['Game.Inventory']);
    expect(caller.scope?.actions).toEqual(['write']);

    // The stored form is a hash and nothing else; the plaintext is not recoverable.
    expect(hashToken(issued.token)).toMatch(/^[0-9a-f]{64}$/);
  });

  it('refuses an unknown, revoked, or expired token', async () => {
    await expect(
      resolveCaller(harness.db, { ...harness.config, authMode: 'token', token: 'lat_nope' }),
    ).rejects.toThrow(UnauthenticatedError);

    const issued = await issueToken(harness.db, {
      principalId: harness.agent.id,
      name: 'expired',
      expiresAt: new Date(Date.now() - 1000),
    });
    await expect(
      resolveCaller(harness.db, { ...harness.config, authMode: 'token', token: issued.token }),
    ).rejects.toThrow(/unknown, revoked, or expired/);
  });

  it('refuses to start with no token at all unless dev mode is asked for explicitly', async () => {
    await expect(
      resolveCaller(harness.db, { ...harness.config, authMode: 'token', token: null }),
    ).rejects.toThrow(/LATTICE_MCP_TOKEN is required/);

    const dev = await resolveCaller(harness.db, {
      ...harness.config,
      authMode: 'dev',
      token: null,
      devPrincipal: 'scratch-agent',
    });
    // A dev principal is an ordinary principal: attributed, auditable, never anonymous. It
    // presented no credential, so there is no scope to attenuate by — which is what null means.
    expect(dev.principal.handle).toBe('scratch-agent');
    expect(dev.principal.kind).toBe('agent');
    expect(dev.scope).toBeNull();
  });

  it('rejects a disabled principal at the door', async () => {
    const issued = await issueToken(harness.db, { principalId: harness.agent.id, name: 'mcp' });
    await harness.db.execute(
      sql`UPDATE principal SET disabled_at = now() WHERE id = ${harness.agent.id}::uuid`,
    );

    await expect(
      resolveCaller(harness.db, { ...harness.config, authMode: 'token', token: issued.token }),
    ).rejects.toThrow(/disabled/);
  });

  it('rejects every tool call from a principal that is disabled mid-session', async () => {
    // The session started while the contractor's agent was live; the token was revoked and the
    // principal disabled ten minutes later. Nothing re-authenticates a running stdio session, so
    // the check that matters is the one `packages/core` makes on every call.
    const client: Client = await harness.connectAs(harness.agent);
    expect(
      (await client.callTool({ name: 'tree', arguments: { root: 'Game', depth: 0 } })).isError,
    ).toBeFalsy();

    await harness.db.execute(
      sql`UPDATE principal SET disabled_at = now() WHERE id = ${harness.agent.id}::uuid`,
    );
    const disabled = await getPrincipal(harness.db, harness.agent.id);
    const staleSession = await harness.connectAs(disabled);

    for (const call of [
      { name: 'tree', arguments: { root: 'Game', depth: 0 } },
      { name: 'node_get', arguments: { node: 'Game.Inventory.UI' } },
      { name: 'node_brief', arguments: { node: 'Game.Inventory.UI' } },
      { name: 'search', arguments: { q: 'inven' } },
      { name: 'changelog', arguments: {} },
      { name: 'node_create', arguments: { parent: 'Game', title: 'Sneaky', kind: 'task' } },
    ]) {
      const result = await staleSession.callTool(call);
      expect(result.isError, `${call.name} should be refused`).toBe(true);
      const error = resultJson(result);
      expect(error.error).toBe('forbidden');
      expect(error.message).toContain('is disabled');
    }

    // And nothing was written.
    const corpus = await harness.service.readNodeCorpus(harness.nate);
    expect(corpus.docs.filter((doc) => doc.title === 'Sneaky')).toEqual([]);
  });

  it('attributes every write to the acting principal in the event log', async () => {
    const client = await harness.connectAs(harness.agent);
    await client.callTool({
      name: 'node_create',
      arguments: { parent: 'Game.Inventory', title: 'AgentFiled', kind: 'task' },
    });

    const events = await harness.service.listEvents(harness.nate, { limit: 1000 });
    const created = events.filter(
      (event) => event.kind === 'node.created' && event.payload.title === 'AgentFiled',
    );
    expect(created).toHaveLength(1);
    expect(created[0]?.actorId).toBe(harness.agent.id);
  });
});
