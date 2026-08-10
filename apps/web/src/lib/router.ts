import { useCallback, useSyncExternalStore } from 'react';

/**
 * A hash router, hand-written, because the whole routing surface is three shapes.
 *
 * Hash rather than history so the built app can be served from any path by any static server —
 * including `vite preview` on a random port during an end-to-end run — without a rewrite rule.
 * Node refs go in the URL verbatim: a UUID or a dot path, exactly what the API accepts, so a
 * link somebody pastes into chat resolves the same way `client.nodes.get` would.
 */

export type AdminSection = 'workflows' | 'kinds' | 'facets';

export type Route =
  | { name: 'tree' }
  | { name: 'node'; ref: string }
  | { name: 'admin'; section: AdminSection }
  | { name: 'not-found'; hash: string };

const ADMIN_SECTIONS: readonly AdminSection[] = ['workflows', 'kinds', 'facets'];

/** `#/n/Game.Inventory` → `{ name: 'node', ref: 'Game.Inventory' }`. */
export function parseRoute(hash: string): Route {
  const raw = hash.replace(/^#/, '');
  const path = raw === '' || raw === '/' ? '/' : raw;

  if (path === '/') return { name: 'tree' };

  const segments = path.split('/').filter((segment) => segment !== '');

  if (segments[0] === 'n' && segments[1] !== undefined) {
    // Rejoin: a node ref never contains a slash, but decoding once is what makes a pasted URL
    // with an encoded path work.
    return { name: 'node', ref: decodeURIComponent(segments.slice(1).join('/')) };
  }

  if (segments[0] === 'admin') {
    const section = segments[1] ?? 'workflows';
    if ((ADMIN_SECTIONS as readonly string[]).includes(section)) {
      return { name: 'admin', section: section as AdminSection };
    }
  }

  return { name: 'not-found', hash: path };
}

export function routeToHash(route: Route): string {
  switch (route.name) {
    case 'tree':
      return '#/';
    case 'node':
      return `#/n/${encodeURIComponent(route.ref)}`;
    case 'admin':
      return `#/admin/${route.section}`;
    case 'not-found':
      return `#${route.hash}`;
  }
}

export function nodeHref(ref: string): string {
  return routeToHash({ name: 'node', ref });
}

function subscribe(onChange: () => void): () => void {
  window.addEventListener('hashchange', onChange);
  return () => window.removeEventListener('hashchange', onChange);
}

export function useRoute(): Route {
  const hash = useSyncExternalStore(
    subscribe,
    () => window.location.hash,
    () => '#/',
  );
  return parseRoute(hash);
}

export function useNavigate(): (route: Route | string) => void {
  return useCallback((target: Route | string) => {
    const hash = typeof target === 'string' ? target : routeToHash(target);
    if (window.location.hash === hash) return;
    window.location.hash = hash;
  }, []);
}

/**
 * The ancestor paths of a dot path, root first, each with the segment that names it.
 *
 * `Game.Inventory.UI` → Game, Game.Inventory, Game.Inventory.UI. Used for the breadcrumb, and
 * the reason the breadcrumb needs no extra request: a path already contains its ancestry.
 */
export function pathCrumbs(path: string): { label: string; path: string }[] {
  const segments = path.split('.');
  return segments.map((label, index) => ({
    label,
    path: segments.slice(0, index + 1).join('.'),
  }));
}
