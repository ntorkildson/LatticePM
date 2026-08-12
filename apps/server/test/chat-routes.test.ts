import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApiHarness, raw, type ApiHarness } from './helpers/harness.js';

/**
 * Chat over HTTP, and through the SDK.
 *
 * `packages/core` has the behavioural suite; what is proved here is the wiring only these two
 * halves together produce: the routes are registered and described, a `#path` reference survives
 * JSON in both directions, a keyset cursor survives a query string, an event posted by the chat
 * service shows up in `GET /events`, and — the one that has never been true before — a message
 * written by the chat service is findable through `GET /search`, which until now was tested
 * against rows inserted straight into the table.
 */

let h: ApiHarness;

function body(text: string): { type: string; spans: { text: string }[] }[] {
  return [{ type: 'text', spans: [{ text }] }];
}

async function tree(): Promise<{ game: string; combat: string; hud: string; inventory: string }> {
  const game = await h.client.nodes.create({ title: 'Game', kind: 'area' });
  const combat = await h.client.nodes.create({
    parent: { id: game.node.id },
    title: 'Combat',
    kind: 'feature',
  });
  const hud = await h.client.nodes.create({
    parent: { id: combat.node.id },
    title: 'HUD',
    kind: 'task',
  });
  const inventory = await h.client.nodes.create({
    parent: { id: game.node.id },
    title: 'Inventory',
    kind: 'feature',
  });
  return {
    game: game.node.id,
    combat: combat.node.id,
    hud: hud.node.id,
    inventory: inventory.node.id,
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

describe('the chat routes', () => {
  it('posts, reads back, and pages a channel', async () => {
    const t = await tree();
    const posted = await raw(h, 'POST', '/messages', {
      body: { channel: { id: t.hud }, body: body('the meters need a drop shadow') },
    });
    expect(posted.status).toBe(201);

    const page = await raw(h, 'GET', `/nodes/Game.Combat.HUD/messages?limit=10`);
    expect(page.status).toBe(200);
    const parsed = page.body as { messages: { id: string }[]; hasMore: boolean };
    expect(parsed.messages).toHaveLength(1);
    expect(parsed.hasMore).toBe(false);
  });

  it('carries a #path reference through JSON in both directions', async () => {
    const t = await tree();
    const posted = (
      await raw(h, 'POST', '/messages', {
        body: { channel: { id: t.hud }, body: body('blocked on #Game.Inventory and #Game.Nope') },
      })
    ).body as {
      message: { id: string };
      references: { reference: { targetNodeId: string }; target: { path: string } }[];
      unresolvedReferences: string[];
    };

    expect(posted.references.map((r) => r.target.path)).toEqual(['Game.Inventory']);
    expect(posted.unresolvedReferences).toEqual(['#Game.Nope']);

    const inbound = (await raw(h, 'GET', '/nodes/Game.Inventory/references')).body as {
      references: { message: { id: string }; source: { path: string } }[];
    };
    expect(inbound.references).toHaveLength(1);
    expect(inbound.references[0]!.message.id).toBe(posted.message.id);
    expect(inbound.references[0]!.source.path).toBe('Game.Combat.HUD');

    const outbound = (await raw(h, 'GET', `/messages/${posted.message.id}/references`)).body as {
      references: { target: { path: string } }[];
    };
    expect(outbound.references.map((r) => r.target.path)).toEqual(['Game.Inventory']);
  });

  it('emits the reference event against the TARGET node, over /events', async () => {
    const t = await tree();
    await raw(h, 'POST', '/messages', {
      body: { channel: { id: t.hud }, body: body('see #Game.Inventory') },
    });

    const events = (await raw(h, 'GET', `/events?nodeId=${t.inventory}`)).body as {
      events: { kind: string; nodeId: string }[];
    };
    const created = events.events.find((e) => e.kind === 'reference.created');
    expect(created).toBeDefined();
    expect(created!.nodeId).toBe(t.inventory);
  });

  it('promotes a Decision and shows it in the brief', async () => {
    const t = await tree();
    const posted = (
      await raw(h, 'POST', '/messages', {
        body: { channel: { id: t.hud }, body: body('we ship at 60hz') },
      })
    ).body as { message: { id: string } };

    const decided = await raw(h, 'POST', `/messages/${posted.message.id}/decide`, {
      body: { note: 'Thursday review' },
    });
    expect(decided.status).toBe(200);
    expect((decided.body as { message: { isDecision: boolean } }).message.isDecision).toBe(true);

    const brief = (await raw(h, 'GET', '/nodes/Game.Combat.HUD/brief')).body as {
      decisions: { messageId: string; decidedBy: string; note: string; excerpt: string }[];
    };
    expect(brief.decisions).toEqual([
      {
        messageId: posted.message.id,
        decidedBy: 'nate',
        decidedAt: expect.any(String),
        note: 'Thursday review',
        excerpt: 'we ship at 60hz',
      },
    ]);

    const list = (await raw(h, 'GET', '/nodes/Game.Combat.HUD/decisions')).body as {
      decisions: { id: string }[];
    };
    expect(list.decisions.map((d) => d.id)).toEqual([posted.message.id]);
  });

  it('toggles the digest and reports the opt-in with the rollup', async () => {
    const t = await tree();
    await raw(h, 'POST', '/messages', {
      body: { channel: { id: t.hud }, body: body('deep in the tree') },
    });

    const off = (await raw(h, 'GET', '/nodes/Game/digest')).body as {
      entries: { channel: { path: string } }[];
      digestDescendants: boolean;
    };
    expect(off.digestDescendants).toBe(false);
    expect(off.entries.map((e) => e.channel.path)).toEqual(['Game.Combat.HUD']);

    const changed = await raw(h, 'POST', '/channels/digest', {
      body: { node: { id: t.game }, digestDescendants: true },
    });
    expect(changed.status).toBe(200);

    const on = (await raw(h, 'GET', '/nodes/Game/digest')).body as { digestDescendants: boolean };
    expect(on.digestDescendants).toBe(true);

    const settings = (await raw(h, 'GET', '/nodes/Game/channel')).body as {
      channelId: string;
      digestDescendants: boolean;
    };
    expect(settings).toMatchObject({ channelId: t.game, digestDescendants: true });

    // The parent's own channel is still exactly its own.
    const own = (await raw(h, 'GET', '/nodes/Game/messages')).body as { messages: unknown[] };
    expect(own.messages).toHaveLength(0);
  });

  it('marks read and reports unread over HTTP', async () => {
    const t = await tree();
    await raw(h, 'POST', '/messages', {
      body: { channel: { id: t.hud }, body: body('from the agent') },
      token: h.agentToken,
    });

    const before = (await raw(h, 'GET', '/unread')).body as {
      channels: { channelId: string; unread: number }[];
    };
    expect(before.channels).toEqual([
      expect.objectContaining({ channelId: t.hud, unread: 1, path: 'Game.Combat.HUD' }),
    ]);

    const receipt = await raw(h, 'POST', '/channels/read', {
      body: { channel: { id: t.hud } },
    });
    expect(receipt.status).toBe(200);
    expect((receipt.body as { unread: number }).unread).toBe(0);

    const after = (await raw(h, 'GET', '/unread')).body as { channels: unknown[] };
    expect(after.channels).toEqual([]);
  });

  it('parses a query-string `false` as false, not as Boolean("false")', async () => {
    const t = await tree();
    const posted = (
      await raw(h, 'POST', '/messages', {
        body: { channel: { id: t.hud }, body: body('gone') },
      })
    ).body as { message: { id: string } };
    await raw(h, 'DELETE', `/messages/${posted.message.id}`);

    const excluded = (await raw(h, 'GET', '/nodes/Game.Combat.HUD/messages?includeDeleted=false'))
      .body as { messages: unknown[] };
    expect(excluded.messages).toHaveLength(0);

    const included = (await raw(h, 'GET', '/nodes/Game.Combat.HUD/messages?includeDeleted=true'))
      .body as { messages: unknown[] };
    expect(included.messages).toHaveLength(1);
  });

  it('refuses every chat route without a credential', async () => {
    const t = await tree();
    for (const [method, path] of [
      ['POST', '/messages'],
      ['GET', '/nodes/Game/messages'],
      ['GET', '/nodes/Game/decisions'],
      ['GET', '/nodes/Game/references'],
      ['GET', '/nodes/Game/digest'],
      ['GET', '/nodes/Game/channel'],
      ['POST', '/channels/digest'],
      ['POST', '/channels/read'],
      ['GET', '/unread'],
    ] as const) {
      const response = await raw(h, method, path, {
        token: null,
        ...(method === 'POST'
          ? { body: { channel: { id: t.hud }, body: body('x'), node: { id: t.hud } } }
          : {}),
      });
      expect(response.status, `${method} ${path}`).toBe(401);
    }
  });

  it('404s an unknown message and 400s a malformed cursor', async () => {
    await tree();
    expect((await raw(h, 'GET', '/messages/00000000-0000-0000-0000-0000000000ff')).status).toBe(
      404,
    );
    expect((await raw(h, 'GET', '/nodes/Game/messages?cursor=notacursor')).status).toBe(400);

    // The one that used to be a 500. This cursor is well-formed base64url and carries a real
    // timestamp, so it gets all the way past `decodePageCursor`'s earlier checks — and its
    // tiebreak is then interpolated into SQL as `::uuid`, where Postgres raises 22P02, a SQLSTATE
    // nothing maps. A tampered query string is a client mistake and owes a 400.
    const wellFormedBadTiebreak = Buffer.from('2026-01-01T00:00:00.000Z|notauuid').toString(
      'base64url',
    );
    const refused = await raw(h, 'GET', `/nodes/Game/messages?cursor=${wellFormedBadTiebreak}`);
    expect(refused.status).toBe(400);
    expect((refused.body as { error: { code: string } }).error.code).not.toBe('internal');
  });

  it('describes every chat route in the generated OpenAPI document', async () => {
    const document = h.server.openApiDocument() as {
      paths: Record<string, Record<string, { tags: string[]; operationId: string }>>;
      tags: { name: string }[];
    };
    expect(document.tags.map((t) => t.name)).toContain('chat');
    for (const [path, method] of [
      ['/messages', 'post'],
      ['/messages/{id}', 'patch'],
      ['/messages/{id}/decide', 'post'],
      ['/nodes/{ref}/messages', 'get'],
      ['/nodes/{ref}/digest', 'get'],
      ['/channels/read', 'post'],
      ['/unread', 'get'],
    ] as const) {
      expect(document.paths[path]?.[method], `${method} ${path}`).toBeDefined();
    }
  });
});

describe('search over messages the chat service wrote', () => {
  it('finds a posted message through GET /search', async () => {
    const t = await tree();
    await raw(h, 'POST', '/messages', {
      body: {
        channel: { id: t.hud },
        body: body('the combat mix needs a drop shadow on the meters'),
      },
    });

    const found = await h.client.search('drop shadow');
    expect(found.unavailable).toBe(false);
    expect(found.results.map((r) => r.kind)).toEqual(['message']);
    expect(found.results[0]!.path).toBe('Game.Combat.HUD');
    expect(found.providers).toEqual(['messages-pg']);
  });

  it('stops finding a message once it is deleted', async () => {
    const t = await tree();
    const posted = await h.client.chat.post({
      channel: { id: t.hud },
      body: body('ephemeral phrasing nobody else uses'),
    });
    expect((await h.client.search('ephemeral phrasing')).results).toHaveLength(1);

    await h.client.chat.delete(posted.message.id);
    expect((await h.client.search('ephemeral phrasing')).results).toHaveLength(0);
  });

  it('indexes an edit, because search_tsv is a generated column', async () => {
    const t = await tree();
    const posted = await h.client.chat.post({
      channel: { id: t.hud },
      body: body('sepia tint on the reticle'),
    });
    await h.client.chat.edit(posted.message.id, body('monochrome tint on the reticle'));

    expect((await h.client.search('sepia')).results).toHaveLength(0);
    expect((await h.client.search('monochrome')).results).toHaveLength(1);
  });
});

describe('the SDK', () => {
  it('drives the whole chat surface end to end', async () => {
    const t = await tree();

    const posted = await h.client.chat.post({
      channel: 'Game.Combat.HUD',
      body: body('blocked on #Game.Inventory'),
    });
    expect(posted.references.map((r) => r.target.path)).toEqual(['Game.Inventory']);
    expect(posted.eventSeq).toBeGreaterThan(0n);
    expect(posted.message.createdAt).toBeInstanceOf(Date);

    const reply = await h.client.chat.post({
      channel: { id: t.hud },
      body: body('on it'),
      threadTs: posted.message.id,
    });
    const thread = await h.client.chat.messages(t.hud, { threadTs: posted.message.id });
    expect(thread.messages.map((m) => m.id)).toEqual([reply.message.id]);

    const edited = await h.client.chat.edit(posted.message.id, body('blocked on #Game.Combat'));
    expect(edited.message.revision).toBe(1);
    expect(edited.references.map((r) => r.target.path)).toEqual(['Game.Combat']);

    const decided = await h.client.chat.decide(posted.message.id, { note: 'agreed' });
    expect(decided.message.isDecision).toBe(true);
    expect(decided.message.decidedAt).toBeInstanceOf(Date);

    const decisions = await h.client.chat.decisions(t.hud);
    expect(decisions.decisions.map((d) => d.id)).toEqual([posted.message.id]);

    const brief = await h.client.nodes.brief('Game.Combat.HUD');
    expect(brief.decisions[0]!.decidedAt).toBeInstanceOf(Date);
    expect(brief.decisions[0]!.messageId).toBe(posted.message.id);

    const demoted = await h.client.chat.undecide(posted.message.id);
    expect(demoted.message.isDecision).toBe(false);

    const inbound = await h.client.chat.inboundReferences('Game.Combat');
    expect(inbound.references[0]!.reference.createdAt).toBeInstanceOf(Date);

    const outbound = await h.client.chat.outboundReferences(posted.message.id);
    expect(outbound.map((r) => r.target.path)).toEqual(['Game.Combat']);

    await h.client.chat.setDigest({ node: { id: t.game }, digestDescendants: true });
    const settings = await h.client.chat.channelSettings(t.game);
    expect(settings.digestDescendants).toBe(true);
    expect(settings.createdAt).toBeInstanceOf(Date);

    const digest = await h.client.chat.digest(t.game, { descendantsOnly: true });
    expect(digest.digestDescendants).toBe(true);
    expect(digest.entries.map((e) => e.channel.path)).toEqual([
      'Game.Combat.HUD',
      'Game.Combat.HUD',
    ]);

    const receipt = await h.client.chat.markRead({ channel: { id: t.hud } });
    expect(receipt.lastReadAt).toBeInstanceOf(Date);
    expect(await h.client.chat.unread()).toEqual([]);

    expect(await h.client.chat.delete(reply.message.id)).toBeGreaterThan(0n);
    const remaining = await h.client.chat.messages(t.hud, { threadTs: posted.message.id });
    expect(remaining.messages).toHaveLength(0);

    const one = await h.client.chat.get(posted.message.id);
    expect(one.id).toBe(posted.message.id);
  });

  it('pages a channel through the SDK without repeating a message', async () => {
    const t = await tree();
    for (let i = 0; i < 5; i++) {
      await h.client.chat.post({ channel: { id: t.hud }, body: body(`m${i}`) });
    }
    const first = await h.client.chat.messages(t.hud, { limit: 2 });
    const second = await h.client.chat.messages(t.hud, { limit: 2, cursor: first.nextCursor! });
    const third = await h.client.chat.messages(t.hud, { limit: 2, cursor: second.nextCursor! });

    const ids = [...first.messages, ...second.messages, ...third.messages].map((m) => m.id);
    expect(new Set(ids).size).toBe(5);
    expect(third.hasMore).toBe(false);
  });
});
