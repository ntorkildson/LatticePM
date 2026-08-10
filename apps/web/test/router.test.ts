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
