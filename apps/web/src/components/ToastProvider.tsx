import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from 'react';
import { prefersReducedMotion } from '../lib/motion';

export type ToastTone = 'info' | 'success' | 'warning' | 'danger';

export interface ToastAction {
  label: string;
  onClick: () => void;
}

export interface ToastOptions {
  title: string;
  description?: string;
  tone?: ToastTone;
  action?: ToastAction;
  /** Auto-dismiss delay; <= 0 keeps the toast until dismissed. Default 6000. */
  durationMs?: number;
}

interface ToastItem extends Required<Pick<ToastOptions, 'title'>> {
  id: number;
  description?: string;
  tone: ToastTone;
  action?: ToastAction;
  durationMs: number;
  closing?: boolean;
}

type PushToast = (options: ToastOptions) => void;

const ToastContext = createContext<PushToast>(() => undefined);

/** Dismissable, stacked toast notifications (UI-UX U1). */
export function useToast(): PushToast {
  return useContext(ToastContext);
}

const TONE_STYLES: Record<ToastTone, string> = {
  info: 'var(--color-ink)',
  success: 'var(--color-success)',
  warning: 'var(--color-warning)',
  danger: 'var(--color-danger)',
};

const TONE_ICON: Record<ToastTone, string> = {
  info: 'ℹ',
  success: '✓',
  warning: '⚠',
  danger: '✕',
};

const DEFAULT_DURATION_MS = 6000;
/** Cap the stack so a burst cannot bury the page in overlays; oldest evicted first. */
export const MAX_STACKED_TOASTS = 5;

export function ToastProvider({ children }: { children: ReactNode }) {
  const pushRef = useRef<PushToast | null>(null);

  const push = useCallback<PushToast>((options) => {
    pushRef.current?.(options);
  }, []);

  return (
    <ToastContext.Provider value={push}>
      {children}
      <ToastViewport pushRef={pushRef} />
    </ToastContext.Provider>
  );
}

function ToastViewport({ pushRef }: { pushRef: RefObject<PushToast | null> }) {
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const nextId = useRef(1);

  useEffect(() => {
    pushRef.current = (options: ToastOptions) => {
      const item: ToastItem = {
        id: nextId.current++,
        title: options.title,
        description: options.description,
        tone: options.tone ?? 'info',
        action: options.action,
        durationMs: options.durationMs ?? DEFAULT_DURATION_MS,
      };
      setToasts((current) => {
        const next = [...current, item];
        return next.length > MAX_STACKED_TOASTS ? next.slice(next.length - MAX_STACKED_TOASTS) : next;
      });
    };
    return () => {
      pushRef.current = null;
    };
  }, [pushRef]);

  const dismiss = useCallback((id: number) => {
    if (prefersReducedMotion()) {
      setToasts((current) => current.filter((toast) => toast.id !== id));
      return;
    }
    setToasts((current) =>
      current.map((toast) => (toast.id === id ? { ...toast, closing: true } : toast)),
    );
    window.setTimeout(() => {
      setToasts((current) => current.filter((toast) => toast.id !== id));
    }, 160);
  }, []);

  return (
    <div
      role="region"
      aria-label="Notifications"
      className="pointer-events-none fixed inset-x-0 bottom-0 z-50 flex flex-col items-center gap-2 px-3 pb-[calc(env(safe-area-inset-bottom,0px)+0.75rem)] sm:items-end sm:px-4"
    >
      {toasts.map((toast) => (
        <ToastRow key={toast.id} toast={toast} onDismiss={dismiss} />
      ))}
    </div>
  );
}

function ToastRow({ toast, onDismiss }: { toast: ToastItem; onDismiss: (id: number) => void }) {
  const [paused, setPaused] = useState(false);
  // Auto-dismiss pauses on hover/focus and resumes with the remaining time.
  const remainingRef = useRef(toast.durationMs);
  const startedAtRef = useRef(0);

  useEffect(() => {
    if (toast.durationMs <= 0) return;
    if (paused) {
      return;
    }
    const remaining = Math.max(0, remainingRef.current);
    if (remaining <= 0) {
      onDismiss(toast.id);
      return;
    }
    startedAtRef.current = Date.now();
    const timer = window.setTimeout(() => {
      startedAtRef.current = 0;
      remainingRef.current = 0;
      onDismiss(toast.id);
    }, remaining);
    return () => {
      window.clearTimeout(timer);
      // Stop the clock once on cleanup (pause, duration change, or unmount), so repeated
      // hover/focus transitions never subtract the same interval twice.
      if (startedAtRef.current > 0) {
        const elapsed = Math.max(0, Date.now() - startedAtRef.current);
        remainingRef.current = Math.max(0, remainingRef.current - elapsed);
        startedAtRef.current = 0;
      }
    };
  }, [paused, toast.id, toast.durationMs, onDismiss]);

  const tone = toast.tone;
  const isAlert = tone === 'danger' || tone === 'warning';

  return (
    <div
      role={toast.closing ? undefined : isAlert ? 'alert' : 'status'}
      aria-hidden={toast.closing ? true : undefined}
      data-testid={toast.closing ? undefined : 'toast'}
      data-tone={tone}
      data-closing={toast.closing ? 'true' : undefined}
      className={`toast-in curio-overlay-shadow relative w-full max-w-sm border border-[var(--color-line-strong)] bg-[var(--color-surface)] p-3 ${
        toast.closing ? 'pointer-events-none' : 'pointer-events-auto'
      }`}
      onMouseEnter={() => setPaused(true)}
      onMouseLeave={() => setPaused(false)}
      onFocusCapture={() => setPaused(true)}
      onBlurCapture={() => setPaused(false)}
    >
      {/* 2px semantic accent stripe on the leading edge (OpenCode D3). */}
      <span aria-hidden="true" className="absolute inset-y-0 left-0 w-0.5" style={{ background: TONE_STYLES[tone] }} />
      <div className="flex items-start gap-2 pl-1.5">
        <span aria-hidden="true" className="mt-0.5 font-mono text-sm">
          {TONE_ICON[tone]}
        </span>
        <div className="min-w-0 flex-1">
          <p className="font-mono text-sm text-[var(--color-ink)]">{toast.title}</p>
          {toast.description ? (
            <p className="mt-0.5 text-xs text-[var(--color-muted)]">{toast.description}</p>
          ) : null}
        </div>
        {toast.action ? (
          <button
            type="button"
            className="border border-[var(--color-line)] px-2 py-1 text-xs font-medium text-[var(--color-ink)] hover:bg-[var(--color-surface-hover)]"
            onClick={() => {
              toast.action?.onClick();
              onDismiss(toast.id);
            }}
          >
            {toast.action.label}
          </button>
        ) : null}
        <button
          type="button"
          aria-label="Hide notification"
          className="grid h-6 w-6 shrink-0 place-items-center text-[var(--color-muted)] hover:bg-[var(--color-surface-hover)]"
          onClick={() => onDismiss(toast.id)}
        >
          <span aria-hidden="true">✕</span>
        </button>
      </div>
    </div>
  );
}
