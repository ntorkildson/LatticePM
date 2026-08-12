import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Node, Principal, TokenScope } from '@lattice/schema';
import { rolePolicy, scopedAuthorizer, type Action, type Authorizer } from '../src/authorize.js';
import { ForbiddenError } from '../src/errors.js';
import { ensurePrincipal } from '../src/principals.js';
import { issueToken, verifyToken } from '../src/tokens.js';
import type { Caller } from '../src/context.js';
import { createHarness, type Harness } from './helpers/harness.js';

/**
 * Path-scoped tokens (M3 ask #1).
 *
 * The property under test is one sentence long and everything here is an attempt to break it:
 * **a token scope subtracts and never adds.** Half of this file runs with no database, against
 * `scopedAuthorizer` directly, because attenuation is a pure function and a pure test of it is
 * exhaustive in a way an end-to-end one is not. The other half goes through `issueToken` /
 * `verifyToken` / `LatticeService`, because the plumbing is where a correct predicate gets
 * connected to the wrong thing.
 */

let h: Harness;

function fakeNode(path: string): Node {
  return {
    id: '00000000-0000-0000-0000-0000000000aa',
    parentId: null,
    path,
    slug: path.split('.').at(-1)!,
    title: path,
    kind: 'area',
    workflowId: '00000000-0000-0000-0000-0000000000bb',
    state: 'idea',
    stateCategory: 'open',
    progress: 0,
    objective: null,
    body: null,
    ext: {},
    assigneeId: null,
    pmId: null,
    sortKey: 'a0',
    facetsResolved: {},
    createdBy: null,
    createdAt: new Date(0),
    updatedAt: new Date(0),
    archivedAt: null,
  };
}

function principalWith(role: Principal['role'], kind: Principal['kind'] = 'human'): Principal {
  return {
    id: '00000000-0000-0000-0000-0000000000cc',
    kind,
    handle: role,
    displayName: role,
    role,
    createdAt: new Date(0),
    disabledAt: null,
  };
}

function scope(paths: string[], actions?: TokenScope['actions']): TokenScope {
  const entries = paths.map((path, i) => ({
    nodeId: `00000000-0000-0000-0000-00000000000${i}`,
    path,
  }));
  return actions === undefined ? { paths: entries } : { paths: entries, actions };
}

beforeAll(async () => {
  h = await createHarness();
});
beforeEach(async () => {
  await h.reset();
});
afterAll(async () => {
  await h.close();
});

// ---------------------------------------------------------------------------
// The predicate
// ---------------------------------------------------------------------------

describe('scopedAuthorizer', () => {
  const admin = principalWith('admin');
  const member = principalWith('member');
  const base: Authorizer = rolePolicy();

  it('returns the base authorizer unchanged when there is no scope', () => {
    expect(scopedAuthorizer(base, null)).toBe(base);
  });

  it('RESTRICTS AN ADMIN. A scoped token is a restricted token whoever holds it', () => {
    const scoped = scopedAuthorizer(base, scope(['Game.Audio']));

    // The same principal, unscoped, may do all of this.
    expect(base(admin, 'write', fakeNode('Game.Art')).allowed).toBe(true);
    expect(base(admin, 'admin', null).allowed).toBe(true);

    // Presenting the scoped credential, they may not.
    expect(scoped(admin, 'write', fakeNode('Game.Art')).allowed).toBe(false);
    expect(scoped(admin, 'admin', null).allowed).toBe(false);
    // And may still do what the scope covers.
    expect(scoped(admin, 'write', fakeNode('Game.Audio.Mixer')).allowed).toBe(true);
  });

  it('DENIES THE WHOLE TREE. `node === null` is not "unscoped"', () => {
    const scoped = scopedAuthorizer(base, scope(['Game.Audio']));
    for (const action of ['write', 'post', 'assign', 'admin'] as Action[]) {
      const decision = scoped(admin, action, null);
      expect(decision.allowed).toBe(false);
      expect(decision.reason).toMatch(/whole tree/);
    }
  });

  it('never attenuates read, whatever the scope says', () => {
    const scoped = scopedAuthorizer(base, scope(['Game.Audio'], ['write']));
    expect(scoped(member, 'read', fakeNode('Game.Art.Characters')).allowed).toBe(true);
    // Including over the whole tree: the corpus read and the event feed both pass null.
    expect(scoped(member, 'read', null).allowed).toBe(true);
  });

  it('covers the scoped node itself and everything beneath it, and nothing beside it', () => {
    const scoped = scopedAuthorizer(base, scope(['Game.Audio']));
    expect(scoped(member, 'write', fakeNode('Game.Audio')).allowed).toBe(true);
    expect(scoped(member, 'write', fakeNode('Game.Audio.Mixer.Reverb')).allowed).toBe(true);
    expect(scoped(member, 'write', fakeNode('Game.AudioTools')).allowed).toBe(false);
    expect(scoped(member, 'write', fakeNode('Game')).allowed).toBe(false);
  });

  it('takes the union of several scoped subtrees', () => {
    const scoped = scopedAuthorizer(base, scope(['Game.Audio', 'Tech.Build']));
    expect(scoped(member, 'write', fakeNode('Game.Audio.Mixer')).allowed).toBe(true);
    expect(scoped(member, 'write', fakeNode('Tech.Build.CI')).allowed).toBe(true);
    expect(scoped(member, 'write', fakeNode('Tech.Engine')).allowed).toBe(false);
  });

  it('narrows further by verb when the scope names actions', () => {
    const scoped = scopedAuthorizer(base, scope(['Game.Audio'], ['post']));
    const inScope = fakeNode('Game.Audio.Mixer');
    expect(scoped(member, 'post', inScope).allowed).toBe(true);
    expect(scoped(member, 'write', inScope).allowed).toBe(false);
    expect(scoped(member, 'write', inScope).reason).toMatch(/carries post, not write/);
  });

  it('cannot turn a denial into an allow — every branch below it only subtracts', () => {
    const denyAll: Authorizer = () => ({ allowed: false, reason: 'no' });
    const scoped = scopedAuthorizer(denyAll, scope(['Game']));
    for (const action of ['read', 'write', 'post', 'assign', 'admin'] as Action[]) {
      expect(scoped(admin, action, fakeNode('Game.Audio')).allowed).toBe(false);
      expect(scoped(admin, action, null).allowed).toBe(false);
    }
  });

  it('does not widen a contractor: the scope is ANDed with their grants, not ORed', () => {
    const contractor = principalWith('contractor');
    // A grant over Game.Art, and a token scoped to Game.Audio. The intersection is empty.
    const withGrant = rolePolicy([
      { id: 'g', nodeId: 'n', path: 'Game.Art', actions: ['write'] },
    ]);
    const scoped = scopedAuthorizer(withGrant, scope(['Game.Audio']));
    expect(scoped(contractor, 'write', fakeNode('Game.Art.Characters')).allowed).toBe(false);
    expect(scoped(contractor, 'write', fakeNode('Game.Audio.Mixer')).allowed).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// The plumbing
// ---------------------------------------------------------------------------

async function studioTree(): Promise<{ game: string; audio: string; art: string }> {
  const game = await h.service.createNode(h.nate, { title: 'Game', kind: 'area' });
  const audio = await h.service.createNode(h.nate, {
    parent: { id: game.node.id },
    title: 'Audio',
    kind: 'feature',
  });
  const art = await h.service.createNode(h.nate, {
    parent: { id: game.node.id },
    title: 'Art',
    kind: 'feature',
  });
  return { game: game.node.id, audio: audio.node.id, art: art.node.id };
}

describe('issuing and verifying a scoped token', () => {
  it('resolves the requested subtrees to (nodeId, path) pairs and returns them', async () => {
    const t = await studioTree();
    const issued = await issueToken(h.db, {
      principalId: h.agent.id,
      name: 'audio-agent',
      scope: { paths: [{ path: 'Game.Audio' }], actions: ['write'] },
    });

    expect(issued.scope).toEqual({
      paths: [{ nodeId: t.audio, path: 'Game.Audio' }],
      actions: ['write'],
    });
  });

  it('refuses to mint a token scoped to a path that names no node', async () => {
    await studioTree();
    await expect(
      issueToken(h.db, {
        principalId: h.agent.id,
        name: 'nowhere',
        scope: { paths: [{ path: 'Game.Nowhere' }] },
      }),
    ).rejects.toThrow(/no node at path/);
  });

  it('mints an unscoped token when no scope is asked for, and says so', async () => {
    const issued = await issueToken(h.db, { principalId: h.agent.id, name: 'plain' });
    expect(issued.scope).toBeNull();

    const verified = await verifyToken(h.db, issued.token);
    expect(verified.ok).toBe(true);
    if (!verified.ok) throw new Error('unreachable');
    expect(verified.scope).toBeNull();
  });

  it('hands the scope back on verification, so a transport can build a Caller', async () => {
    const t = await studioTree();
    const issued = await issueToken(h.db, {
      principalId: h.agent.id,
      name: 'audio-agent',
      scope: { paths: [{ id: t.audio }] },
    });

    const verified = await verifyToken(h.db, issued.token);
    expect(verified.ok).toBe(true);
    if (!verified.ok) throw new Error('unreachable');
    expect(verified.principal.id).toBe(h.agent.id);
    expect(verified.scope).toEqual({ paths: [{ nodeId: t.audio, path: 'Game.Audio' }] });
  });

  /**
   * The move question, which `path_grant` answers with a repair pass and this answers by not
   * needing one. If this ever fails, somebody has started reading the STORED path.
   */
  it('follows the subtree when it moves, with no repair pass', async () => {
    const t = await studioTree();
    const issued = await issueToken(h.db, {
      principalId: h.agent.id,
      name: 'audio-agent',
      scope: { paths: [{ id: t.audio }] },
    });

    const tech = await h.service.createNode(h.nate, { title: 'Tech', kind: 'area' });
    await h.service.moveNode(h.nate, {
      node: { id: t.audio },
      newParent: { id: tech.node.id },
    });

    const verified = await verifyToken(h.db, issued.token);
    if (!verified.ok) throw new Error('unreachable');
    expect(verified.scope).toEqual({ paths: [{ nodeId: t.audio, path: 'Tech.Audio' }] });

    // The stored row still records where it was at mint time, which is the point of storing it.
    const stored = await h.db.execute<{ scope: { paths: { path: string }[] } }>(
      sql`SELECT scope FROM api_token WHERE id = ${issued.id}::uuid`,
    );
    expect(stored.rows[0]?.scope.paths[0]?.path).toBe('Game.Audio');
  });

  it('refuses a token whose stored scope is malformed rather than treating it as unscoped', async () => {
    const issued = await issueToken(h.db, { principalId: h.agent.id, name: 'corrupt' });
    await h.db.execute(
      sql`UPDATE api_token SET scope = '{"paths": "not-an-array"}'::jsonb WHERE id = ${issued.id}::uuid`,
    );
    const verified = await verifyToken(h.db, issued.token);
    expect(verified).toEqual({ ok: false, reason: 'unknown' });
  });
});

describe('a scoped Caller through the service', () => {
  async function scopedCaller(
    principal: Principal,
    paths: { id: string }[],
    actions?: TokenScope['actions'],
  ): Promise<Caller> {
    const issued = await issueToken(h.db, {
      principalId: principal.id,
      name: 'scoped',
      scope: actions === undefined ? { paths } : { paths, actions },
    });
    const verified = await verifyToken(h.db, issued.token);
    if (!verified.ok) throw new Error('token did not verify');
    return { principal: verified.principal, scope: verified.scope };
  }

  it('lets an agent write inside its scope and refuses it outside', async () => {
    const t = await studioTree();
    const caller = await scopedCaller(h.agent, [{ id: t.audio }]);

    await h.service.patchNode(caller, { id: t.audio }, { title: 'Audio (scoped write)' });
    const audio = await h.service.getNode(caller, { id: t.audio });
    expect(audio.node.title).toBe('Audio (scoped write)');

    await expect(
      h.service.patchNode(caller, { id: t.art }, { title: 'nope' }),
    ).rejects.toBeInstanceOf(ForbiddenError);
  });

  it('leaves reads open everywhere, which is the whole design', async () => {
    const t = await studioTree();
    const caller = await scopedCaller(h.agent, [{ id: t.audio }]);

    const art = await h.service.getNode(caller, { id: t.art });
    expect(art.node.path).toBe('Game.Art');
    const corpus = await h.service.readNodeCorpus(caller);
    expect(corpus.docs.map((doc) => doc.path)).toContain('Game.Art');
  });

  it('refuses an instance-wide operation, because null is the whole tree', async () => {
    const t = await studioTree();
    // An ADMIN, so the base policy allows it and only the scope can refuse.
    const caller = await scopedCaller(h.nate, [{ id: t.audio }]);
    await expect(h.service.createInvite(caller, { role: 'member' })).rejects.toBeInstanceOf(
      ForbiddenError,
    );
    // And creating a root, which is `write` against null.
    await expect(
      h.service.createNode(caller, { title: 'Rogue', kind: 'area' }),
    ).rejects.toBeInstanceOf(ForbiddenError);
  });

  it('narrows an admin to their scope while leaving the unscoped principal untouched', async () => {
    const t = await studioTree();
    const caller = await scopedCaller(h.nate, [{ id: t.audio }]);

    await expect(
      h.service.patchNode(caller, { id: t.art }, { title: 'nope' }),
    ).rejects.toBeInstanceOf(ForbiddenError);

    // The same admin, presenting no token, is unaffected.
    await h.service.patchNode(h.nate, { id: t.art }, { title: 'still an admin' });
    const art = await h.service.getNode(h.nate, { id: t.art });
    expect(art.node.title).toBe('still an admin');
  });

  it('applies the scope even when an authorizer override was injected', async () => {
    const { LatticeService } = await import('../src/service.js');
    const { allowAllAuthenticated } = await import('../src/authorize.js');
    const t = await studioTree();
    const permissive = new LatticeService({ db: h.db, authorizer: allowAllAuthenticated });
    const caller = await scopedCaller(h.nate, [{ id: t.audio }]);

    await expect(
      permissive.patchNode(caller, { id: t.art }, { title: 'nope' }),
    ).rejects.toBeInstanceOf(ForbiddenError);
  });

  it('narrows by verb: a write-only scope may not post', async () => {
    const t = await studioTree();
    const caller = await scopedCaller(h.agent, [{ id: t.audio }], ['write']);

    await h.service.patchNode(caller, { id: t.audio }, { objective: 'mix the trailer' });
    await expect(
      h.service.postMessage(caller, {
        channel: { id: t.audio },
        body: [{ type: 'text', spans: [{ text: 'hello' }] }],
      }),
    ).rejects.toBeInstanceOf(ForbiddenError);
  });

  it('is not a way to give an agent authority it does not have', async () => {
    const t = await studioTree();
    const contractor = await ensurePrincipal(h.db, {
      kind: 'agent',
      handle: 'audio-bot',
      displayName: 'Audio bot',
      role: 'contractor',
    });
    // Scoped to Game.Audio, but holding no path grant at all. The scope subtracts from nothing.
    const caller = await scopedCaller(contractor, [{ id: t.audio }]);
    await expect(
      h.service.patchNode(caller, { id: t.audio }, { title: 'nope' }),
    ).rejects.toBeInstanceOf(ForbiddenError);
  });
});

describe('the scope schema', () => {
  it('refuses an empty subtree list rather than minting a token that can do nothing', async () => {
    await expect(
      issueToken(h.db, { principalId: h.agent.id, name: 'empty', scope: { paths: [] } }),
    ).rejects.toBeInstanceOf(Error);
  });

  it('deduplicates two refs naming the same node', async () => {
    const t = await studioTree();
    const issued = await issueToken(h.db, {
      principalId: h.agent.id,
      name: 'dupes',
      scope: { paths: [{ id: t.audio }, { path: 'Game.Audio' }] },
    });
    expect(issued.scope?.paths).toHaveLength(1);
  });

  it('does not check the issuer’s own authority, because attenuation cannot escalate', async () => {
    const t = await studioTree();
    // A contractor with no grants mints a token scoped to a subtree they cannot write in. The
    // token is *less* capable than its holder, so there is nothing to escalate — and the holder
    // still fails their own policy, which the test above proves.
    const dana = await ensurePrincipal(h.db, {
      kind: 'human',
      handle: 'dana',
      displayName: 'Dana',
      role: 'contractor',
    });
    const issued = await issueToken(h.db, {
      principalId: dana.id,
      name: 'wishful',
      scope: { paths: [{ id: t.game }] },
    });
    expect(issued.scope?.paths[0]?.path).toBe('Game');
  });

  it('surfaces a validation error, not a foreign key violation, for a nonsense scope', async () => {
    await studioTree();
    await expect(
      issueToken(h.db, {
        principalId: h.agent.id,
        name: 'bad-verb',
        // `read` is not grantable and must not be expressible: read is never restricted.
        scope: { paths: [{ path: 'Game' }], actions: ['read' as 'write'] },
      }),
    ).rejects.toBeInstanceOf(Error);
  });
});
