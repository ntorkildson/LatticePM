import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ensurePrincipal, issueToken } from '@lattice/core';
import { createApiHarness, raw, type ApiHarness } from './helpers/harness.js';

/**
 * A token's path scope, ENFORCED THROUGH THE HTTP LAYER.
 *
 * `packages/core/test/token-scope.test.ts` already proves that `scopedAuthorizer` subtracts and
 * never adds. None of that is what this file is for. The thing that can go wrong here is one
 * line long and invisible: the HTTP authenticator resolves a bearer token to a `Principal` and
 * a `Caller`, every `LatticeService` method accepts BOTH (a bare `Principal` is a legal `Actor`
 * meaning "no attenuation"), and a handler that keeps passing the principal therefore drops the
 * scope with no type error, no exception, and no log line. Every assertion below would pass
 * against a perfectly correct core and a transport with that bug — except that it would not,
 * which is the point.
 *
 * So: the scoped credential is presented over the wire, as a real `Authorization: Bearer`
 * header, and what is asserted is the status code that comes back.
 */

let h: ApiHarness;

interface Tree {
  audio: string;
  audioPath: string;
  art: string;
  artPath: string;
}

/** Two sibling subtrees under one root, so "inside the scope" and "outside it" both exist. */
async function buildTree(): Promise<Tree> {
  const root = await raw(h, 'POST', '/nodes', { body: { title: 'Game', kind: 'area' } });
  expect(root.status).toBe(201);
  const rootId = (root.body as { node: { id: string } }).node.id;

  const audio = await raw(h, 'POST', '/nodes', {
    body: { parent: { id: rootId }, title: 'Audio', kind: 'feature' },
  });
  const art = await raw(h, 'POST', '/nodes', {
    body: { parent: { id: rootId }, title: 'Art', kind: 'feature' },
  });
  expect(audio.status).toBe(201);
  expect(art.status).toBe(201);

  const audioNode = (audio.body as { node: { id: string; path: string } }).node;
  const artNode = (art.body as { node: { id: string; path: string } }).node;
  return {
    audio: audioNode.id,
    audioPath: audioNode.path,
    art: artNode.id,
    artPath: artNode.path,
  };
}

beforeAll(async () => {
  h = await createApiHarness({ realtime: false });
});
afterAll(async () => {
  await h.close();
});
beforeEach(async () => {
  await h.reset();
});

describe('a path-scoped token over HTTP', () => {
  it('permits a write inside its subtree and refuses one outside it', async () => {
    const tree = await buildTree();

    // nate is an ADMIN. The scope is the only thing that can stop him, which is exactly the
    // property being checked: attenuation, not a grant.
    const scoped = await issueToken(h.db, {
      principalId: h.nate.id,
      name: 'audio-only',
      scope: { paths: [{ path: tree.audioPath }] },
    });

    const inside = await raw(h, 'PATCH', `/nodes/${tree.audio}`, {
      token: scoped.token,
      body: { title: 'Audio, renamed by a scoped token' },
    });
    expect(inside.status).toBe(200);

    const outside = await raw(h, 'PATCH', `/nodes/${tree.art}`, {
      token: scoped.token,
      body: { title: 'Art, which this token may not touch' },
    });
    expect(outside.status).toBe(403);
    expect(outside.body).toMatchObject({ error: { code: 'forbidden' } });
    expect(JSON.stringify(outside.body)).toContain(tree.audioPath);

    // And the same principal on an UNSCOPED token can do what the scoped one could not, so the
    // 403 above is the credential's doing and not the policy's.
    const unscoped = await raw(h, 'PATCH', `/nodes/${tree.art}`, {
      body: { title: 'Art, renamed by the same person' },
    });
    expect(unscoped.status).toBe(200);
  });

  it('refuses a whole-tree operation, because `node === null` is the whole tree', async () => {
    const tree = await buildTree();
    const scoped = await issueToken(h.db, {
      principalId: h.nate.id,
      name: 'audio-only',
      scope: { paths: [{ path: tree.audioPath }] },
    });

    // Creating a ROOT authorizes over `null`. This is the most load-bearing subtlety in
    // `scopedAuthorizer`: read `null` as "unscoped" instead of "the whole tree" and the widest
    // operations in the system become the ones a scoped token reaches freely.
    const root = await raw(h, 'POST', '/nodes', {
      token: scoped.token,
      body: { title: 'A second root', kind: 'area' },
    });
    expect(root.status).toBe(403);

    // The registry is instance-wide too, and an `admin` verb over `null` at that.
    const kind = await raw(h, 'POST', '/node-kinds', {
      token: scoped.token,
      body: { key: 'spike', label: 'Spike' },
    });
    expect(kind.status).toBe(403);

    // A child of the scoped subtree is NOT whole-tree, and still works.
    const child = await raw(h, 'POST', '/nodes', {
      token: scoped.token,
      body: { parent: { id: tree.audio }, title: 'Mixer', kind: 'task' },
    });
    expect(child.status).toBe(201);
  });

  it('does not attenuate reads: the scoped token still sees the whole tree', async () => {
    const tree = await buildTree();
    const scoped = await issueToken(h.db, {
      principalId: h.nate.id,
      name: 'audio-only',
      scope: { paths: [{ path: tree.audioPath }] },
    });

    // Read is open to every authenticated principal in this system, by design, and a scope that
    // could make one credential read-blind would be the first place that stopped being true.
    const outside = await raw(h, 'GET', `/nodes/${tree.art}`, { token: scoped.token });
    expect(outside.status).toBe(200);

    const feed = await raw(h, 'GET', '/events?limit=5', { token: scoped.token });
    expect(feed.status).toBe(200);
  });

  it('narrows by verb as well as by subtree', async () => {
    const tree = await buildTree();
    const postOnly = await issueToken(h.db, {
      principalId: h.nate.id,
      name: 'audio-post-only',
      scope: { paths: [{ path: tree.audioPath }], actions: ['post'] },
    });

    const write = await raw(h, 'PATCH', `/nodes/${tree.audio}`, {
      token: postOnly.token,
      body: { title: 'nope' },
    });
    expect(write.status).toBe(403);
    expect(JSON.stringify(write.body)).toContain('post');

    const post = await raw(h, 'POST', '/messages', {
      token: postOnly.token,
      body: { channel: { id: tree.audio }, body: [{ type: 'text', text: 'inside the scope' }] },
    });
    expect(post.status).toBe(201);
  });

  it('restricts an ADMIN — a scope attenuates, it never grants', async () => {
    const tree = await buildTree();
    expect(h.nate.role).toBe('admin');

    const scoped = await issueToken(h.db, {
      principalId: h.nate.id,
      name: 'admin-but-scoped',
      scope: { paths: [{ path: tree.audioPath }] },
    });

    // Every one of these is something this principal may do and this CREDENTIAL may not. If the
    // transport dropped the scope, all four would be 2xx.
    const invite = await raw(h, 'POST', '/invites', {
      token: scoped.token,
      body: { role: 'member' },
    });
    expect(invite.status).toBe(403);

    const grant = await raw(h, 'POST', '/grants', {
      token: scoped.token,
      body: { principalId: h.agent.id, node: { id: tree.art }, actions: ['write'] },
    });
    expect(grant.status).toBe(403);

    const role = await raw(h, 'POST', '/principals/role', {
      token: scoped.token,
      body: { principalId: h.agent.id, role: 'member' },
    });
    expect(role.status).toBe(403);

    const archive = await raw(h, 'POST', `/nodes/${tree.art}/archive`, {
      token: scoped.token,
      body: {},
    });
    expect(archive.status).toBe(403);
  });

  it('scopes a token given to a contractor by the intersection, not the union', async () => {
    const tree = await buildTree();

    // Dana may write under Art and nowhere else, by grant. Her token is scoped to Audio.
    const dana = await ensurePrincipal(h.db, {
      kind: 'human',
      handle: 'dana',
      displayName: 'Dana',
      role: 'contractor',
    });

    const grant = await raw(h, 'POST', '/grants', {
      body: { principalId: dana.id, node: { id: tree.art }, actions: ['write'] },
    });
    expect(grant.status).toBe(201);

    const scoped = await issueToken(h.db, {
      principalId: dana.id,
      name: 'dana-audio',
      scope: { paths: [{ path: tree.audioPath }] },
    });

    // Art: her grant allows it, her token's scope does not.
    const art = await raw(h, 'PATCH', `/nodes/${tree.art}`, {
      token: scoped.token,
      body: { title: 'blocked by the scope' },
    });
    expect(art.status).toBe(403);

    // Audio: her token's scope allows it, her grant does not. Still refused — the scope
    // subtracts from her authority, it does not stand in for it.
    const audio = await raw(h, 'PATCH', `/nodes/${tree.audio}`, {
      token: scoped.token,
      body: { title: 'blocked by the grant' },
    });
    expect(audio.status).toBe(403);
  });

  it('carries the scope onto the WebSocket, which authenticates with the same token', async () => {
    const tree = await buildTree();
    const scoped = await issueToken(h.db, {
      principalId: h.nate.id,
      name: 'audio-only',
      scope: { paths: [{ path: tree.audioPath }] },
    });

    // `?token=` is the one place a credential arrives in a query string, and the socket holds
    // the `Caller` for the whole connection. Replay is a read, so what is checked here is that
    // the connection is established and identifies the right principal — i.e. that passing a
    // `Caller` where the hub used to take a `Principal` did not break the handshake.
    const { WebSocket } = await import('ws');
    const url = `${h.baseUrl.replace('http', 'ws')}/ws?token=${encodeURIComponent(scoped.token)}`;
    const socket = new WebSocket(url);

    const ready = await new Promise<Record<string, unknown>>((resolve, reject) => {
      socket.on('message', (raw_: Buffer) => resolve(JSON.parse(raw_.toString())));
      socket.on('error', reject);
      setTimeout(() => reject(new Error('no ready frame')), 5000);
    });
    socket.close();

    expect(ready).toMatchObject({ type: 'ready', principalId: h.nate.id });
  });
});
