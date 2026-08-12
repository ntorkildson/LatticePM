import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { LatticeClient } from '@lattice/sdk';
import { createApiHarness, raw, type ApiHarness } from './helpers/harness.js';

/**
 * The auth surface over HTTP.
 *
 * Two things are being proved that no core test can prove, because they are properties of the
 * transport: that the session travels in an httpOnly cookie with the attributes it is supposed
 * to have, and that a bearer `api_token` is still a first-class credential at every route. The
 * policy itself is tested in `packages/core/test/authorize.test.ts`; what is checked here is
 * that a `ForbiddenError` from it comes out as a 403 and not as something else.
 */

let h: ApiHarness;

const PASSWORD = 'correct-horse-battery';

/** The `lattice_session=` value from a `Set-Cookie`, or null. */
function sessionCookie(headers: Headers): string | null {
  const raws =
    typeof (headers as Headers & { getSetCookie?: () => string[] }).getSetCookie === 'function'
      ? (headers as Headers & { getSetCookie: () => string[] }).getSetCookie()
      : [headers.get('set-cookie') ?? ''];
  for (const entry of raws) {
    const match = /(?:^|,\s*)lattice_session=([^;]*)/.exec(entry);
    if (match) return match[1] ?? '';
  }
  return null;
}

function setCookieHeaderFor(headers: Headers): string {
  const raws =
    typeof (headers as Headers & { getSetCookie?: () => string[] }).getSetCookie === 'function'
      ? (headers as Headers & { getSetCookie: () => string[] }).getSetCookie()
      : [headers.get('set-cookie') ?? ''];
  return raws.find((entry) => entry.includes('lattice_session=')) ?? '';
}

beforeAll(async () => {
  h = await createApiHarness({ realtime: false });
});
afterAll(async () => {
  await h.close();
});
beforeEach(async () => {
  await h.reset();
  await h.db.execute(sql`DELETE FROM instance_claim`);
});

async function registerOwner(): Promise<{ cookie: string; body: unknown }> {
  const response = await raw(h, 'POST', '/auth/register', {
    token: null,
    body: { handle: 'owner', displayName: 'The Owner', password: PASSWORD },
  });
  expect(response.status).toBe(201);
  const value = sessionCookie(response.headers);
  expect(value).not.toBeNull();
  return { cookie: `lattice_session=${value!}`, body: response.body };
}

describe('the public three', () => {
  it('answers /auth/status without a credential', async () => {
    const before = await raw(h, 'GET', '/auth/status', { token: null });
    expect(before.status).toBe(200);
    expect(before.body).toEqual({ instanceClaimed: false, devMode: false });

    await registerOwner();

    const after = await raw(h, 'GET', '/auth/status', { token: null });
    expect(after.body).toMatchObject({ instanceClaimed: true });
  });

  it('rejects every other auth route without a credential', async () => {
    // The list `PUBLIC_OPERATIONS` does NOT contain. Being explicit here is the point: an invite
    // or grant route that quietly became public would be the worst bug in this milestone.
    const endpoints: [string, string, unknown?][] = [
      ['GET', '/auth/session'],
      ['GET', '/auth/sessions'],
      ['POST', '/auth/logout', {}],
      ['POST', '/auth/password', { currentPassword: 'x', newPassword: 'aaaaaaaaaaaaaa' }],
      ['GET', '/invites'],
      ['POST', '/invites', { role: 'member' }],
      ['POST', '/invites/revoke', { id: '00000000-0000-0000-0000-000000000001' }],
      ['GET', '/grants'],
      ['POST', '/grants/revoke', { id: '00000000-0000-0000-0000-000000000001' }],
      ['POST', '/principals/role', { principalId: h.nate.id, role: 'member' }],
      ['POST', '/principals/disabled', { principalId: h.nate.id, disabled: true }],
    ];

    for (const [method, path, body] of endpoints) {
      const response = await raw(h, method, path, { token: null, ...(body ? { body } : {}) });
      expect(response.status, `${method} ${path}`).toBe(401);
      expect(response.body).toMatchObject({ error: { code: 'unauthenticated' } });
    }
  });
});

describe('registration and sign-in over HTTP', () => {
  it('makes the first account an admin and hands back an httpOnly session cookie', async () => {
    const response = await raw(h, 'POST', '/auth/register', {
      token: null,
      body: { handle: 'owner', displayName: 'The Owner', password: PASSWORD },
    });

    expect(response.status).toBe(201);
    expect(response.body).toMatchObject({
      claimedInstance: true,
      principal: { handle: 'owner', role: 'admin' },
    });
    // The secret is in the cookie and nowhere else.
    expect(JSON.stringify(response.body)).not.toContain('lts_');

    const header = setCookieHeaderFor(response.headers);
    expect(header).toMatch(/HttpOnly/i);
    expect(header).toMatch(/SameSite=Lax/i);
    expect(header).toMatch(/Path=\//i);
    // The harness speaks plain HTTP, so `Secure` must NOT be set — a Secure cookie over http is
    // dropped by the browser without a word, and that is an afternoon nobody gets back.
    expect(header).not.toMatch(/;\s*Secure/i);
  });

  it('opens a protected route with the cookie and refuses it without', async () => {
    const { cookie } = await registerOwner();

    const withCookie = await raw(h, 'GET', '/nodes', { token: null, headers: { cookie } });
    expect(withCookie.status).toBe(200);

    const without = await raw(h, 'GET', '/nodes', { token: null });
    expect(without.status).toBe(401);
  });

  it('signs in with a password and reports the session on /auth/session', async () => {
    await registerOwner();

    const login = await raw(h, 'POST', '/auth/login', {
      token: null,
      body: { handle: 'owner', password: PASSWORD },
    });
    expect(login.status).toBe(200);
    const cookie = `lattice_session=${sessionCookie(login.headers)!}`;

    const who = await raw(h, 'GET', '/auth/session', { token: null, headers: { cookie } });
    expect(who.status).toBe(200);
    expect(who.body).toMatchObject({ principal: { handle: 'owner' } });
    expect((who.body as { session: { id: string } | null }).session).not.toBeNull();
  });

  it('answers 401 for a wrong password, and says the same thing for an unknown handle', async () => {
    await registerOwner();
    const wrong = await raw(h, 'POST', '/auth/login', {
      token: null,
      body: { handle: 'owner', password: 'not-the-password' },
    });
    const unknown = await raw(h, 'POST', '/auth/login', {
      token: null,
      body: { handle: 'nobody', password: PASSWORD },
    });
    expect(wrong.status).toBe(401);
    expect(unknown.status).toBe(401);
    expect(wrong.body).toEqual(unknown.body);
  });

  it('clears the cookie on logout, and the old one stops working', async () => {
    const { cookie } = await registerOwner();

    const out = await raw(h, 'POST', '/auth/logout', {
      token: null,
      headers: { cookie },
      body: {},
    });
    expect(out.status).toBe(200);
    expect(setCookieHeaderFor(out.headers)).toMatch(/Max-Age=0/i);

    const after = await raw(h, 'GET', '/nodes', { token: null, headers: { cookie } });
    expect(after.status).toBe(401);
  });

  it('clears a stale cookie on the 401 it causes, so a browser stops presenting it', async () => {
    const { cookie } = await registerOwner();
    await raw(h, 'POST', '/auth/logout', { token: null, headers: { cookie }, body: {} });

    const refused = await raw(h, 'GET', '/nodes', { token: null, headers: { cookie } });
    expect(refused.status).toBe(401);
    expect(setCookieHeaderFor(refused.headers)).toMatch(/Max-Age=0/i);
  });

  it('leaves bearer tokens working exactly as they did, cookie or no cookie', async () => {
    const { cookie } = await registerOwner();

    // The harness's `nate` token, untouched by any of this.
    expect((await raw(h, 'GET', '/nodes', { token: h.token })).status).toBe(200);

    // Header wins over cookie when both are present: a bearer token is attached deliberately.
    const both = await raw(h, 'GET', '/auth/session', { token: h.token, headers: { cookie } });
    expect(both.status).toBe(200);
    expect(both.body).toMatchObject({ principal: { handle: 'nate' }, session: null });
  });

  it('lists your own sessions and names the current one', async () => {
    const { cookie } = await registerOwner();
    const list = await raw(h, 'GET', '/auth/sessions', { token: null, headers: { cookie } });
    expect(list.status).toBe(200);
    const body = list.body as { sessions: { id: string }[]; currentSessionId: string | null };
    expect(body.sessions).toHaveLength(1);
    expect(body.currentSessionId).toBe(body.sessions[0]!.id);

    // A bearer caller has no session row, and says so rather than guessing.
    const viaToken = await raw(h, 'GET', '/auth/sessions', { token: h.token });
    expect((viaToken.body as { currentSessionId: string | null }).currentSessionId).toBeNull();
  });

  /**
   * `Idempotency-Key` replays a stored response, which means the response BODY is written to
   * `idempotency_key.response_body` and kept for 24 hours. `POST /invites` is the one endpoint
   * whose body carries a secret, so it must not be idempotent — otherwise a token that `invite`
   * deliberately stores only as a sha256 hash sits in the clear in the same database, and in
   * every backup of it.
   */
  it('never writes an invite secret into the idempotency store', async () => {
    const { cookie } = await registerOwner();

    const minted = await raw(h, 'POST', '/invites', {
      token: null,
      headers: { cookie, 'idempotency-key': 'mint-once' },
      body: { role: 'contractor' },
    });
    expect(minted.status).toBe(201);
    const token = (minted.body as { token: string }).token;
    expect(token).toMatch(/^lti_/);

    const stored = await h.db.execute<{ body: unknown }>(
      sql`SELECT response_body AS body FROM idempotency_key WHERE key = 'mint-once'`,
    );
    expect(stored.rows).toHaveLength(0);
    // Belt and braces: the secret is nowhere in that table under any key.
    const anywhere = await h.db.execute<{ n: string }>(
      sql`SELECT count(*) AS n FROM idempotency_key WHERE response_body::text LIKE ${'%' + token + '%'}`,
    );
    expect(Number(anywhere.rows[0]!.n)).toBe(0);

    // And the hash is what the invite table holds, as it always was.
    const invites = await h.db.execute<{ token_hash: string }>(sql`SELECT token_hash FROM invite`);
    expect(invites.rows).toHaveLength(1);
    expect(invites.rows[0]!.token_hash).not.toContain(token);
  });
});

describe('roles over HTTP', () => {
  it('403s a forbidden action and 401s an unauthenticated one', async () => {
    const { cookie } = await registerOwner();

    const invite = await raw(h, 'POST', '/invites', {
      token: null,
      headers: { cookie },
      body: { role: 'contractor', handleHint: 'dana' },
    });
    expect(invite.status).toBe(201);
    const token = (invite.body as { token: string }).token;

    const registered = await raw(h, 'POST', '/auth/register', {
      token: null,
      body: { handle: 'dana', displayName: 'Dana', password: PASSWORD, inviteToken: token },
    });
    expect(registered.status).toBe(201);
    expect(registered.body).toMatchObject({
      claimedInstance: false,
      principal: { role: 'contractor' },
    });
    const danaCookie = `lattice_session=${sessionCookie(registered.headers)!}`;

    // Forbidden, not unauthenticated: she is signed in, and may not do this.
    const refused = await raw(h, 'POST', '/invites', {
      token: null,
      headers: { cookie: danaCookie },
      body: { role: 'admin' },
    });
    expect(refused.status).toBe(403);
    expect(refused.body).toMatchObject({ error: { code: 'forbidden' } });

    // Unauthenticated is a different answer for the same route.
    const anonymous = await raw(h, 'POST', '/invites', { token: null, body: { role: 'admin' } });
    expect(anonymous.status).toBe(401);
  });

  it('lets a contractor read anywhere, write only inside a grant', async () => {
    const { cookie } = await registerOwner();

    const invite = await raw(h, 'POST', '/invites', {
      token: null,
      headers: { cookie },
      body: { role: 'contractor' },
    });
    const registered = await raw(h, 'POST', '/auth/register', {
      token: null,
      body: {
        handle: 'dana',
        displayName: 'Dana',
        password: PASSWORD,
        inviteToken: (invite.body as { token: string }).token,
      },
    });
    const danaCookie = `lattice_session=${sessionCookie(registered.headers)!}`;
    const danaId = (registered.body as { principal: { id: string } }).principal.id;

    const owner = { token: null, headers: { cookie } } as const;
    const game = await raw(h, 'POST', '/nodes', {
      ...owner,
      body: { title: 'Game', kind: 'area' },
    });
    const audio = await raw(h, 'POST', '/nodes', {
      ...owner,
      body: { parent: { path: 'Game' }, title: 'Audio', kind: 'feature' },
    });
    await raw(h, 'POST', '/nodes', { ...owner, body: { title: 'Tech', kind: 'area' } });
    expect(game.status).toBe(201);

    const dana = { token: null, headers: { cookie: danaCookie } } as const;

    // Read is open before any grant exists.
    expect((await raw(h, 'GET', '/nodes/Tech', dana)).status).toBe(200);
    expect((await raw(h, 'GET', '/nodes/Game.Audio', dana)).status).toBe(200);

    // Write is not.
    const before = await raw(h, 'PATCH', '/nodes/Game.Audio', { ...dana, body: { title: 'Nope' } });
    expect(before.status).toBe(403);

    const audioId = (audio.body as { node: { id: string } }).node.id;
    const grant = await raw(h, 'POST', '/grants', {
      ...owner,
      body: { principalId: danaId, node: { id: audioId }, actions: ['write'] },
    });
    expect(grant.status).toBe(201);

    // Inside the grant it works.
    const inside = await raw(h, 'PATCH', '/nodes/Game.Audio', {
      ...dana,
      body: { title: 'Audio pass' },
    });
    expect(inside.status).toBe(200);

    // Outside it, still 403.
    const outside = await raw(h, 'PATCH', '/nodes/Tech', { ...dana, body: { title: 'Nope' } });
    expect(outside.status).toBe(403);

    // Revoking takes it away again.
    const grantId = (grant.body as { id: string }).id;
    expect(
      (await raw(h, 'POST', '/grants/revoke', { ...owner, body: { id: grantId } })).status,
    ).toBe(200);
    const after = await raw(h, 'PATCH', '/nodes/Game.Audio', { ...dana, body: { title: 'Nope' } });
    expect(after.status).toBe(403);
  });
});

/**
 * The `Boolean('false') === true` defect, per flag.
 *
 * `z.coerce.boolean()` is `Boolean(value)`, so every one of these turned ON when a client asked
 * for it OFF — with a 200, so nothing anywhere reported a problem. Phase 3 fixed its own six
 * flags with `queryFlagSchema` and left these three; a test per flag is what stops them coming
 * back the next time somebody reaches for the obvious spelling.
 */
describe('a query-string `false` means false', () => {
  it('GET /grants?includeRevoked=false omits revoked grants', async () => {
    const { cookie } = await registerOwner();
    const owner = { token: null, headers: { cookie } } as const;

    const invite = await raw(h, 'POST', '/invites', { ...owner, body: { role: 'contractor' } });
    const inviteToken = (invite.body as { token: string }).token;
    const dana = await raw(h, 'POST', '/auth/register', {
      token: null,
      body: {
        handle: 'dana',
        displayName: 'Dana',
        password: PASSWORD,
        inviteToken,
      },
    });
    const danaId = (dana.body as { principal: { id: string } }).principal.id;

    const game = await raw(h, 'POST', '/nodes', {
      ...owner,
      body: { title: 'Game', kind: 'area' },
    });
    const gameId = (game.body as { node: { id: string } }).node.id;
    const grant = await raw(h, 'POST', '/grants', {
      ...owner,
      body: { principalId: danaId, node: { id: gameId }, actions: ['write'] },
    });
    const grantId = (grant.body as { id: string }).id;
    await raw(h, 'POST', '/grants/revoke', { ...owner, body: { id: grantId } });

    const excluded = await raw(h, 'GET', '/grants?includeRevoked=false', owner);
    expect(excluded.status).toBe(200);
    expect((excluded.body as { grants: unknown[] }).grants).toEqual([]);

    const included = await raw(h, 'GET', '/grants?includeRevoked=true', owner);
    expect((included.body as { grants: { id: string }[] }).grants.map((g) => g.id)).toEqual([
      grantId,
    ]);

    // The default is the same as the explicit `false`, which is what makes the bug invisible
    // until somebody sends the parameter in good faith.
    const omitted = await raw(h, 'GET', '/grants', owner);
    expect((omitted.body as { grants: unknown[] }).grants).toEqual([]);
  });

  it('GET /search?includeArchived=false does not widen the search', async () => {
    const { cookie } = await registerOwner();
    const owner = { token: null, headers: { cookie } } as const;

    await raw(h, 'POST', '/nodes', { ...owner, body: { title: 'Game', kind: 'area' } });
    const shelved = await raw(h, 'POST', '/nodes', {
      ...owner,
      body: { parent: { path: 'Game' }, title: 'Shelved', kind: 'feature' },
    });
    const shelvedId = (shelved.body as { node: { id: string } }).node.id;
    await raw(h, 'POST', '/messages', {
      ...owner,
      body: {
        channel: { id: shelvedId },
        body: [{ type: 'text', spans: [{ text: 'quarterdeck manoeuvre' }] }],
      },
    });
    await raw(h, 'POST', `/nodes/${shelvedId}/archive`, { ...owner, body: {} });

    const excluded = await raw(h, 'GET', '/search?q=quarterdeck&includeArchived=false', owner);
    expect(excluded.status).toBe(200);
    expect((excluded.body as { results: unknown[] }).results).toEqual([]);

    const included = await raw(h, 'GET', '/search?q=quarterdeck&includeArchived=true', owner);
    expect((included.body as { results: unknown[] }).results).toHaveLength(1);
  });

  it('listPrincipalsQuerySchema parses `includeDisabled=false` as false', async () => {
    // No route exposes this one — `GET /principals` takes no query — so the contract is where
    // the assertion belongs. `listPrincipals` calls the same schema on whatever it is handed.
    const { listPrincipalsQuerySchema } = await import('@lattice/schema');
    expect(listPrincipalsQuerySchema.parse({ includeDisabled: 'false' })).toEqual({
      includeDisabled: false,
    });
    expect(listPrincipalsQuerySchema.parse({ includeDisabled: '0' })).toEqual({
      includeDisabled: false,
    });
    expect(listPrincipalsQuerySchema.parse({})).toEqual({ includeDisabled: true });
    expect(() => listPrincipalsQuerySchema.parse({ includeDisabled: 'nope' })).toThrow();
  });
});

describe('the SDK', () => {
  it('drives register, login, invite, grant, and logout end to end', async () => {
    // A client of its own, with its own cookie jar, so it cannot borrow the harness's token.
    const admin = new LatticeClient({ baseUrl: h.baseUrl });

    expect(await admin.auth.status()).toEqual({ instanceClaimed: false, devMode: false });

    const registered = await admin.auth.register({
      handle: 'owner',
      displayName: 'The Owner',
      password: PASSWORD,
    });
    expect(registered.claimedInstance).toBe(true);
    expect(registered.principal.role).toBe('admin');

    const session = await admin.auth.session();
    expect(session.session?.principalId).toBe(registered.principal.id);

    const invite = await admin.invites.create({ role: 'contractor' });
    expect(invite.token).toMatch(/^lti_/);
    expect((await admin.invites.list()).map((i) => i.id)).toEqual([invite.invite.id]);

    const dana = new LatticeClient({ baseUrl: h.baseUrl });
    const danaAccount = await dana.auth.register({
      handle: 'dana',
      displayName: 'Dana',
      password: PASSWORD,
      inviteToken: invite.token,
    });
    expect(danaAccount.principal.role).toBe('contractor');

    const node = await admin.nodes.create({ title: 'Game', kind: 'area' });
    await expect(dana.nodes.patch(node.node.id, { title: 'Nope' })).rejects.toMatchObject({
      status: 403,
    });

    const grant = await admin.grants.create({
      principalId: danaAccount.principal.id,
      node: { id: node.node.id },
      actions: ['write'],
    });
    expect(grant.actions).toEqual(['write']);
    expect((await dana.nodes.patch(node.node.id, { title: 'Game on' })).node.title).toBe('Game on');

    await admin.grants.revoke(grant.id);
    await expect(dana.nodes.patch(node.node.id, { title: 'Nope' })).rejects.toMatchObject({
      status: 403,
    });

    // Signing back in after a logout, on the same client, through the jar.
    await dana.auth.logout();
    await expect(dana.auth.session()).rejects.toMatchObject({ status: 401 });
    await dana.auth.login({ handle: 'dana', password: PASSWORD });
    expect((await dana.auth.session()).principal.handle).toBe('dana');

    // Roles and availability.
    const promoted = await admin.principals.setRole({
      principalId: danaAccount.principal.id,
      role: 'member',
    });
    expect(promoted.role).toBe('member');
    const disabled = await admin.principals.setDisabled({
      principalId: danaAccount.principal.id,
      disabled: true,
    });
    expect(disabled.disabledAt).not.toBeNull();
    // Disabling revoked her session; the cookie she still holds is dead.
    await expect(dana.auth.session()).rejects.toMatchObject({ status: 401 });
  });

  it('changes a password and signs the other sessions out', async () => {
    const admin = new LatticeClient({ baseUrl: h.baseUrl });
    await admin.auth.register({ handle: 'owner', displayName: 'The Owner', password: PASSWORD });

    const other = new LatticeClient({ baseUrl: h.baseUrl });
    await other.auth.login({ handle: 'owner', password: PASSWORD });

    const changed = await admin.auth.changePassword({
      currentPassword: PASSWORD,
      newPassword: 'a-brand-new-password',
    });
    expect(changed.sessionsRevoked).toBe(1);
    await expect(other.auth.session()).rejects.toMatchObject({ status: 401 });
    expect((await admin.auth.session()).principal.handle).toBe('owner');
  });
});

describe('dev mode', () => {
  it('runs unauthenticated requests as an admin dev principal, and says so on /auth/status', async () => {
    const dev = await createApiHarness({
      realtime: false,
      config: { authMode: 'dev', devPrincipal: 'dev-escape-hatch' },
    });
    try {
      await dev.reset();
      expect((await raw(dev, 'GET', '/nodes', { token: null })).status).toBe(200);
      expect((await raw(dev, 'GET', '/auth/status', { token: null })).body).toMatchObject({
        devMode: true,
      });

      const created = await raw(dev, 'POST', '/nodes', {
        token: null,
        body: { title: 'Dev node', kind: 'area' },
      });
      expect(created.status).toBe(201);

      // Attributed, not anonymous — and an admin, which is what makes the dev loop able to edit
      // the registry under the M2 role policy.
      const node = (created.body as { node: { createdBy: string } }).node;
      const principals = await dev.db.execute<{ handle: string; role: string }>(
        sql`SELECT handle, role FROM principal WHERE id = ${node.createdBy}::uuid`,
      );
      expect(principals.rows[0]).toEqual({ handle: 'dev-escape-hatch', role: 'admin' });
    } finally {
      await dev.close();
    }
  });
});
