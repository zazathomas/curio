import { useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { readActivityFilter, replaceSearchParams, withParam } from '../lib/deepLinks';
import { CopyLinkButton } from './ui/CopyLinkButton';
import * as Dialog from '@radix-ui/react-dialog';
import { useWorkspaceFocus } from '../lib/workspaceFocus';
import { api, ApiError, type ActivityEntry } from '../lib/api';

/**
 * Unified activity timeline drawer (M25).
 *
 * Newest-first, metadata-only feed derived from the hash-chained audit log: versions,
 * proposals, comments, and access changes, with filter chips. Entries never carry artifact
 * or comment content (EM-3), and unauthorized callers get the uniform denial from the API.
 */
const FILTERS = [
  { id: 'all', label: 'All' },
  { id: 'version', label: 'Versions' },
  { id: 'proposal', label: 'Proposals' },
  { id: 'comment', label: 'Comments' },
  { id: 'access', label: 'Access' },
] as const;

type FilterId = (typeof FILTERS)[number]['id'];

export function ActivityDrawer({
  slug,
  open,
  onOpenChange,
}: {
  slug: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const [entries, setEntries] = useState<ActivityEntry[]>([]);
  const [counts, setCounts] = useState<Record<string, number>>({});
  // Deep link: `?view=activity&filter=<kind>` (lib/deepLinks); the chips keep the URL in sync.
  const [searchParams, setSearchParams] = useSearchParams();
  const filter: FilterId = readActivityFilter(searchParams);
  const setFilter = (next: FilterId): void => {
    replaceSearchParams(setSearchParams, (prev) => withParam(prev, 'filter', next, 'all'));
  };
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setLoading(true);
    setError(null);
    api
      .activity(slug, 100)
      .then((result) => {
        if (cancelled) return;
        setEntries(result.entries);
        setCounts(result.counts ?? {});
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setError(err instanceof ApiError ? err.message : 'Could not load the activity timeline.');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, slug]);

  const focus = useWorkspaceFocus('activity-button');
  const visible = filter === 'all' ? entries : entries.filter((entry) => entry.kind === filter);

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="curio-overlay-in fixed inset-0 z-40 bg-black/40" />
        <Dialog.Content
          className="curio-drawer-in-right safe-top safe-bottom curio-overlay-shadow fixed inset-y-0 right-0 z-50 flex w-[min(30rem,96vw)] flex-col border-l border-[var(--color-line-strong)] bg-[var(--color-surface)] focus:outline-none"
          aria-describedby={undefined}
          {...focus}
          data-testid="activity-drawer"
        >
          <div className="flex items-center gap-2 border-b border-[var(--color-line)] py-2 pl-4 pr-14">
            <Dialog.Title className="flex-1 font-mono text-sm text-[var(--color-ink)]">Activity</Dialog.Title>
            <CopyLinkButton testId="activity-copy-link" />
          </div>
          <div className="flex flex-wrap gap-1 border-b border-[var(--color-line)] px-4 py-2">
            {FILTERS.map((chip) => (
              <button
                key={chip.id}
                type="button"
                onClick={() => setFilter(chip.id)}
                aria-pressed={filter === chip.id}
                className={`px-2 py-1 font-mono text-[11px] uppercase tracking-[0.08em] ${
                  filter === chip.id
                    ? 'border border-[var(--color-ink)] bg-[var(--color-ink)] text-[var(--color-ink-inverted)]'
                    : 'border border-[var(--color-line)] hover:bg-[var(--color-surface-hover)]'
                }`}
                data-testid={`activity-filter-${chip.id}`}
                data-touch-target
              >
                {chip.label}
              </button>
            ))}
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto p-4">
            {error ? (
              <p className="border border-[var(--color-danger)] bg-[var(--color-danger-soft)] px-3 py-2 text-sm text-[var(--color-danger)]" role="alert">
                {error}
              </p>
            ) : loading && entries.length === 0 ? (
              <p className="text-sm text-[var(--color-muted)]">Loading activity…</p>
            ) : visible.length === 0 ? (
              <p className="text-sm text-[var(--color-muted)]" data-testid="activity-empty">
                Nothing here yet.
              </p>
            ) : (
              <ol className="space-y-2" data-testid="activity-timeline">
                {visible.map((entry) => (
                  <li key={entry.id} className="border border-[var(--color-line)] px-3 py-2">
                    <div className="flex flex-wrap items-center gap-2 font-mono text-[11px] uppercase tracking-[0.08em] text-[var(--color-muted)]">
                      <span className="border border-[var(--color-line)] px-1.5 py-0.5 text-[var(--color-ink-soft)]">
                        {entry.kind}
                      </span>
                      <time dateTime={new Date(entry.at).toISOString()}>{new Date(entry.at).toLocaleString()}</time>
                    </div>
                    <p className="mt-1 text-sm text-[var(--color-ink)]">{entry.summary}</p>
                    <p className="text-xs text-[var(--color-muted)]">
                      {entry.actor_email ?? entry.actor_type} · <code className="font-mono">{entry.action}</code>
                    </p>
                  </li>
                ))}
              </ol>
            )}
          </div>
          <p className="border-t border-[var(--color-line)] px-4 py-2 font-mono text-[11px] uppercase tracking-[0.08em] text-[var(--color-muted)]">
            {filter === 'all'
              ? `${entries.length} event(s)`
              : `${visible.length} of ${counts[filter] ?? visible.length} ${filter} event(s)`}
          </p>
          <Dialog.Close
            className="absolute right-3 top-2.5 grid h-9 w-9 place-items-center text-[var(--color-muted)] hover:bg-[var(--color-surface-hover)]"
            aria-label="Close activity drawer"
          >
            <span aria-hidden="true">✕</span>
          </Dialog.Close>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
