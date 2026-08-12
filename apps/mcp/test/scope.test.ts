import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ensurePrincipal, issueToken } from '@lattice/core';
import type { Principal } from '@lattice/schema';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { resolveCaller } from '../src/auth.js';
import { createMcpHarness, resultJson, type McpHarness } from './helpers/harness.js';
import { seedStudioTree } from './helpers/fixture.js';

/**
 * A path-scoped token, enforced THROUGH MCP.
 *
 * `packages/core/test/token-scope.test.ts` already proves that a scope attenuates an authorizer.
 * This file proves the thing only this adapter can get wrong, and the thing it silently did wrong
 * until M3: the MCP server authenticates ONCE at startup, and if it holds the bare `Principal`
 * that `verifyToken` returned rather than the `{ principal, scope }` pair, then every service call
 * for the rest of the session means "no attenuation" — and every path-scoped agent token in the
 * deployment is quietly unrestricted. There is no error, no log line, and no failing test
 * anywhere else in the repo, because every layer below is behaving exactly as documented.
 *
 * So these tests go through the whole path a real deployment does: mint a token with a scope,
 * resolve it with `resolveCaller` the way `main()` does, build a server from the result, and call
 * tools over a real transport. Nothing is hand-assembled; a caller built by hand in the test would
 * skip the two steps most likely to lose the scope.
 *
 * The agent here is an ADMIN on purpose. A scope must be able to restrict the most powerful
 * principal in the system — that is what "a scope only ever attenuates" has to mean to be worth
 * anything — and an agent that was already a contractor would pass these assertions for the wrong
 * reason.
 */
describe('a path-scoped MCP token', () => {
  let harness: McpHarness;
  let admin: Principal;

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
    admin = await ensurePrincipal(harness.db, {
      kind: 'agent',
      handle: 'scoped-agent',
      displayName: 'Scoped Agent',
      role: 'admin',
    });
  });

  /** A client whose credential is a token scoped to `Game.Inventory` for `write` and `post`. */
  async function scopedClient(): Promise<Client> {
    const caller = await harness.callerForScopedToken(admin, {
      paths: [{ path: 'Game.Inventory' }],
      actions: ['write', 'post'],
    });
    return harness.connectAs(caller);
  }

  it('permits a write inside the scoped subtree', async () => {
    const client = await scopedClient();
    const result = await client.callTool({
      name: 'node_update',
      arguments: { node: 'Game.Inventory.UI', objective: 'Ship the grid.' },
    });

    expect(result.isError).toBeFalsy();
    expect(resultJson(result).path).toBe('Game.Inventory.UI');
  });

  it('refuses the same write outside the scoped subtree', async () => {
    const client = await scopedClient();
    const result = await client.callTool({
      name: 'node_update',
      arguments: { node: 'Tech.Pipeline.AssetImport', objective: 'Not yours.' },
    });

    expect(result.isError).toBe(true);
    const error = resultJson(result);
    expect(error.error).toBe('forbidden');
    expect(error.message).toContain('Game.Inventory');
    expect(error.message).toContain('Tech.Pipeline.AssetImport');

    // And nothing was written. A denial that had already committed would be worse than no denial.
    const node = await harness.service.getNode(harness.nate, {
      path: 'Tech.Pipeline.AssetImport',
    });
    expect(node.node.objective).toBeNull();
  });

  it('refuses a write over the whole tree, which no subtree scope covers', async () => {
    // `node === null` means "the whole tree" to `authorize`, and creating a root is the case an
    // adapter is most likely to get backwards: reading null as "unscoped" would make the widest
    // operations in the system the ones a scoped token could reach freely.
    const client = await scopedClient();
    const result = await client.callTool({
      name: 'node_create',
      arguments: { title: 'NewRoot', kind: 'area' },
    });

    expect(result.isError).toBe(true);
    const error = resultJson(result);
    expect(error.error).toBe('forbidden');
    expect(error.message).toContain('whole tree');

    const roots = await harness.service.listRoots(harness.nate, {});
    expect(roots.map((root) => root.path).sort()).toEqual(['Game', 'Tech']);
  });

  it('refuses a verb the scope does not carry, even inside the subtree', async () => {
    // `actions: ['write', 'post']` and assigning costs `assign`. The subtree is right and the
    // verb is not, which is the second half of what a scope narrows.
    const client = await scopedClient();
    const result = await client.callTool({
      name: 'node_update',
      arguments: { node: 'Game.Inventory.UI', assignee: 'nate' },
    });

    expect(result.isError).toBe(true);
    const error = resultJson(result);
    expect(error.error).toBe('forbidden');
    expect(error.message).toContain('write, post');
  });

  it('never attenuates reads, inside the subtree or outside it', async () => {
    // The design, not an oversight: read is unrestricted everywhere in Lattice, and a scope that
    // could make one credential read-blind would be the first place in the codebase where what
    // you can see depends on which token you presented.
    const client = await scopedClient();

    for (const path of ['Game.Inventory.UI', 'Tech.Pipeline.AssetImport']) {
      const result = await client.callTool({ name: 'node_get', arguments: { node: path } });
      expect(result.isError, `${path} should be readable`).toBeFalsy();
      expect(resultJson(result).path).toBe(path);
    }
  });

  it('leaves an unscoped token exactly as powerful as its principal', async () => {
    // The control. Same admin agent, same tools, no scope on the credential — so the refusals
    // above are the scope doing its job rather than the role failing to.
    const caller = await harness.callerForScopedToken(admin, {
      paths: [{ path: 'Game' }, { path: 'Tech' }],
    });
    expect(caller.scope?.paths).toHaveLength(2);

    const unscoped = await harness.connectAs(admin);
    const result = await unscoped.callTool({
      name: 'node_update',
      arguments: { node: 'Tech.Pipeline.AssetImport', objective: 'Mine after all.' },
    });
    expect(result.isError).toBeFalsy();
  });

  it('reports the scope through whoami, so an agent can plan instead of probing', async () => {
    const client = await scopedClient();
    const me = resultJson(await client.callTool({ name: 'whoami', arguments: {} })) as Record<
      string,
      unknown
    >;

    expect(me.handle).toBe('scoped-agent');
    expect(me.kind).toBe('agent');
    expect(me.role).toBe('admin');
    expect(me.tokenScope).toMatchObject({
      paths: ['Game.Inventory'],
      actions: ['write', 'post'],
    });

    const authority = me.authority as Record<string, unknown>;
    // Admin plus a subtree scope: the role would allow everything, and the credential does not.
    expect(authority.write).toEqual(['Game.Inventory']);
    expect(authority.post).toEqual(['Game.Inventory']);
    expect(authority.assign).toBe('nothing');
    expect(authority.admin).toBe(false);
    expect(String(authority.read)).toContain('whole tree');
    expect(String(me.destructiveOperations)).toContain('proposal');
  });

  it('reports an unscoped human as unscoped, with the whole tree', async () => {
    const client = await harness.connectAs(harness.nate);
    const me = resultJson(await client.callTool({ name: 'whoami', arguments: {} })) as Record<
      string,
      unknown
    >;

    expect(me.handle).toBe('nate');
    expect(me.kind).toBe('human');
    expect(me.tokenScope).toBe('unscoped');

    const authority = me.authority as Record<string, unknown>;
    expect(authority.write).toBe('the whole tree');
    expect(authority.assign).toBe('the whole tree');
    expect(authority.admin).toBe(true);
    expect(String(me.destructiveOperations)).toContain('Direct');
  });

  it('follows the subtree when it moves, with no repair pass', async () => {
    // ONE token, resolved twice, with a rename in between. The scope is stored as a node id plus
    // a mint-time path and `verifyToken` re-derives the live path on every authentication, which
    // is why `api_token` needs no `repairGrantPaths` equivalent. Re-minting a second token here
    // would prove nothing: the claim is about the credential that already exists.
    const issued = await issueToken(harness.db, {
      principalId: admin.id,
      name: 'follows-the-work',
      scope: { paths: [{ path: 'Game.Inventory' }], actions: ['write'] },
    });
    const tokenConfig = { ...harness.config, authMode: 'token' as const, token: issued.token };

    const before = await resolveCaller(harness.db, tokenConfig);
    expect(before.scope?.paths[0]?.path).toBe('Game.Inventory');

    await harness.service.moveNode(harness.nate, {
      node: { path: 'Game.Inventory' },
      newSlug: 'Inv',
    });

    const after = await resolveCaller(harness.db, tokenConfig);
    expect(after.scope?.paths[0]?.path).toBe('Game.Inv');
    expect(after.scope?.paths[0]?.nodeId).toBe(before.scope?.paths[0]?.nodeId);

    const client = await harness.connectAs(after);
    const result = await client.callTool({
      name: 'node_update',
      arguments: { node: 'Game.Inv.UI', objective: 'Still reachable.' },
    });
    expect(result.isError).toBeFalsy();
  });
});
