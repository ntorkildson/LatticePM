import { MutationCache, QueryCache, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createRoot } from 'react-dom/client';
import { App } from './App.js';
import { queryKeys } from './api/keys.js';
import { ToastProvider } from './components/toast.js';
import { isUnauthenticated } from './lib/errors.js';
import { LatticeProvider } from './state/lattice.js';
import './styles.css';

/**
 * Entry point.
 *
 * `refetchOnWindowFocus` is off, which is unusual for TanStack Query and deliberate here: the
 * WebSocket already tells this app exactly what changed, so refetching everything because
 * somebody alt-tabbed would be pure noise on top of a feed that is already correct. If the socket
 * is down the badge says so, which is a better answer than quietly polling.
 *
 * Retries are off for the same reason plus one more — the SDK marks 4xx as non-retryable and
 * retrying them would turn a clear "that state is not in this workflow" into three of them.
 *
 * **One 401 anywhere means the session is gone.** A session can expire, be revoked from another
 * device, or be killed by an admin disabling the account, and the first this app hears of any of
 * those is a request coming back unauthenticated. Rather than each screen inventing its own
 * response, the answer is written into the one place that decides whether the app is signed in:
 * the cached session becomes `null` and the gate takes over on the next render. It is `setQueryData`
 * and not an invalidation on purpose — invalidating would refetch, get another 401, and invalidate
 * again.
 */
function onAnyError(error: unknown): void {
  if (isUnauthenticated(error)) queryClient.setQueryData(queryKeys.authSession(), null);
}

const queryClient = new QueryClient({
  queryCache: new QueryCache({ onError: onAnyError }),
  mutationCache: new MutationCache({ onError: onAnyError }),
  defaultOptions: {
    queries: {
      refetchOnWindowFocus: false,
      retry: (failureCount, error) => {
        const retryable = (error as { retryable?: boolean }).retryable === true;
        return retryable && failureCount < 2;
      },
    },
    mutations: { retry: false },
  },
});

const container = document.getElementById('root');
if (container === null) throw new Error('#root is missing from index.html');

createRoot(container).render(
  <QueryClientProvider client={queryClient}>
    <LatticeProvider>
      <ToastProvider>
        <App />
      </ToastProvider>
    </LatticeProvider>
  </QueryClientProvider>,
);
