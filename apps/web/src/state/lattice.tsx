import { useQueryClient } from '@tanstack/react-query';
import { createContext, useContext, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import type { Event, NodeDelta } from '@lattice/schema';
import { LatticeClient, type SubscriptionStatus } from '@lattice/sdk';
import { LocalNodeProvider, SnapshotSync, type ResyncReason } from '@lattice/search';
import { planInvalidation, type Invalidation } from '../lib/live-plan.js';
import { queryKeys } from '../api/keys.js';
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

export interface LatticeContextValue {
  client: LatticeClient;
  apiUrl: string;
  credential: Credential;
  setCredential: (credential: Credential) => void;
  /** The socket's own vocabulary, surfaced rather than flattened into a green dot. */
  connection: SubscriptionStatus;
  /** The client-side node corpus. Query it synchronously; never rebuild it per component. */
  searchIndex: LocalNodeProvider;
  indexPhase: IndexPhase;
  /** Bumped whenever the corpus changes, so a memoised query re-runs. */
  corpusVersion: number;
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

  const setCredential = (next: Credential): void => {
    writeCredential(next);
    setCredentialState(next);
    queryClient.clear();
  };

  useEffect(() => {
    if (credential.token === undefined && !credential.devMode) return undefined;

    let disposed = false;
    const deltaListeners = new Set<(delta: NodeDelta) => void>();

    const subscription = client.subscribe({
      onEvent: (event: Event) => {
        applyInvalidation(queryClient, planInvalidation(event, parentLookup(queryClient)));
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
  }, [client, index, queryClient, credential.token, credential.devMode]);

  const value: LatticeContextValue = {
    client,
    apiUrl,
    credential,
    setCredential,
    connection,
    searchIndex: index,
    indexPhase,
    corpusVersion,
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
        void queryClient.invalidateQueries({ queryKey: queryKeys.facets(item.nodeId) });
        break;
      case 'events':
        void queryClient.invalidateQueries({ queryKey: queryKeys.events(item.nodeId) });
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
