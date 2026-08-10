import { createContext, useCallback, useContext, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';

/**
 * Transient messages, and the undo affordance attached to some of them.
 *
 * An archive is reversible and a toast is where that reversibility lives: the alternative is a
 * confirmation dialog before every archive, which trains people to dismiss dialogs. The toast
 * stays up long enough to be noticed and its action calls the real `unarchive` endpoint — the
 * undo is a server operation, not a cancelled request.
 */

export interface Toast {
  id: number;
  message: string;
  tone: 'info' | 'error';
  action?: { label: string; run: () => void };
}

interface ToastApi {
  toasts: readonly Toast[];
  push: (toast: Omit<Toast, 'id'>) => number;
  dismiss: (id: number) => void;
}

const ToastContext = createContext<ToastApi | null>(null);

export function useToasts(): ToastApi {
  const api = useContext(ToastContext);
  if (api === null) throw new Error('useToasts must be used inside <ToastProvider>');
  return api;
}

const DEFAULT_TTL_MS = 8_000;

export function ToastProvider({ children }: { children: ReactNode }): React.JSX.Element {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const nextId = useRef(1);

  const dismiss = useCallback((id: number) => {
    setToasts((current) => current.filter((toast) => toast.id !== id));
  }, []);

  const push = useCallback(
    (toast: Omit<Toast, 'id'>) => {
      const id = nextId.current++;
      setToasts((current) => [...current, { ...toast, id }]);
      window.setTimeout(() => dismiss(id), DEFAULT_TTL_MS);
      return id;
    },
    [dismiss],
  );

  const api = useMemo(() => ({ toasts, push, dismiss }), [toasts, push, dismiss]);

  return (
    <ToastContext.Provider value={api}>
      {children}
      <div className="pointer-events-none fixed bottom-4 left-1/2 z-50 flex -translate-x-1/2 flex-col gap-2">
        {toasts.map((toast) => (
          <div
            key={toast.id}
            role="status"
            data-testid="toast"
            className={`pointer-events-auto flex items-center gap-3 rounded-md border px-3 py-2 shadow-lg ${
              toast.tone === 'error'
                ? 'border-danger/50 bg-surface-2 text-danger'
                : 'border-line bg-surface-2 text-ink'
            }`}
          >
            <span>{toast.message}</span>
            {toast.action !== undefined && (
              <button
                type="button"
                className="rounded border border-line px-2 py-0.5 text-accent hover:bg-surface-3"
                onClick={() => {
                  toast.action?.run();
                  dismiss(toast.id);
                }}
              >
                {toast.action.label}
              </button>
            )}
            <button
              type="button"
              aria-label="Dismiss"
              className="text-ink-faint hover:text-ink"
              onClick={() => dismiss(toast.id)}
            >
              ×
            </button>
          </div>
        ))}
      </div>
    </ToastContext.Provider>
  );
}
