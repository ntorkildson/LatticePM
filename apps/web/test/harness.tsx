import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, type RenderResult } from '@testing-library/react';
import type { ReactNode } from 'react';
import type { Principal } from '@lattice/schema';
import type { NodeDoc } from '@lattice/search';
import { encodeSnapshot, LocalNodeProvider } from '@lattice/search';
import { LatticeClient } from '@lattice/sdk';
import { ToastProvider } from '../src/components/toast.js';
import { LatticeContext, type LatticeContextValue } from '../src/state/lattice.js';

/**
 * A component harness with the real modules in it.
 *
 * The search index is a real `LocalNodeProvider` loaded from a real snapshot, so a palette test
 * exercises the actual parser, the actual matcher, and the actual ranking model. Mocking those
 * would leave the one thing worth testing — that a typo narrows the results instead of erasing
 * them — asserted against a fake that cannot get it wrong.
 *
 * What is stubbed is the network: `fetch` throws, so anything that quietly reached for the server
 * fails loudly in a test rather than hanging.
 */

export function makeIndex(docs: readonly Partial<NodeDoc>[]): LocalNodeProvider {
  const provider = new LocalNodeProvider();
  const full = docs.map((doc, index) => fillDoc(doc, index));
  provider.loadSnapshot(encodeSnapshot(full, 100n));
  return provider;
}

/**
 * A stable UUID from a short label.
 *
 * The snapshot schema validates ids as UUIDs — the same schema the server encodes with — so a
 * fixture cannot cheat with `id-1`. Deriving one from the label keeps the tests readable while
 * still going through the real validation.
 */
export function fixtureId(label: string): string {
  const hex = [...label]
    .reduce((acc, ch) => acc + ch.codePointAt(0)!.toString(16), '')
    .padEnd(32, '0')
    .slice(0, 32);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

function fillDoc(doc: Partial<NodeDoc>, index: number): NodeDoc {
  const path = doc.path ?? `Node${index}`;
  return {
    kind: 'node',
    id: doc.id === undefined ? fixtureId(path) : fixtureId(doc.id),
    path,
    title: doc.title ?? path.split('.').at(-1)!,
    nodeKind: doc.nodeKind ?? 'task',
    state: doc.state ?? 'idea',
    stateCategory: doc.stateCategory ?? 'open',
    facets: doc.facets ?? {},
    pm: doc.pm ?? null,
    assignee: doc.assignee ?? null,
    author: doc.author ?? null,
    objective: doc.objective ?? null,
    updatedAt: doc.updatedAt ?? Date.now(),
    archived: doc.archived ?? false,
  };
}

/** The signed-in principal a component test sees unless it supplies its own. */
export const TEST_PRINCIPAL: Principal = {
  id: fixtureId('nate'),
  kind: 'human',
  handle: 'nate',
  displayName: 'Nate',
  role: 'admin',
  createdAt: new Date('2026-01-01T00:00:00Z'),
  disabledAt: null,
};

export interface HarnessOptions {
  index?: LocalNodeProvider;
  context?: Partial<LatticeContextValue>;
  queryClient?: QueryClient;
}

export function renderWithLattice(ui: ReactNode, options: HarnessOptions = {}): RenderResult {
  const queryClient =
    options.queryClient ??
    new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 0 }, mutations: { retry: false } },
    });

  const value: LatticeContextValue = {
    client: new LatticeClient({
      baseUrl: 'http://test.invalid',
      fetch: () => Promise.reject(new Error('no network in a component test')),
    }),
    apiUrl: 'http://test.invalid',
    credential: { token: 'test', devMode: false },
    setCredential: () => undefined,
    // Signed in, as an admin, unless a test says otherwise. Most components under test are
    // behind the gate by construction and would otherwise have to opt in to existing.
    session: { principal: TEST_PRINCIPAL, session: null },
    authPhase: 'in',
    refreshSession: () => undefined,
    connection: 'live',
    searchIndex: options.index ?? new LocalNodeProvider(),
    indexPhase: 'live',
    corpusVersion: 1,
    // No socket in a component test, so nothing is ever delivered; the unsubscribe is real so a
    // component's cleanup path still runs.
    onEvent: () => () => undefined,
    indexCount: options.index?.size ?? 0,
    resyncCount: 1,
    lastResyncReason: 'initial',
    ...options.context,
  };

  return render(
    <QueryClientProvider client={queryClient}>
      <LatticeContext.Provider value={value}>
        <ToastProvider>{ui}</ToastProvider>
      </LatticeContext.Provider>
    </QueryClientProvider>,
  );
}
