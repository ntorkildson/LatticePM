import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ensurePrincipal, issueToken } from '@lattice/core';
import type { Principal } from '@lattice/schema';
import { createApiHarness, raw, type ApiHarness } from './helpers/harness.js';

/**
 * `POST /tokens`, `GET /tokens`, `DELETE /tokens/:id`.
 *
 * Until M3 the only way to get a row in `api_token` was a shell script on the box, which was
 * defensible while a token was just "a principal in a header" and stopped being defensible the
 * moment it could carry a scope. Three things are worth a test here and one of them is a bug
 * this repository has already shipped once:
 *
 *   * the scope round-trips — asked for by path, stored and returned as `(nodeId, path)`, and
 *     actually enforced by the credential that comes back;
 *   * the plaintext NEVER reaches the idempotency store, which is asserted against the
 *     `idempotency_key` table directly rather than by trusting the route's `idempotent: false`;
 *   * minting is authorized: somebody else's is `admin`, your own is not, and a path-scoped
 *     credential may not mint at all, because the token it minted would not inherit the scope.
 */

let h: ApiHarness;
let member: Principal;
let memberToken: string;

async function nodeAt(title: string, parentId?: string): Promise<{ id: string; path: string }> {
  const response = await raw(h, 'POST', '/nodes', {
    body: {
      ...(parentId === undefined ? {} : { parent: { id: parentId } }),
      title,
      kind: 'area',
    },
  });
  expect(response.status).toBe(201);
  return (response.body as { node: { id: string; path: string } }).node;
}

beforeAll(async () => {
  h = await createApiHarness({ realtime: false });
});
afterAll(async () => {
  await h.close();
});
beforeEach(async () => {
  await h.reset();
  member = await ensurePrincipal(h.db, {
    kind: 'human',
    handle: 'mel',
    displayName: 'Mel',
    role: 'member',
  });
  memberToken = (await issueToken(h.db, { principalId: member.id, name: 'mel' })).token;
});

describe('minting a token', () => {
  it('round-trips a scope, and the minted credential is actually narrowed by it', async () => {
    const game = await nodeAt('Game');
    const audio = await nodeAt('Audio', game.id);
    const art = await nodeAt('Art', game.id);

    const minted = await raw(h, 'POST', '/tokens', {
      body: {
        name: 'audio agent',
        principalId: h.agent.id,
        scope: { paths: [audio.path], actions: ['write', 'post'] },
      },
    });

    expect(minted.status).toBe(201);
    const issued = minted.body as {
      token: string;
      apiToken: {
        id: string;
        principalId: string;
        prefix: string;
        scope: { paths: { nodeId: string; path: string }[]; actions: string[] };
        revokedAt: string | null;
      };
    };

    // Asked for by path; stored and returned as the `(nodeId, path)` pair the scope means.
    expect(issued.apiToken.scope).toEqual({
      paths: [{ nodeId: audio.id, path: audio.path }],
      actions: ['write', 'post'],
    });
    expect(issued.apiToken.principalId).toBe(h.agent.id);
    expect(issued.token.startsWith('lat_')).toBe(true);
    expect(issued.apiToken.prefix).toBe(issued.token.slice(0, 12));

    // The listing shows it, without the secret. `apiTokenSchema` has no plaintext field, so
    // there is no read path that could grow one — this asserts that stayed true.
    const listed = await raw(h, 'GET', `/tokens?principalId=${h.agent.id}`);
    expect(listed.status).toBe(200);
    expect(JSON.stringify(listed.body)).not.toContain(issued.token);
    const listedTokens = (listed.body as { tokens: { id: string; scope: unknown }[] }).tokens;
    expect(listedTokens.find((t) => t.id === issued.apiToken.id)?.scope).toEqual({
      paths: [{ nodeId: audio.id, path: audio.path }],
      actions: ['write', 'post'],
    });

    // And it is a real, narrowed credential: the agent may post inside the scope and not write
    // outside it. (The write inside is a proposal, because the holder is an agent — see
    // `proposals.test.ts`; `post` is not gated.)
    const inside = await raw(h, 'POST', '/messages', {
      token: issued.token,
      body: { channel: { id: audio.id }, body: [{ type: 'text', text: 'hello' }] },
    });
    expect(inside.status).toBe(201);

    const outside = await raw(h, 'PATCH', `/nodes/${art.id}`, {
      token: issued.token,
      body: { title: 'not mine' },
    });
    expect(outside.status).toBe(403);
  });

  it('records the issue in the event log, with the scope and without the secret', async () => {
    const game = await nodeAt('Game');
    const minted = await raw(h, 'POST', '/tokens', {
      body: { name: 'auditable', principalId: h.agent.id, scope: { paths: [game.path] } },
    });
    expect(minted.status).toBe(201);
    const secret = (minted.body as { token: string }).token;

    const events = await raw(h, 'GET', '/events?limit=200');
    const log = (events.body as { events: { kind: string; payload: Record<string, unknown> }[] })
      .events;
    const issued = log.find((event) => event.kind === 'token.issued');

    expect(issued).toBeDefined();
    expect(issued!.payload).toMatchObject({
      principal_id: h.agent.id,
      name: 'auditable',
      scope_paths: [game.path],
    });
    expect(JSON.stringify(issued!.payload)).not.toContain(secret);
  });

  it('rejects an expiry in the past rather than minting a dead credential', async () => {
    const response = await raw(h, 'POST', '/tokens', {
      body: { name: 'stillborn', expiresAt: new Date(Date.now() - 60_000).toISOString() },
    });
    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({ error: { code: 'validation' } });
  });

  it('rejects a scope naming a node that does not exist', async () => {
    const response = await raw(h, 'POST', '/tokens', {
      body: { name: 'nowhere', scope: { paths: ['Game.Nothing.Here'] } },
    });
    // A scope pointing at nothing is a token that can do nothing, which is a revoked token
    // spelled as a live one. `resolveTokenScope` refuses it at mint time.
    expect(response.status).toBe(404);
  });
});

/**
 * THE M2 BUG CLASS, ASSERTED AGAINST THE TABLE.
 *
 * `Idempotency-Key` works by storing the serialised response so a retry can replay it. `POST
 * /invites` was marked idempotent in M2, which put the plaintext invite token — a value the
 * table deliberately stores only as a sha256 — into `idempotency_key.response_body` in the clear
 * for that table's 24-hour retention. The route comment on `POST /tokens` says why the flag
 * stays off; this says it in SQL, because a comment cannot fail a build.
 */
describe('the secret never reaches the idempotency store', () => {
  it('mints twice for a repeated Idempotency-Key and stores neither plaintext', async () => {
    const first = await raw(h, 'POST', '/tokens', {
      body: { name: 'retried' },
      headers: { 'idempotency-key': 'the-same-key' },
    });
    const second = await raw(h, 'POST', '/tokens', {
      body: { name: 'retried' },
      headers: { 'idempotency-key': 'the-same-key' },
    });

    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect(second.headers.get('idempotency-replay')).toBeNull();

    const a = (first.body as { token: string }).token;
    const b = (second.body as { token: string }).token;
    // Two mints, two distinct credentials: not idempotent, on purpose. The cost is an unused
    // token the owner can see and revoke, which is far smaller than a secret at rest.
    expect(a).not.toBe(b);

    const stored = await h.db.execute<{ count: string }>(sql`
      SELECT count(*) AS count FROM idempotency_key
    `);
    expect(Number(stored.rows[0]!.count)).toBe(0);

    // Belt and braces: no row anywhere in that table carries anything that looks like a token,
    // whatever the key was or which route wrote it.
    const leaked = await h.db.execute<{ count: string }>(sql`
      SELECT count(*) AS count FROM idempotency_key WHERE response_body::text LIKE '%lat\\_%'
    `);
    expect(Number(leaked.rows[0]!.count)).toBe(0);
  });
});

describe('who may mint, list, and revoke', () => {
  it('lets a member mint for themselves and refuses minting for somebody else', async () => {
    const own = await raw(h, 'POST', '/tokens', {
      token: memberToken,
      body: { name: 'my own' },
    });
    expect(own.status).toBe(201);
    expect((own.body as { apiToken: { principalId: string } }).apiToken.principalId).toBe(
      member.id,
    );

    const somebodyElses = await raw(h, 'POST', '/tokens', {
      token: memberToken,
      body: { name: 'for the agent', principalId: h.agent.id },
    });
    expect(somebodyElses.status).toBe(403);

    // The same call from an admin is fine: handing out a credential is an `admin` act.
    const asAdmin = await raw(h, 'POST', '/tokens', {
      body: { name: 'for the agent', principalId: h.agent.id },
    });
    expect(asAdmin.status).toBe(201);
  });

  it('refuses to mint from a path-scoped credential, which would shed the scope', async () => {
    const game = await nodeAt('Game');
    const scoped = await issueToken(h.db, {
      principalId: h.nate.id,
      name: 'scoped admin',
      scope: { paths: [{ path: game.path }] },
    });

    // The escalation this closes: nate is an admin, so `authorize` would allow the mint, and the
    // minted token would carry no scope at all. Every call is individually permitted and the
    // outcome is a credential reaching further than the one presented.
    const response = await raw(h, 'POST', '/tokens', {
      token: scoped.token,
      body: { name: 'unscoped, please' },
    });
    expect(response.status).toBe(403);
    expect(JSON.stringify(response.body)).toContain('scope');

    const minted = await h.db.execute<{ count: string }>(sql`
      SELECT count(*) AS count FROM api_token WHERE name = 'unscoped, please'
    `);
    expect(Number(minted.rows[0]!.count)).toBe(0);
  });

  it('shows a member their own tokens and refuses them somebody else’s', async () => {
    const mine = await raw(h, 'GET', '/tokens', { token: memberToken });
    expect(mine.status).toBe(200);
    expect((mine.body as { tokens: { principalId: string }[] }).tokens).toHaveLength(1);
    expect((mine.body as { tokens: { principalId: string }[] }).tokens[0]!.principalId).toBe(
      member.id,
    );

    const theirs = await raw(h, 'GET', `/tokens?principalId=${h.nate.id}`, { token: memberToken });
    expect(theirs.status).toBe(403);
  });

  it('hides revoked tokens unless asked, and `includeRevoked=false` means false', async () => {
    const doomed = await raw(h, 'POST', '/tokens', {
      token: memberToken,
      body: { name: 'doomed' },
    });
    const id = (doomed.body as { apiToken: { id: string } }).apiToken.id;

    const revoked = await raw(h, 'DELETE', `/tokens/${id}`, { token: memberToken });
    expect(revoked.status).toBe(200);
    expect(revoked.body).toEqual({ revoked: true });

    const live = await raw(h, 'GET', '/tokens', { token: memberToken });
    expect(
      (live.body as { tokens: unknown[] }).tokens.map((t) => (t as { id: string }).id),
    ).not.toContain(id);

    // `Boolean('false') === true`, which is how `includeRevoked=false` once returned revoked
    // rows. `queryFlagSchema`, never `z.coerce.boolean()`.
    const explicitlyFalse = await raw(h, 'GET', '/tokens?includeRevoked=false', {
      token: memberToken,
    });
    expect(
      (explicitlyFalse.body as { tokens: unknown[] }).tokens.map((t) => (t as { id: string }).id),
    ).not.toContain(id);

    const all = await raw(h, 'GET', '/tokens?includeRevoked=true', { token: memberToken });
    expect(
      (all.body as { tokens: unknown[] }).tokens.map((t) => (t as { id: string }).id),
    ).toContain(id);
  });

  it('kills the credential at the door, and is idempotent about saying so', async () => {
    const minted = await raw(h, 'POST', '/tokens', {
      body: { name: 'short-lived', principalId: h.agent.id },
    });
    const { token, apiToken } = minted.body as { token: string; apiToken: { id: string } };

    expect((await raw(h, 'GET', '/principals/me', { token })).status).toBe(200);

    expect((await raw(h, 'DELETE', `/tokens/${apiToken.id}`)).body).toEqual({ revoked: true });
    // `verifyToken` filters on `revoked_at` at the door, so the next request is a 401 and not a
    // 403: the credential is not weaker, it is gone.
    expect((await raw(h, 'GET', '/principals/me', { token })).status).toBe(401);

    // Revoking a dead token is not an error. A 404 here would tell a caller which ids existed.
    expect((await raw(h, 'DELETE', `/tokens/${apiToken.id}`)).body).toEqual({ revoked: false });
  });

  it('refuses a member revoking somebody else’s token', async () => {
    const minted = await raw(h, 'POST', '/tokens', {
      body: { name: 'the agent’s', principalId: h.agent.id },
    });
    const id = (minted.body as { apiToken: { id: string } }).apiToken.id;

    const response = await raw(h, 'DELETE', `/tokens/${id}`, { token: memberToken });
    expect(response.status).toBe(403);
  });
});
