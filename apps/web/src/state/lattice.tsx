import { useQuery, useQueryClient } from '@tanstack/react-query';
import { createContext, useContext, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import type { Event, NodeDelta } from '@lattice/schema';
import { LatticeClient, type AuthSession, type SubscriptionStatus } from '@lattice/sdk';
import { LocalNodeProvider, SnapshotSync, type ResyncReason } from '@lattice/search';
import { planInvalidation, type Invalidation } from '../lib/live-plan.js';
import { queryKeys } from '../api/keys.js';
import { sessionQueryOptions } from '../api/auth.js';
import { readCredential, resolveApiUrl, writeCredential, type Credential } from './config.js';
import type { SubtreeEntry } from '@lattice/sdk';

/**
 * The one place the app talks to the outside world.
 *
 * There is exactly one `LatticeClient`, one WebSocket, and one search index for the whole
 * application, and they are created here. That matters more than it sounds: `subscribe()` in the
 * SDK already owns reconnect, resubscribe-from-`lastSeq`, and catch-up, and the moment a second
 * component opens its own socket, that logic is running twice against two cursors. So the socket
 * is a singleton, its `nodeDelta` frames are fanned out to whoever wants them, and its `event`
 * frames drive cache invalidation.
 */

export type IndexPhase = 'loading' | 'live' | 'resyncing' | 'failed';

/**
 * Three states, not two.
 *
 * `checking` exists so the first render after a reload does not flash the sign-in screen at
 * somebody whose cookie is perfectly good — the browser holds an httpOnly session this code
 * cannot read, so "am I signed in" is a question only the server can answer and there is a round
 * trip before the answer arrives.
 */
export type AuthPhase = 'checking' | 'in' | 'out';

export interface LatticeContextValue {
  client: LatticeClient;
  apiUrl: string;
  credential: Credential;
  setCredential: (credential: Credential) => void;
  /** Who is signed in, on what. `null` when nobody is; `undefined` while asking. */
  session: AuthSession | null | undefined;
  authPhase: AuthPhase;
  /** Re-ask the server. Called after a sign-in, a registration, and a sign-out. */
  refreshSession: () => void;
  /** The socket's own vocabulary, surfaced rather than flattened into a green dot. */
  connection: SubscriptionStatus;
  /** The client-side node corpus. Query it synchronously; never rebuild it per component. */
  searchIndex: LocalNodeProvider;
  indexPhase: IndexPhase;
  /** Bumped whenever the corpus changes, so a memoised query re-runs. */
  corpusVersion: number;
  /**
   * Listen to the one socket's event frames.
   *
   * A second `client.subscribe()` would be a second WebSocket running reconnect, resubscribe and
   * catch-up against its own cursor — the exact thing this provider exists to prevent. Anything
   * that wants to react to an event beyond invalidating a cache registers here instead, and gets
   * the same frames `applyInvalidation` sees, in the same order.
   */
  onEvent: (listener: (event: Event) => void) => () => void;
  indexCount: number;
  resyncCount: number;
  lastResyncReason: ResyncReason | null;
}

/**
 * Exported so a component test can supply a value directly.
 *
 * `LatticeProvider` opens a socket and fetches a snapshot, which a jsdom test has no business
 * doing; handing the context a stub `LocalNodeProvider` loaded from a fixture exercises the real
 * search path — real parser, real ranking, real provider — without a server.
 */
export const LatticeContext = createContext<LatticeContextValue | null>(null);

export function useLattice(): LatticeContextValue {
  const value = useContext(LatticeContext);
  if (value === null) throw new Error('useLattice must be used inside <LatticeProvider>');
  return value;
}

export function LatticeProvider({ children }: { children: ReactNode }): React.JSX.Element {
  const queryClient = useQueryClient();
  const [apiUrl] = useState(() => resolveApiUrl());
  const [credential, setCredentialState] = useState<Credential>(() => readCredential());
  const [connection, setConnection] = useState<SubscriptionStatus>('connecting');
  const [indexPhase, setIndexPhase] = useState<IndexPhase>('loading');
  const [corpusVersion, setCorpusVersion] = useState(0);
  const [indexCount, setIndexCount] = useState(0);
  const [resyncCount, setResyncCount] = useState(0);
  const [lastResyncReason, setLastResyncReason] = useState<ResyncReason | null>(null);

  const client = useMemo(
    () =>
      new LatticeClient({
        baseUrl: apiUrl,
        ...(credential.token ? { token: credential.token } : {}),
      }),
    [apiUrl, credential.token],
  );

  const searchIndex = useRef<LocalNodeProvider | null>(null);
  searchIndex.current ??= new LocalNodeProvider();
  const index = searchIndex.current;

  /**
   * Extra listeners on the one socket's event frames.
   *
   * A ref rather than state: the set is mutated by subscribers mounting and unmounting, and it
   * must not be a dependency of the effect that owns the socket — re-running that effect would
   * tear down and re-open the WebSocket every time a component mounted.
   */
  const eventListeners = useRef(new Set<(event: Event) => void>());
  const onEvent = useMemo(
    () =>
      (listener: (event: Event) => void): (() => void) => {
        eventListeners.current.add(listener);
        return () => {
          eventListeners.current.delete(listener);
        };
      },
    [],
  );

  const setCredential = (next: Credential): void => {
    writeCredential(next);
    setCredentialState(next);
    queryClient.clear();
  };

  /**
   * The session, owned here rather than by the gate.
   *
   * It is the same reason the socket and the search index are singletons: several components ask
   * who is signed in — the gate, the header, the composer, the message list deciding which
   * messages are yours to edit — and each one asking the server would be several answers that can
   * disagree. One query, read from the context.
   */
  const sessionQuery = useQuery(sessionQueryOptions(client));
  const session = sessionQuery.data;
  const authPhase: AuthPhase =
    session === undefined
      ? sessionQuery.isError
        ? 'out'
        : 'checking'
      : session === null
        ? 'out'
        : 'in';
  const signedIn = authPhase === 'in';

  const refreshSession = (): void => {
    void queryClient.invalidateQueries({ queryKey: queryKeys.authSession() });
  };

  useEffect(() => {
    // No socket until somebody is actually signed in. Opening one first would spend a reconnect
    // budget on a credential the server has already refused, and the badge would read
    // `unauthenticated` on the sign-in screen where there is nothing to report it about.
    if (!signedIn) return undefined;

    let disposed = false;
    const deltaListeners = new Set<(delta: NodeDelta) => void>();

    const subscription = client.subscribe({
      onEvent: (event: Event) => {
        applyInvalidation(queryClient, planInvalidation(event, parentLookup(queryClient)));
        // Invalidation first, then anybody who wants the frame itself. A notification that
        // offers to navigate somewhere should not be raised before the data behind it is on
        // its way.
        for (const listener of eventListeners.current) listener(event);
      },
      onNodeDelta: (delta) => {
        for (const listener of deltaListeners) listener(delta);
      },
      onStatus: (status) => {
        if (!disposed) setConnection(status);
      },
    });

    const sync = new SnapshotSync(
      index,
      {
        fetchSnapshot: () => client.searchSnapshot(),
        fetchDeltas: (after, limit) => client.searchDeltas(after, { limit }),
        subscribe: (onDelta) => {
          deltaListeners.add(onDelta);
          return () => deltaListeners.delete(onDelta);
        },
      },
      {
        onResync: (reason) => {
          if (disposed) return;
          setLastResyncReason(reason);
          setResyncCount((count) => count + 1);
          setIndexPhase(reason === 'initial' ? 'loading' : 'resyncing');
        },
        onError: () => {
          if (!disposed) setIndexPhase('failed');
        },
      },
    );

    void sync
      .start()
      .then(() => {
        if (disposed) return;
        setIndexPhase('live');
        setIndexCount(index.size);
        setCorpusVersion((version) => version + 1);
        // Registered *after* `start`, so it runs after SnapshotSync's own listener. `applyDelta`
        // is synchronous inside `ingest`, so by the time this fires the corpus already reflects
        // the delta and a re-query will see it.
        deltaListeners.add(() => {
          setIndexCount(index.size);
          setCorpusVersion((version) => version + 1);
          setIndexPhase('live');
        });
      })
      .catch(() => {
        if (!disposed) setIndexPhase('failed');
      });

    return () => {
      disposed = true;
      sync.stop();
      subscription.close();
      deltaListeners.clear();
    };
  }, [client, index, queryClient, signedIn]);

  const value: LatticeContextValue = {
    client,
    apiUrl,
    credential,
    setCredential,
    session,
    authPhase,
    refreshSession,
    connection,
    searchIndex: index,
    indexPhase,
    corpusVersion,
    onEvent,
    indexCount,
    resyncCount,
    lastResyncReason,
  };

  return <LatticeContext.Provider value={value}>{children}</LatticeContext.Provider>;
}

type QueryClient = ReturnType<typeof useQueryClient>;

/**
 * A node's parent, out of whatever the tree cache already knows.
 *
 * Used to turn "this node changed" into "this one sibling list is stale" without a request. When
 * the cache has never seen the node, the answer is `undefined` and the planner falls back to a
 * scan rather than guessing.
 */
function parentLookup(queryClient: QueryClient): (nodeId: string) => string | null | undefined {
  return (nodeId) => {
    const entries = queryClient.getQueriesData<SubtreeEntry[]>({ queryKey: ['children'] });
    for (const [, data] of entries) {
      const hit = data?.find((entry) => entry.node.id === nodeId);
      if (hit !== undefined) return hit.node.parentId;
    }
    // Prefix match, not an exact key: the roots query is keyed with its `includeArchived` flag,
    // so `getQueryData(['roots'])` would miss it entirely.
    for (const [, data] of queryClient.getQueriesData<SubtreeEntry[]>({ queryKey: ['roots'] })) {
      if (data?.some((entry) => entry.node.id === nodeId) === true) return null;
    }
    return undefined;
  };
}

export function applyInvalidation(queryClient: QueryClient, plan: readonly Invalidation[]): void {
  for (const item of plan) {
    switch (item.kind) {
      case 'all':
        void queryClient.invalidateQueries();
        return;
      case 'roots':
        void queryClient.invalidateQueries({ queryKey: queryKeys.roots() });
        break;
      case 'children':
        void queryClient.invalidateQueries({ queryKey: queryKeys.children(item.nodeId) });
        break;
      case 'node':
        // Every open node query, not just this id: a node query is keyed by the *ref* the URL
        // used, which may be a path or a UUID or a stale alias, and there is at most one node
        // page open. Mapping id back to ref would cost more than the refetch it saves.
        void queryClient.invalidateQueries({ queryKey: ['node'] });
        break;
      case 'edges':
        void queryClient.invalidateQueries({ queryKey: queryKeys.edges(item.nodeId) });
        break;
      case 'facets':
        // The prefix, over every open panel. A facet applies to a subtree and the event names
        // only its root; see `live-plan.ts`.
        void queryClient.invalidateQueries({ queryKey: ['facets'] });
        break;
      case 'events':
        void queryClient.invalidateQueries({ queryKey: queryKeys.events(item.nodeId) });
        break;
      case 'principals':
        void queryClient.invalidateQueries({ queryKey: queryKeys.principals() });
        break;
      case 'messages':
        // Prefix, not the exact key: `['messages', nodeId, threadTs]` is one key per open thread
        // and the event names only the channel. Two levels of prefix hit them all.
        void queryClient.invalidateQueries({ queryKey: ['messages', item.nodeId] });
        break;
      case 'decisions':
        void queryClient.invalidateQueries({ queryKey: queryKeys.decisions(item.nodeId) });
        break;
      case 'references':
        void queryClient.invalidateQueries({ queryKey: queryKeys.references(item.nodeId) });
        break;
      case 'channelSettings':
        void queryClient.invalidateQueries({ queryKey: queryKeys.channelSettings(item.nodeId) });
        break;
      case 'digests':
        void queryClient.invalidateQueries({ queryKey: ['digest'] });
        break;
      case 'unread':
        void queryClient.invalidateQueries({ queryKey: queryKeys.unread() });
        break;
      case 'proposals':
        // The shared prefix, hitting the node page's list and the tree's rollup together.
        void queryClient.invalidateQueries({ queryKey: ['proposals'] });
        break;
      case 'lens':
        // The whole prefix, for the reason `node` gives above: a lens query is keyed by the
        // *ref* the URL used, which may be a path or a UUID, and there is at most one open.
        void queryClient.invalidateQueries({ queryKey: ['lens'] });
        break;
      case 'lenses':
        // Prefix: one query per `pinnedOnly` value, and a new lens can belong to either list.
        void queryClient.invalidateQueries({ queryKey: ['lenses'] });
        break;
      case 'lensResults':
        // Prefix over every ref and every flag. At most one is mounted; see `live-plan.ts`.
        void queryClient.invalidateQueries({ queryKey: ['lensEvaluation'] });
        break;
      case 'containing': {
        for (const [key, data] of queryClient.getQueriesData<SubtreeEntry[]>({
          queryKey: ['children'],
        })) {
          if (data?.some((entry) => entry.node.id === item.nodeId) === true) {
            void queryClient.invalidateQueries({ queryKey: key });
          }
        }
        for (const [key, data] of queryClient.getQueriesData<SubtreeEntry[]>({
          queryKey: ['roots'],
        })) {
          if (data?.some((entry) => entry.node.id === item.nodeId) === true) {
            void queryClient.invalidateQueries({ queryKey: key });
          }
        }
        break;
      }
    }
  }
}
