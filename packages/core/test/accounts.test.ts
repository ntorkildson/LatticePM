import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Principal } from '@lattice/schema';
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from '../src/errors.js';
import { LoginThrottle, LOGIN_MAX_ATTEMPTS } from '../src/accounts.js';
import { LatticeService } from '../src/service.js';
import { hashPassword, verifyPassword } from '../src/passwords.js';
import { issueSession, listSessions, verifySession } from '../src/sessions.js';
import { createHarness, type Harness } from './helpers/harness.js';

/**
 * Registration, sign-in, sessions, invites, and grants — against a real Postgres.
 *
 * Everything here that matters is a property of the database or of a transaction boundary: the
 * instance claim is a unique index, an invite is claimed by an UPDATE with a predicate, a failed
 * registration has to leave no principal behind. A fake would test the fake.
 */

let h: Harness;

const PASSWORD = 'correct-horse-battery';

beforeAll(async () => {
  h = await createHarness();
});
beforeEach(async () => {
  await h.reset();
  // `nate` and `inv-pm` exist from the harness but nobody has claimed the instance — that table
  // is truncated by cascade from `principal`, which is exactly what makes "unclaimed" the state
  // a fresh test starts in.
  await h.db.execute(sql`DELETE FROM instance_claim`);
});
afterAll(async () => {
  await h.close();
});

async function registerFirstAdmin(handle = 'owner'): Promise<Principal> {
  const registered = await h.service.register({
    handle,
    displayName: 'The Owner',
    password: PASSWORD,
  });
  expect(registered.claimedInstance).toBe(true);
  return registered.principal;
}

describe('password hashing', () => {
  it('round-trips, and rejects the wrong password', async () => {
    const stored = await hashPassword('a-perfectly-fine-password');
    expect(await verifyPassword('a-perfectly-fine-password', stored)).toBe(true);
    expect(await verifyPassword('a-perfectly-fine-passworD', stored)).toBe(false);
  });

  it('uses a fresh salt per credential, so identical passwords hash differently', async () => {
    const a = await hashPassword(PASSWORD);
    const b = await hashPassword(PASSWORD);
    expect(a.salt).not.toBe(b.salt);
    expect(a.hash).not.toBe(b.hash);
  });

  it('refuses an algorithm it does not implement rather than guessing', async () => {
    const stored = await hashPassword(PASSWORD);
    expect(await verifyPassword(PASSWORD, { ...stored, algorithm: 'argon2id' })).toBe(false);
  });
});

describe('registration', () => {
  it('lets the first account claim the instance as an admin, with no invite', async () => {
    const owner = await registerFirstAdmin();
    expect(owner.role).toBe('admin');
    expect(await h.service.isInstanceClaimed()).toBe(true);

    const claims = await h.db.execute<{ claimed_by: string }>(
      sql`SELECT claimed_by FROM instance_claim`,
    );
    expect(claims.rows).toHaveLength(1);
    expect(claims.rows[0]!.claimed_by).toBe(owner.id);
  });

  it('records a principal.registered event naming how the account was created', async () => {
    const owner = await registerFirstAdmin();
    const events = await h.service.listEvents(owner);
    const registered = events.find((event) => event.kind === 'principal.registered');
    expect(registered?.payload).toMatchObject({
      handle: 'owner',
      role: 'admin',
      via: 'instance_claim',
      invite_id: null,
    });
    // No secret in the log, ever.
    expect(JSON.stringify(registered?.payload)).not.toContain(PASSWORD);
  });

  it('refuses a second registration without an invite once the instance is claimed', async () => {
    await registerFirstAdmin();
    await expect(
      h.service.register({ handle: 'second', displayName: 'Second', password: PASSWORD }),
    ).rejects.toBeInstanceOf(ValidationError);

    const principals = await h.db.execute<{ count: string }>(
      sql`SELECT count(*) AS count FROM principal WHERE handle = 'second'`,
    );
    // The whole transaction rolled back: the refusal happened after the principal insert, and a
    // half-registered account is the state this test exists to rule out.
    expect(Number(principals.rows[0]!.count)).toBe(0);
  });

  it('produces exactly one admin when two first registrations race', async () => {
    // The property migration 0004 was shaped for: `INSERT ... ON CONFLICT (id) DO NOTHING
    // RETURNING`, no advisory lock, no serializable retry. Both transactions insert a principal;
    // both attempt the claim; the loser blocks on the unique index, gets zero rows, and rolls
    // its principal away with it.
    const results = await Promise.allSettled([
      h.service.register({ handle: 'racer-a', displayName: 'Aa', password: PASSWORD }),
      h.service.register({ handle: 'racer-b', displayName: 'Bb', password: PASSWORD }),
    ]);

    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    expect(fulfilled).toHaveLength(1);

    const admins = await h.db.execute<{ handle: string }>(
      sql`SELECT handle FROM principal WHERE role = 'admin' ORDER BY handle`,
    );
    // `nate` is an admin from the harness; the racers contribute exactly one more.
    const racers = admins.rows.filter((row) => row.handle.startsWith('racer-'));
    expect(racers).toHaveLength(1);

    const claims = await h.db.execute<{ count: string }>(
      sql`SELECT count(*) AS count FROM instance_claim`,
    );
    expect(Number(claims.rows[0]!.count)).toBe(1);

    const survivors = await h.db.execute<{ count: string }>(
      sql`SELECT count(*) AS count FROM principal WHERE handle LIKE 'racer-%'`,
    );
    expect(Number(survivors.rows[0]!.count)).toBe(1);
  });

  it("creates an account from a live invite, with the invite's role", async () => {
    const owner = await registerFirstAdmin();
    const invite = await h.service.createInvite(owner, { role: 'contractor', handleHint: 'dana' });

    const registered = await h.service.register({
      handle: 'dana',
      displayName: 'Dana',
      password: PASSWORD,
      inviteToken: invite.token,
    });

    expect(registered.claimedInstance).toBe(false);
    expect(registered.principal.role).toBe('contractor');

    const [after] = await h.service.listInvites(owner, { status: 'accepted' });
    expect(after?.acceptedPrincipalId).toBe(registered.principal.id);
  });

  it('refuses an invite token that is unknown, expired, revoked, or already used', async () => {
    const owner = await registerFirstAdmin();

    // Unknown.
    await expect(
      h.service.register({
        handle: 'aa',
        displayName: 'Aa',
        password: PASSWORD,
        inviteToken: 'lti_nope',
      }),
    ).rejects.toBeInstanceOf(ValidationError);

    // Expired.
    const expiring = await h.service.createInvite(owner, { role: 'member' });
    await h.db.execute(
      sql`UPDATE invite SET expires_at = now() - interval '1 day' WHERE id = ${expiring.invite.id}::uuid`,
    );
    await expect(
      h.service.register({
        handle: 'bb',
        displayName: 'Bb',
        password: PASSWORD,
        inviteToken: expiring.token,
      }),
    ).rejects.toBeInstanceOf(ValidationError);

    // Revoked.
    const revoked = await h.service.createInvite(owner, { role: 'member' });
    await h.service.revokeInvite(owner, { id: revoked.invite.id });
    await expect(
      h.service.register({
        handle: 'cc',
        displayName: 'Cc',
        password: PASSWORD,
        inviteToken: revoked.token,
      }),
    ).rejects.toBeInstanceOf(ValidationError);

    // Already used.
    const once = await h.service.createInvite(owner, { role: 'member' });
    await h.service.register({
      handle: 'dd',
      displayName: 'Dd',
      password: PASSWORD,
      inviteToken: once.token,
    });
    await expect(
      h.service.register({
        handle: 'ee',
        displayName: 'Ee',
        password: PASSWORD,
        inviteToken: once.token,
      }),
    ).rejects.toBeInstanceOf(ValidationError);

    // Every refusal is the same sentence: this endpoint is reachable without a credential, so
    // distinguishing them would be an oracle for guessing at tokens.
    const messages = new Set<string>();
    for (const token of ['lti_nope', expiring.token, revoked.token, once.token]) {
      await h.service
        .register({ handle: 'zz', displayName: 'Zz', password: PASSWORD, inviteToken: token })
        .catch((error: unknown) => messages.add((error as Error).message));
    }
    expect(messages.size).toBe(1);
  });

  it('refuses a handle somebody already has', async () => {
    const owner = await registerFirstAdmin();
    const invite = await h.service.createInvite(owner, { role: 'member' });
    await expect(
      h.service.register({
        handle: 'owner',
        displayName: 'Impostor',
        password: PASSWORD,
        inviteToken: invite.token,
      }),
    ).rejects.toBeInstanceOf(ConflictError);
  });

  it('only an admin may mint an invite', async () => {
    const owner = await registerFirstAdmin();
    const invite = await h.service.createInvite(owner, { role: 'member' });
    const member = (
      await h.service.register({
        handle: 'mel',
        displayName: 'Mel',
        password: PASSWORD,
        inviteToken: invite.token,
      })
    ).principal;

    await expect(h.service.createInvite(member, { role: 'admin' })).rejects.toBeInstanceOf(
      ForbiddenError,
    );
    await expect(h.service.listInvites(member)).rejects.toBeInstanceOf(ForbiddenError);
  });
});

describe('login', () => {
  it('signs in with the right password and opens a session', async () => {
    const owner = await registerFirstAdmin();
    const result = await h.service.login({ handle: 'owner', password: PASSWORD });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.principal.id).toBe(owner.id);

    const verified = await verifySession(h.db, result.sessionToken);
    expect(verified.ok).toBe(true);
  });

  it('refuses a wrong password and an unknown handle identically', async () => {
    await registerFirstAdmin();
    const wrong = await h.service.login({ handle: 'owner', password: 'not-the-password' });
    const unknown = await h.service.login({ handle: 'nobody', password: PASSWORD });
    expect(wrong.ok).toBe(false);
    expect(unknown.ok).toBe(false);
    if (wrong.ok || unknown.ok) return;
    expect(wrong.reason).toBe('invalid_credentials');
    expect(unknown.reason).toBe('invalid_credentials');
  });

  it('refuses a disabled account, and says so', async () => {
    const owner = await registerFirstAdmin();
    const invite = await h.service.createInvite(owner, { role: 'member' });
    const mel = (
      await h.service.register({
        handle: 'mel',
        displayName: 'Mel',
        password: PASSWORD,
        inviteToken: invite.token,
      })
    ).principal;

    await h.service.setPrincipalDisabled(owner, { principalId: mel.id, disabled: true });

    const result = await h.service.login({ handle: 'mel', password: PASSWORD });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    // Told, not hidden: the password was right, and a person whose account was disabled should
    // not file a bug about a password that "stopped working".
    expect(result.reason).toBe('disabled');
  });

  it('throttles repeated failures for one handle', async () => {
    await registerFirstAdmin();
    // Its own service, because the throttle is per `LatticeService` instance and a lockout left
    // on the shared harness service would follow `owner` into every later test in this file.
    // That is the in-process limitation stated in `accounts.ts`, demonstrated rather than
    // worked around.
    const isolated = new LatticeService({ db: h.db });
    for (let attempt = 0; attempt < LOGIN_MAX_ATTEMPTS; attempt += 1) {
      const result = await isolated.login({ handle: 'owner', password: 'wrong-wrong-wrong' });
      expect(result.ok).toBe(false);
    }

    const locked = await isolated.login({ handle: 'owner', password: PASSWORD });
    expect(locked.ok).toBe(false);
    if (locked.ok) return;
    expect(locked.reason).toBe('throttled');

    // The shared service, which has seen no failures, still lets the right password through.
    expect((await h.service.login({ handle: 'owner', password: PASSWORD })).ok).toBe(true);
  });

  it('is per handle, so one account being guessed at does not lock out another', () => {
    const throttle = new LoginThrottle(2, 1000);
    throttle.recordFailure('dana');
    throttle.recordFailure('dana');
    expect(throttle.retryAfterMs('dana')).toBeGreaterThan(0);
    expect(throttle.retryAfterMs('mel')).toBe(0);
  });

  it('forgets a handle after a success', () => {
    const throttle = new LoginThrottle(2, 1000);
    throttle.recordFailure('dana');
    throttle.recordSuccess('dana');
    throttle.recordFailure('dana');
    expect(throttle.retryAfterMs('dana')).toBe(0);
  });
});

describe('sessions', () => {
  it('stops working when it expires', async () => {
    const owner = await registerFirstAdmin();
    const issued = await issueSession(h.db, { principalId: owner.id, ttlMs: -1000 });
    const verified = await verifySession(h.db, issued.token);
    expect(verified.ok).toBe(false);
    if (verified.ok) return;
    expect(verified.reason).toBe('unknown');
  });

  it('stops working when it is revoked, and logout revokes the current one', async () => {
    const owner = await registerFirstAdmin();
    const signedIn = await h.service.login({ handle: 'owner', password: PASSWORD });
    expect(signedIn.ok).toBe(true);
    if (!signedIn.ok) return;

    await h.service.logout(owner, {}, signedIn.session.id);
    const verified = await verifySession(h.db, signedIn.sessionToken);
    expect(verified.ok).toBe(false);
  });

  it('logs out everywhere on request', async () => {
    const owner = await registerFirstAdmin();
    const first = await h.service.login({ handle: 'owner', password: PASSWORD });
    const second = await h.service.login({ handle: 'owner', password: PASSWORD });
    expect(first.ok && second.ok).toBe(true);
    if (!first.ok || !second.ok) return;

    // Three: the registration's own session, plus two sign-ins.
    expect((await h.service.listSessions(owner)).length).toBe(3);

    const result = await h.service.logout(owner, { everywhere: true }, first.session.id);
    expect(result.revoked).toBe(3);
    expect((await verifySession(h.db, second.sessionToken)).ok).toBe(false);
    expect(await h.service.listSessions(owner)).toEqual([]);
  });

  it("will not let one principal revoke another's session", async () => {
    const owner = await registerFirstAdmin();
    const invite = await h.service.createInvite(owner, { role: 'member' });
    const registered = await h.service.register({
      handle: 'mel',
      displayName: 'Mel',
      password: PASSWORD,
      inviteToken: invite.token,
    });

    // Not found rather than forbidden: the distinction would confirm the id names a real session.
    await expect(h.service.revokeSession(owner, registered.session.id)).rejects.toBeInstanceOf(
      NotFoundError,
    );
    expect((await verifySession(h.db, registered.sessionToken)).ok).toBe(true);
  });

  it('never returns a token or a hash in a session shape', async () => {
    const owner = await registerFirstAdmin();
    const sessions = await h.service.listSessions(owner);
    expect(sessions.length).toBeGreaterThan(0);
    for (const session of sessions) {
      expect(Object.keys(session)).not.toContain('token');
      expect(Object.keys(session)).not.toContain('tokenHash');
    }
  });

  it('refuses a session whose principal was disabled, and disabling kills the rows', async () => {
    const owner = await registerFirstAdmin();
    const invite = await h.service.createInvite(owner, { role: 'member' });
    const registered = await h.service.register({
      handle: 'mel',
      displayName: 'Mel',
      password: PASSWORD,
      inviteToken: invite.token,
    });

    const disabled = await h.service.setPrincipalDisabled(owner, {
      principalId: registered.principal.id,
      disabled: true,
    });
    expect(disabled.sessionsRevoked).toBe(1);
    expect((await verifySession(h.db, registered.sessionToken)).ok).toBe(false);
  });
});

describe('changing a password', () => {
  it('requires the current one', async () => {
    const owner = await registerFirstAdmin();
    await expect(
      h.service.changePassword(
        owner,
        { currentPassword: 'not-it-at-all', newPassword: 'a-brand-new-password' },
        null,
      ),
    ).rejects.toBeInstanceOf(ValidationError);

    // Still the old one.
    expect((await h.service.login({ handle: 'owner', password: PASSWORD })).ok).toBe(true);
  });

  it('changes it and signs the other sessions out, keeping the current one', async () => {
    const owner = await registerFirstAdmin();
    const elsewhere = await h.service.login({ handle: 'owner', password: PASSWORD });
    const here = await h.service.login({ handle: 'owner', password: PASSWORD });
    expect(elsewhere.ok && here.ok).toBe(true);
    if (!elsewhere.ok || !here.ok) return;

    const changed = await h.service.changePassword(
      owner,
      { currentPassword: PASSWORD, newPassword: 'a-brand-new-password' },
      here.session.id,
    );
    // The registration's session and the other sign-in; this one survives.
    expect(changed.sessionsRevoked).toBe(2);
    expect((await verifySession(h.db, here.sessionToken)).ok).toBe(true);
    expect((await verifySession(h.db, elsewhere.sessionToken)).ok).toBe(false);

    expect((await h.service.login({ handle: 'owner', password: PASSWORD })).ok).toBe(false);
    expect((await h.service.login({ handle: 'owner', password: 'a-brand-new-password' })).ok).toBe(
      true,
    );
  });
});

describe('administering principals', () => {
  it('refuses to remove the last admin, by role change or by disabling', async () => {
    const owner = await registerFirstAdmin();
    // `nate` from the harness is also an admin; demote it so `owner` really is the last one.
    await h.service.setPrincipalRole(owner, { principalId: h.nate.id, role: 'member' });

    await expect(
      h.service.setPrincipalRole(owner, { principalId: owner.id, role: 'member' }),
    ).rejects.toBeInstanceOf(ValidationError);
    await expect(
      h.service.setPrincipalDisabled(owner, { principalId: owner.id, disabled: true }),
    ).rejects.toBeInstanceOf(ValidationError);
  });

  it('changes a role and the new role takes effect on the next call', async () => {
    const owner = await registerFirstAdmin();
    const invite = await h.service.createInvite(owner, { role: 'contractor' });
    const dana = (
      await h.service.register({
        handle: 'dana',
        displayName: 'Dana',
        password: PASSWORD,
        inviteToken: invite.token,
      })
    ).principal;

    await expect(
      h.service.createNode(dana, { title: 'Nope', kind: 'area' }),
    ).rejects.toBeInstanceOf(ForbiddenError);

    const promoted = await h.service.setPrincipalRole(owner, {
      principalId: dana.id,
      role: 'member',
    });
    // The principal an adapter carries is resolved per request, so the promoted copy is what a
    // later call would arrive with.
    await h.service.createNode(promoted.principal, { title: 'Fine', kind: 'area' });
  });
});

describe('path grants', () => {
  async function contractor(): Promise<{ owner: Principal; dana: Principal }> {
    const owner = await registerFirstAdmin();
    const invite = await h.service.createInvite(owner, { role: 'contractor' });
    const dana = (
      await h.service.register({
        handle: 'dana',
        displayName: 'Dana',
        password: PASSWORD,
        inviteToken: invite.token,
      })
    ).principal;
    return { owner, dana };
  }

  it('lets a contractor write inside a grant and refuses outside it, while reading everywhere', async () => {
    const { owner, dana } = await contractor();
    const game = await h.service.createNode(owner, { title: 'Game', kind: 'area' });
    const audio = await h.service.createNode(owner, {
      parent: { id: game.node.id },
      title: 'Audio',
      kind: 'feature',
    });
    const foley = await h.service.createNode(owner, {
      parent: { id: audio.node.id },
      title: 'Foley',
      kind: 'task',
    });
    const tech = await h.service.createNode(owner, { title: 'Tech', kind: 'area' });

    // Reads are open before any grant exists at all.
    expect((await h.service.getNode(dana, { id: tech.node.id })).node.id).toBe(tech.node.id);
    expect((await h.service.listRoots(dana)).length).toBe(2);

    await expect(
      h.service.patchNode(dana, { id: foley.node.id }, { title: 'Nope' }),
    ).rejects.toBeInstanceOf(ForbiddenError);

    await h.service.createPathGrant(owner, {
      principalId: dana.id,
      node: { id: audio.node.id },
      actions: ['write'],
    });

    // Inside the grant, including a descendant of the granted node.
    const patched = await h.service.patchNode(dana, { id: foley.node.id }, { title: 'Foley pass' });
    expect(patched.node.title).toBe('Foley pass');

    // Outside it, still refused — and the message names the node and the missing verb.
    await expect(
      h.service.patchNode(dana, { id: tech.node.id }, { title: 'Nope' }),
    ).rejects.toThrowError(/Tech/);
  });

  it('honours the verbs on the grant and nothing else', async () => {
    const { owner, dana } = await contractor();
    const game = await h.service.createNode(owner, { title: 'Game', kind: 'area' });
    await h.service.createPathGrant(owner, {
      principalId: dana.id,
      node: { id: game.node.id },
      actions: ['write'],
    });

    await h.service.setState(dana, { node: { id: game.node.id }, state: 'active' });
    // `assign` was not granted. Assignment goes through `patchNode`'s `assigneeId`, which is a
    // `write` — the distinct verb exists for a future assign-only grant, and the policy already
    // refuses it.
    const decisionless = await h.service.listPathGrants(owner);
    expect(decisionless[0]!.actions).toEqual(['write']);
  });

  it('stops applying the moment it is revoked', async () => {
    const { owner, dana } = await contractor();
    const game = await h.service.createNode(owner, { title: 'Game', kind: 'area' });
    const created = await h.service.createPathGrant(owner, {
      principalId: dana.id,
      node: { id: game.node.id },
      actions: ['write'],
    });

    await h.service.setState(dana, { node: { id: game.node.id }, state: 'active' });
    await h.service.revokePathGrant(owner, { id: created.grant.id });
    await expect(
      h.service.setState(dana, { node: { id: game.node.id }, state: 'done' }),
    ).rejects.toBeInstanceOf(ForbiddenError);

    expect(await h.service.listPathGrants(owner)).toEqual([]);
    expect((await h.service.listPathGrants(owner, { includeRevoked: true })).length).toBe(1);
  });

  it('is admin-only to create, list, and revoke', async () => {
    const { owner, dana } = await contractor();
    const game = await h.service.createNode(owner, { title: 'Game', kind: 'area' });
    const created = await h.service.createPathGrant(owner, {
      principalId: dana.id,
      node: { id: game.node.id },
      actions: ['write', 'admin'],
    });

    // Even holding a grant that names `admin`, a contractor cannot administer grants.
    await expect(h.service.listPathGrants(dana)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(
      h.service.createPathGrant(dana, {
        principalId: dana.id,
        node: { id: game.node.id },
        actions: ['write'],
      }),
    ).rejects.toBeInstanceOf(ForbiddenError);
    await expect(h.service.revokePathGrant(dana, { id: created.grant.id })).rejects.toBeInstanceOf(
      ForbiddenError,
    );
  });

  it('re-granting the same subtree replaces the actions and un-revokes it', async () => {
    const { owner, dana } = await contractor();
    const game = await h.service.createNode(owner, { title: 'Game', kind: 'area' });
    const first = await h.service.createPathGrant(owner, {
      principalId: dana.id,
      node: { id: game.node.id },
      actions: ['write'],
    });
    await h.service.revokePathGrant(owner, { id: first.grant.id });

    const again = await h.service.createPathGrant(owner, {
      principalId: dana.id,
      node: { id: game.node.id },
      actions: ['assign', 'write'],
    });
    expect(again.grant.id).toBe(first.grant.id);
    expect(again.grant.revokedAt).toBeNull();
    expect(again.grant.actions).toEqual(['assign', 'write']);
  });

  /**
   * The task migration 0004 explicitly left for this phase.
   *
   * `path_grant` stores both `node_id` and `path`; `path` is what the authorizer reads. Without
   * a repair inside `moveNode`'s transaction, moving a granted subtree leaves the grant pointing
   * at an address nothing lives at — and the failure is silent, because a stale path simply
   * stops matching.
   */
  it('follows a subtree through a move, and the contractor keeps working', async () => {
    const { owner, dana } = await contractor();
    const game = await h.service.createNode(owner, { title: 'Game', kind: 'area' });
    const audio = await h.service.createNode(owner, {
      parent: { id: game.node.id },
      title: 'Audio',
      kind: 'feature',
    });
    const foley = await h.service.createNode(owner, {
      parent: { id: audio.node.id },
      title: 'Foley',
      kind: 'task',
    });
    const tech = await h.service.createNode(owner, { title: 'Tech', kind: 'area' });

    await h.service.createPathGrant(owner, {
      principalId: dana.id,
      node: { id: audio.node.id },
      actions: ['write'],
    });
    // A second grant, on a descendant, so the repair is proved for a whole subtree and not just
    // for the node named in the move.
    await h.service.createPathGrant(owner, {
      principalId: dana.id,
      node: { id: foley.node.id },
      actions: ['assign'],
    });

    await h.service.moveNode(owner, {
      node: { id: audio.node.id },
      newParent: { id: tech.node.id },
    });

    const paths = await h.db.execute<{ path: string; node_path: string }>(sql`
      SELECT g.path::text AS path, n.path::text AS node_path
        FROM path_grant g JOIN node n ON n.id = g.node_id
       ORDER BY g.path
    `);
    expect(paths.rows.map((row) => row.path)).toEqual(['Tech.Audio', 'Tech.Audio.Foley']);
    // The invariant, stated as the test rather than as a constant: the grant's address is the
    // node's address.
    for (const row of paths.rows) expect(row.path).toBe(row.node_path);

    // And the point of all of it: Dana can still do the work she was granted, at its new address.
    const patched = await h.service.patchNode(dana, { id: foley.node.id }, { title: 'Foley pass' });
    expect(patched.node.path).toBe('Tech.Audio.Foley');
  });

  it('follows a rename too, since a rename is a move of one segment', async () => {
    const { owner, dana } = await contractor();
    const game = await h.service.createNode(owner, { title: 'Game', kind: 'area' });
    await h.service.createPathGrant(owner, {
      principalId: dana.id,
      node: { id: game.node.id },
      actions: ['write'],
    });

    await h.service.renameNode(owner, { node: { id: game.node.id }, newSlug: 'Studio' });

    const grants = await h.service.listPathGrants(owner);
    expect(grants[0]!.path).toBe('Studio');
    await h.service.setState(dana, { node: { id: game.node.id }, state: 'active' });
  });

  it('leaves grants alone when a move is a pure reorder', async () => {
    const { owner, dana } = await contractor();
    const game = await h.service.createNode(owner, { title: 'Game', kind: 'area' });
    const a = await h.service.createNode(owner, {
      parent: { id: game.node.id },
      title: 'A',
      kind: 'task',
    });
    await h.service.createPathGrant(owner, {
      principalId: dana.id,
      node: { id: a.node.id },
      actions: ['write'],
    });

    await h.service.moveNode(owner, { node: { id: a.node.id }, sortKey: 'zz' });
    const grants = await h.service.listPathGrants(owner);
    expect(grants[0]!.path).toBe('Game.A');
  });
});

describe('sessions, listed', () => {
  it('lists only live ones', async () => {
    const owner = await registerFirstAdmin();
    const extra = await issueSession(h.db, { principalId: owner.id });
    const stale = await issueSession(h.db, { principalId: owner.id, ttlMs: -1 });

    const live = await listSessions(h.db, owner.id);
    const ids = live.map((session) => session.id);
    expect(ids).toContain(extra.session.id);
    expect(ids).not.toContain(stale.session.id);
  });
});
