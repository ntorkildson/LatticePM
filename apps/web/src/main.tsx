import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createRoot } from 'react-dom/client';
import { App } from './App.js';
import { ToastProvider } from './components/toast.js';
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
 */
const queryClient = new QueryClient({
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
