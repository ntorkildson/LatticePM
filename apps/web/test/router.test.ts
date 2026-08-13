import { describe, expect, it } from 'vitest';
import { nodeHref, parseRoute, pathCrumbs, routeToHash } from '../src/lib/router.js';

describe('parseRoute', () => {
  it('treats an empty hash and a bare slash as the tree', () => {
    expect(parseRoute('')).toEqual({ name: 'tree' });
    expect(parseRoute('#')).toEqual({ name: 'tree' });
    expect(parseRoute('#/')).toEqual({ name: 'tree' });
  });

  it('accepts a node ref in either of the two forms the API accepts', () => {
    expect(parseRoute('#/n/Game.Inventory')).toEqual({ name: 'node', ref: 'Game.Inventory' });
    expect(parseRoute('#/n/9f3c1f0a-0000-4000-8000-000000000000')).toEqual({
      name: 'node',
      ref: '9f3c1f0a-0000-4000-8000-000000000000',
    });
  });

  it('decodes a percent-encoded path, so a pasted URL resolves', () => {
    expect(parseRoute('#/n/Game.Inventory%20UI')).toEqual({
      name: 'node',
      ref: 'Game.Inventory UI',
    });
  });

  it('defaults the admin section and rejects one it does not have', () => {
    expect(parseRoute('#/admin')).toEqual({ name: 'admin', section: 'workflows' });
    expect(parseRoute('#/admin/facets')).toEqual({ name: 'admin', section: 'facets' });
    expect(parseRoute('#/admin/nonsense')).toEqual({ name: 'not-found', hash: '/admin/nonsense' });
  });

  it('round-trips every route it produces', () => {
    for (const hash of ['#/', '#/n/Game.Inventory', '#/admin/kinds']) {
      expect(routeToHash(parseRoute(hash))).toBe(hash);
    }
  });

  it('encodes a ref on the way out', () => {
    expect(nodeHref('Game.Inventory')).toBe('#/n/Game.Inventory');
    expect(nodeHref('a b')).toBe('#/n/a%20b');
  });

  /**
   * The node views.
   *
   * An ABSENT view is still absent, so `#/n/Game` keeps meaning what it meant in M1 and a URL
   * somebody bookmarked last month still reads the way they wrote it. What changed in M4 is that
   * a view somebody NAMED survives the round trip, `channel` included — because a lens's default
   * face is its results, so its conversation needs a URL of its own and the old
   * collapse-`channel`-to-nothing rule would have left it with none.
   */
  it('leaves a bare node ref bare, meaning “this node’s default face”', () => {
    expect(parseRoute('#/n/Game')).toEqual({ name: 'node', ref: 'Game' });
    expect(nodeHref('Game')).toBe('#/n/Game');
  });

  it('keeps an explicitly named channel, so a lens’s conversation is addressable', () => {
    expect(parseRoute('#/n/Game/channel')).toEqual({
      name: 'node',
      ref: 'Game',
      view: 'channel',
    });
    expect(nodeHref('Game', { view: 'channel' })).toBe('#/n/Game/channel');
  });

  it('addresses the mentions, digest and lens views', () => {
    expect(parseRoute('#/n/Game/mentions')).toEqual({
      name: 'node',
      ref: 'Game',
      view: 'mentions',
    });
    expect(parseRoute('#/n/Game/digest')).toEqual({ name: 'node', ref: 'Game', view: 'digest' });
    expect(parseRoute('#/n/Lens.UI/lens')).toEqual({
      name: 'node',
      ref: 'Lens.UI',
      view: 'lens',
    });
    expect(nodeHref('Game', { view: 'mentions' })).toBe('#/n/Game/mentions');
  });

  it('addresses one message inside a channel, which is what a search hit links to', () => {
    const id = '9f3c1f0a-0000-4000-8000-000000000000';
    expect(parseRoute(`#/n/Game.Combat.HUD/m/${id}`)).toEqual({
      name: 'node',
      ref: 'Game.Combat.HUD',
      message: id,
    });
    expect(nodeHref('Game.Combat.HUD', { message: id })).toBe(`#/n/Game.Combat.HUD/m/${id}`);
  });

  it('rejects a suffix it does not have, rather than silently opening the channel', () => {
    expect(parseRoute('#/n/Game/nonsense')).toEqual({
      name: 'not-found',
      hash: '/n/Game/nonsense',
    });
  });

  it('round-trips the new forms too', () => {
    for (const hash of [
      '#/n/Game/channel',
      '#/n/Game/mentions',
      '#/n/Game/digest',
      '#/n/Lens.UI/lens',
      '#/n/Game.Combat.HUD/m/9f3c1f0a-0000-4000-8000-000000000000',
    ]) {
      expect(routeToHash(parseRoute(hash))).toBe(hash);
    }
  });
});

describe('pathCrumbs', () => {
  it('derives the whole ancestry from the path alone, with no lookups', () => {
    expect(pathCrumbs('Game.Inventory.UI')).toEqual([
      { label: 'Game', path: 'Game' },
      { label: 'Inventory', path: 'Game.Inventory' },
      { label: 'UI', path: 'Game.Inventory.UI' },
    ]);
  });

  it('handles a root, which is its own only crumb', () => {
    expect(pathCrumbs('Game')).toEqual([{ label: 'Game', path: 'Game' }]);
  });
});
