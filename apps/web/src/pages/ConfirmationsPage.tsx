import { useCallback, useEffect, useState } from 'react';
import { ErrorPage } from '../components/ErrorPage';
import { SkeletonRow } from '../components/Skeleton';
import { Link } from 'react-router-dom';
import { api, ApiError, type MeResponse, type PendingConfirmation } from '../lib/api';

export interface ConfirmationsPageProps {
  me: MeResponse | null;
}

/** List of pending agent actions awaiting human confirmation (HL-2). */
export function ConfirmationsPage({ me }: ConfirmationsPageProps) {
  const [pending, setPending] = useState<PendingConfirmation[]>([]);
  const [error, setError] = useState<string | null>(null);
  // Starts true so the empty state never flashes before the first fetch settles.
  const [loading, setLoading] = useState(true);

  const loadConfirmations = useCallback(async (): Promise<void> => {
    setError(null);
    setLoading(true);
    try {
      const result = await api.confirmations();
      setPending(result.confirmations);
    } catch (err: unknown) {
      setError(err instanceof ApiError ? err.message : 'Could not load confirmations.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!me?.authenticated) return;
    void loadConfirmations();
  }, [me?.authenticated, loadConfirmations]);

  if (!me?.authenticated) {
    return <ErrorPage status={401} authenticated={false} />;
  }

  return (
    <div className="space-y-4">
      <div>
        <h1 className="font-mono text-2xl text-[var(--color-ink)]">Pending confirmations</h1>
        <p className="text-sm text-[var(--color-muted)]">
          Agents cannot share externally, publish public links, or delete shared artifacts without your approval.
        </p>
      </div>

      {error ? (
        <div
          className="flex flex-wrap items-center justify-between gap-3 border border-[var(--color-danger)] bg-[var(--color-danger-soft)] px-3 py-2 text-sm text-[var(--color-danger)]"
          role="alert"
        >
          <span>{error}</span>
          <button
            type="button"
            onClick={() => void loadConfirmations()}
            className="border border-[var(--color-danger)] bg-[var(--color-surface)] px-3 py-1 text-xs font-medium text-[var(--color-danger)] hover:bg-[var(--color-surface-hover)]"
          >
            Retry
          </button>
        </div>
      ) : loading ? (
        <ul
          className="divide-y divide-[var(--color-line)] border border-[var(--color-line)] bg-[var(--color-surface)]"
          role="status"
          aria-label="Loading confirmations…"
          aria-busy="true"
          data-testid="confirmations-skeleton"
        >
          {[0, 1, 2].map((index) => (
            <li key={index}>
              <SkeletonRow />
            </li>
          ))}
        </ul>
      ) : (
        <ul className="divide-y divide-[var(--color-line)] border border-[var(--color-line)] bg-[var(--color-surface)]">
          {pending.map((item) => (
            <li key={item.id} className="flex flex-wrap items-center gap-2 p-4 text-sm">
              <span className="font-medium text-[var(--color-ink)]">{item.summary}</span>
              <code className="border border-[var(--color-line)] bg-[var(--color-surface-weak)] px-1.5 py-0.5 font-mono text-xs text-[var(--color-ink-soft)]">{item.code}</code>
              <span className="font-mono text-xs text-[var(--color-muted)]">expires {new Date(item.expires_at).toLocaleString()}</span>
              <Link
                to={`/confirm/${item.id}`}
                className="ml-auto border border-[var(--color-line)] px-3 py-1.5 text-[var(--color-ink)] hover:bg-[var(--color-surface-hover)]"
              >
                Review
              </Link>
            </li>
          ))}
          {pending.length === 0 ? (
            <li className="p-6 text-center text-sm text-[var(--color-muted)]">Nothing waiting on you.</li>
          ) : null}
        </ul>
      )}
    </div>
  );
}
