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

/**
 * Which face of a node is showing.
 *
 * **An absent view means "the default face of this node", and what that is depends on the node.**
 * For everything with a conversation it is `channel`, which is why `#/n/Game` has meant the
 * channel since M1 and still does — `nodeHref(ref)` produces no suffix and a URL somebody
 * bookmarked last month still reads the way they wrote it. For a `lens` it is `lens`, because the
 * point of opening a saved question is to see its answer. That resolution happens in `NodePage`,
 * where the node's kind is known, and not here, where it is not: a router that had to know a
 * node's kind would have to fetch it, and parsing a URL would stop being synchronous.
 *
 * **`channel` therefore became addressable, and that changed in M4.** It used to be dropped on
 * the way in and on the way out, on the reasoning that `#/n/Game` already said it. That reasoning
 * fails for exactly one kind: if `/channel` were still dropped, a lens's conversation would have
 * no URL at all — the hash would parse back to "no view", which for a lens means the results. So
 * an explicitly named view now round-trips, all four of them, and the default is still never
 * written. `nodeHref('Game')` is unchanged; `nodeHref('Game', { view: 'channel' })` is the form
 * that used to collapse and now does not.
 *
 * `mentions` and `digest` were always addressable, because a mention and a digest are things you
 * want to be able to *send* somebody, and because the toast a `#path` mention raises has to land
 * the reader on the mention rather than near it.
 */
export type NodeView = 'channel' | 'mentions' | 'digest' | 'lens';

const NODE_VIEWS: readonly NodeView[] = ['channel', 'mentions', 'digest', 'lens'];

export type Route =
  | { name: 'tree' }
  | {
      name: 'node';
      ref: string;
      /** Absent means `channel`. Kept optional so the common route stays two fields. */
      view?: NodeView;
      /** A message to reveal and highlight, from a search hit or a mention notification. */
      message?: string;
    }
  | { name: 'admin'; section: AdminSection }
  | { name: 'not-found'; hash: string };

const ADMIN_SECTIONS: readonly AdminSection[] = ['workflows', 'kinds', 'facets'];

/**
 * `#/n/Game.Inventory` → `{ name: 'node', ref: 'Game.Inventory' }`.
 *
 * A node ref is exactly one segment. It never contains a slash — a UUID has hyphens, a path has
 * dots — so anything after it is this router's vocabulary rather than part of the ref, which is
 * what makes `#/n/Game/mentions` and `#/n/Game/m/<uuid>` parseable without ambiguity.
 */
export function parseRoute(hash: string): Route {
  const raw = hash.replace(/^#/, '');
  const path = raw === '' || raw === '/' ? '/' : raw;

  if (path === '/') return { name: 'tree' };

  const segments = path.split('/').filter((segment) => segment !== '');

  if (segments[0] === 'n' && segments[1] !== undefined) {
    const ref = decodeURIComponent(segments[1]);
    const rest = segments.slice(2);

    if (rest.length === 0) return { name: 'node', ref };
    if (rest[0] === 'm' && rest[1] !== undefined) {
      return { name: 'node', ref, message: decodeURIComponent(rest[1]) };
    }
    if ((NODE_VIEWS as readonly string[]).includes(rest[0]!) && rest.length === 1) {
      // Kept, including `channel`. A named view round-trips; only an ABSENT one is absent.
      return { name: 'node', ref, view: rest[0] as NodeView };
    }
    return { name: 'not-found', hash: path };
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
    case 'node': {
      const base = `#/n/${encodeURIComponent(route.ref)}`;
      if (route.message !== undefined) return `${base}/m/${encodeURIComponent(route.message)}`;
      if (route.view !== undefined) return `${base}/${route.view}`;
      return base;
    }
    case 'admin':
      return `#/admin/${route.section}`;
    case 'not-found':
      return `#${route.hash}`;
  }
}

export function nodeHref(ref: string, extra: { view?: NodeView; message?: string } = {}): string {
  return routeToHash({
    name: 'node',
    ref,
    ...(extra.view === undefined ? {} : { view: extra.view }),
    ...(extra.message === undefined ? {} : { message: extra.message }),
  });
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
