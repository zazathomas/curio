import { memo, useCallback, useEffect, useId, useRef, useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { Inbox as InboxIcon } from 'lucide-react';
import { EmptyState } from '../components/EmptyState';
import { ErrorPage } from '../components/ErrorPage';
import { SkeletonRow } from '../components/Skeleton';
import { useAnnounce } from '../components/LiveAnnouncer';
import { ReviewItemHandoff } from '../components/ReviewItemHandoff';
import { api, ApiError, type InboxItem, type InboxItemKind, type MeResponse } from '../lib/api';
import type { ReviewTarget } from '../lib/reviewTargets';

export interface ReviewInboxPageProps {
  me: MeResponse | null;
}

/** Rows requested per page; the server caps `limit` at 100. */
export const INBOX_PAGE_SIZE = 50;

/** Kind chip text for an inbox row. */
export function inboxKindLabel(kind: InboxItemKind): string {
  switch (kind) {
    case 'mention':
      return 'Mention';
    case 'proposal':
      return 'Proposal';
    case 'confirmation':
      return 'Confirmation';
  }
}

/** Compact relative timestamp for an inbox row; absolute date past a month. */
export function formatInboxTime(ms: number, now = Date.now()): string {
  const minutes = Math.floor(Math.max(0, now - ms) / 60_000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days}d ago`;
  return new Date(ms).toLocaleDateString();
}

/** The list after a mention was dismissed: every other row keeps its place. */
export function withoutDismissed(items: readonly InboxItem[], id: string): InboxItem[] {
  return items.filter((item) => item.id !== id);
}

/** A page plus the next one, in order, without repeating a row the cursor already delivered. */
export function mergeInboxPage(current: readonly InboxItem[], next: readonly InboxItem[]): InboxItem[] {
  const known = new Set(current.map((item) => item.id));
  const extra = next.filter((item) => !known.has(item.id));
  return extra.length === 0 ? [...current] : [...current, ...extra];
}

/**
 * What the inbox body shows. The empty state appears only once every page is exhausted: when
 * nothing is visible but a cursor remains (every visible row was dismissed), the next page is
 * fetched in place (`filling`) and, if that fetch fails, the pager stays reachable (`none`)
 * instead of claiming the inbox is empty.
 */
export function inboxSurface(input: {
  loading: boolean;
  error: string | null;
  count: number;
  hasMore: boolean;
  loadMoreError: string | null;
}): 'error' | 'loading' | 'filling' | 'empty' | 'list' | 'none' {
  if (input.error) return 'error';
  // Existing rows stay on screen while a background refresh runs; skeletons only fill an empty list.
  if (input.count > 0) return 'list';
  if (input.loading) return 'loading';
  if (!input.hasMore) return 'empty';
  return input.loadMoreError ? 'none' : 'filling';
}

/** Why an item is in the inbox is server-authored; the client only shows it. */
function errorMessage(err: unknown, fallback: string): string {
  return err instanceof ApiError ? err.message : fallback;
}

/**
 * Personal review inbox (`/inbox`): the signed-in viewer's open `@mentions`, the proposals
 * they may review, and their agents' live confirmation requests, newest first, each with the
 * reason it is here and a link to its exact destination (comment thread, proposal diff, or
 * `/confirm/:id`). The page is a projection of live permissions, so it reloads on every visit
 * (mount and same-route navigation); the only write is dismissing one of the viewer's own
 * mentions, which removes the row only after the server accepted the dismissal.
 */
export function ReviewInboxPage({ me }: ReviewInboxPageProps) {
  const location = useLocation();
  const announce = useAnnounce();
  const [items, setItems] = useState<InboxItem[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  // Starts true so the empty state never flashes before the first fetch settles.
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadMoreError, setLoadMoreError] = useState<string | null>(null);
  const [dismissing, setDismissing] = useState<ReadonlySet<string>>(() => new Set());
  const [dismissErrors, setDismissErrors] = useState<Readonly<Record<string, string>>>({});
  // Mentions dismissed in this visit. A page requested before a dismissal landed must not
  // bring the row back, so every page is filtered through this set.
  const dismissedRef = useRef<ReadonlySet<string>>(new Set());
  // Loads are numbered: only the newest one may write state.
  const loadSeqRef = useRef(0);

  const load = useCallback(async (): Promise<void> => {
    const seq = ++loadSeqRef.current;
    setError(null);
    setLoadMoreError(null);
    setLoadingMore(false);
    setLoading(true);
    try {
      const page = await api.inbox({ limit: INBOX_PAGE_SIZE });
      if (seq !== loadSeqRef.current) return;
      setItems(page.items.filter((item) => !dismissedRef.current.has(item.id)));
      setNextCursor(page.next_cursor);
    } catch (err: unknown) {
      if (seq !== loadSeqRef.current) return;
      setError(errorMessage(err, 'Could not load your inbox.'));
    } finally {
      if (seq === loadSeqRef.current) setLoading(false);
    }
  }, []);

  const loadMore = useCallback(async (): Promise<void> => {
    if (nextCursor === null || loadingMore) return;
    const seq = loadSeqRef.current;
    setLoadingMore(true);
    setLoadMoreError(null);
    try {
      const page = await api.inbox({ limit: INBOX_PAGE_SIZE, cursor: nextCursor });
      if (seq !== loadSeqRef.current) return;
      setItems((current) =>
        mergeInboxPage(current, page.items.filter((item) => !dismissedRef.current.has(item.id))),
      );
      setNextCursor(page.next_cursor);
    } catch (err: unknown) {
      if (seq !== loadSeqRef.current) return;
      // The rows already on screen stay; only the next page failed.
      setLoadMoreError(errorMessage(err, 'Could not load more items.'));
    } finally {
      if (seq === loadSeqRef.current) setLoadingMore(false);
    }
  }, [nextCursor, loadingMore]);

  // Refresh on every visit: the mount, a changed session, and a same-route navigation (the
  // Inbox nav link clicked while already here) all carry a new location key.
  useEffect(() => {
    if (!me?.authenticated) return;
    void load();
  }, [me?.authenticated, load, location.key]);

  const dismiss = useCallback(async (item: InboxItem): Promise<void> => {
    if (item.kind !== 'mention') return;
    setDismissing((current) => new Set(current).add(item.id));
    setDismissErrors((current) => {
      const next = { ...current };
      delete next[item.id];
      return next;
    });
    try {
      await api.dismissInboxMention(item.id);
      // Only a successful write changes the list.
      dismissedRef.current = new Set(dismissedRef.current).add(item.id);
      setItems((current) => withoutDismissed(current, item.id));
      announce('Mention dismissed.');
    } catch (err: unknown) {
      setDismissErrors((current) => ({
        ...current,
        [item.id]: errorMessage(err, 'Could not dismiss this mention.'),
      }));
    } finally {
      setDismissing((current) => {
        const next = new Set(current);
        next.delete(item.id);
        return next;
      });
    }
  }, [announce]);

  const hasMore = nextCursor !== null;
  const surface = inboxSurface({ loading, error, count: items.length, hasMore, loadMoreError });

  /* Dismissing the last visible rows while later pages remain must not end on the empty state:
   * the next page is fetched in place. This effect is the single driver, so a Retry that clears
   * the error re-enters `filling` and never races the click's own request. */
  useEffect(() => {
    if (surface !== 'filling' || loadingMore) return;
    void loadMore();
  }, [surface, loadingMore, loadMore]);

  if (!me?.authenticated) {
    return <ErrorPage status={401} authenticated={false} />;
  }

  return (
    <div className="space-y-4">
      <div>
        <h1
          id="inbox-heading"
          className="text-[29px] font-[650] leading-[1.08] tracking-[-0.035em] text-[var(--color-ink)] sm:text-[34px]"
        >
          Inbox
        </h1>
        <p className="mt-1.5 text-[14px] leading-[1.45] text-[var(--color-muted)]">
          Mentions, proposals waiting for your review, and your agents&rsquo; confirmation requests, from artifacts you
          can still open.
        </p>
      </div>

      {error ? (
        <div
          className="flex flex-wrap items-center justify-between gap-3 rounded-[14px] border border-[var(--color-danger)] bg-[var(--color-danger-soft)] px-4 py-3 text-[14px] leading-[1.4] text-[var(--color-danger)]"
          role="alert"
          data-testid="inbox-error"
        >
          <span>{error}</span>
          <button
            type="button"
            onClick={() => void load()}
            className="rounded-[8px] border border-[var(--color-danger)] bg-[var(--color-surface)] px-3 py-1.5 text-[13px] font-medium text-[var(--color-danger)] hover:bg-[var(--color-surface-hover)]"
          >
            Retry
          </button>
        </div>
      ) : null}
      {items.length === 0 && (loading || surface === 'filling') ? (
        <ul
          className="divide-y divide-[var(--color-line)] overflow-hidden rounded-[14px] border border-[var(--color-line)] bg-[var(--color-surface)]"
          role="status"
          aria-label={loading ? 'Loading inbox…' : 'Loading more…'}
          aria-busy="true"
          data-testid="inbox-skeleton"
        >
          {[0, 1, 2].map((index) => (
            <li key={index}>
              <SkeletonRow />
            </li>
          ))}
        </ul>
      ) : null}
      {!error && !loading && items.length === 0 && !hasMore ? (
        <EmptyState
          icon={<InboxIcon className="h-6 w-6" aria-hidden="true" />}
          title="Nothing is waiting for you"
          description="When a teammate mentions you, someone proposes a change you can review, or your agent asks for confirmation, it appears here until it is resolved."
          secondary={
            <Link to="/" className="underline text-[var(--color-ink)] hover:bg-[var(--color-surface-hover)]">
              Back to gallery
            </Link>
          }
        />
      ) : null}
      {items.length > 0 ? (
        <ul
          className="divide-y divide-[var(--color-line)] overflow-hidden rounded-[14px] border border-[var(--color-line)] bg-[var(--color-surface)]"
          aria-labelledby="inbox-heading"
          aria-busy={loading || undefined}
          data-testid="inbox-list"
        >
          {items.map((item) => (
            <InboxRow
              key={`${item.kind}:${item.id}`}
              item={item}
              dismissing={dismissing.has(item.id)}
              dismissError={dismissErrors[item.id] ?? null}
              onDismiss={dismiss}
            />
          ))}
        </ul>
      ) : null}

      {/* The pager serves a visible list and, after a dismissal emptied it, a failed in-place
          fetch: the rows on later pages must stay reachable. */}
      {surface === 'list' || surface === 'none' ? (
        <>
          {loadMoreError ? (
            <div
              className="flex flex-wrap items-center justify-between gap-3 rounded-[14px] border border-[var(--color-danger)] bg-[var(--color-danger-soft)] px-4 py-3 text-[14px] leading-[1.4] text-[var(--color-danger)]"
              role="alert"
              data-testid="inbox-load-more-error"
            >
              <span>{loadMoreError}</span>
              <button
                type="button"
                onClick={() => void loadMore()}
                className="rounded-[8px] border border-[var(--color-danger)] bg-[var(--color-surface)] px-3 py-1.5 text-[13px] font-medium text-[var(--color-danger)] hover:bg-[var(--color-surface-hover)]"
              >
                Retry
              </button>
            </div>
          ) : null}
          {hasMore ? (
            <div className="flex justify-center">
              <button
                type="button"
                data-testid="inbox-load-more"
                data-touch-target
                disabled={loadingMore}
                aria-busy={loadingMore}
                onClick={() => void loadMore()}
                className="rounded-[8px] border border-[var(--color-line)] px-3.5 py-2 text-[14px] leading-[1.35] text-[var(--color-ink)] hover:bg-[var(--color-surface-hover)] disabled:opacity-60"
              >
                {loadingMore ? 'Loading more…' : 'Load more'}
              </button>
            </div>
          ) : null}
        </>
      ) : null}
    </div>
  );
}

/** The exact review item an inbox row points at, for the agent handoff; confirmations have none. */
export function inboxHandoffTarget(item: InboxItem): { slug: string; target: ReviewTarget } | null {
  if (item.artifact_slug === null) return null;
  if (item.kind === 'mention') return { slug: item.artifact_slug, target: { kind: 'comment', id: item.id } };
  if (item.kind === 'proposal') return { slug: item.artifact_slug, target: { kind: 'proposal', id: item.id } };
  return null;
}

/**
 * One inbox row: kind, the recognizable target (as the link to the exact destination), when it
 * arrived, and why it is here. Only a mention offers a dismissal; a confirmation is decided on
 * its own page, never from here. Mentions and proposals offer an exact "Copy for agent".
 */
const InboxRow = memo(function InboxRow({
  item,
  dismissing,
  dismissError,
  onDismiss,
}: {
  item: InboxItem;
  dismissing: boolean;
  dismissError: string | null;
  onDismiss: (item: InboxItem) => void | Promise<void>;
}) {
  const reasonId = useId();
  const isMention = item.kind === 'mention';
  const handoff = inboxHandoffTarget(item);
  const created = new Date(item.created_at);
  return (
    <li
      className="flex flex-wrap items-start gap-3 px-4 py-3.5 text-[14px] leading-[1.4] transition-colors hover:bg-[var(--color-surface-weak)]"
      data-testid="inbox-item"
      data-kind={item.kind}
      data-id={item.id}
    >
      <div className="min-w-0 flex-1 space-y-1">
        <div className="flex flex-wrap items-center gap-2">
          <span className="rounded border border-[var(--color-line)] bg-[var(--color-surface-weak)] px-1.5 py-0.5 font-mono text-[10.5px] font-semibold uppercase tracking-[0.08em] text-[var(--color-ink-soft)]">
            {inboxKindLabel(item.kind)}
          </span>
          <Link
            to={item.url}
            aria-describedby={reasonId}
            className="min-w-0 break-words font-medium text-[var(--color-ink)] underline decoration-[var(--color-line-strong)] underline-offset-2 hover:decoration-[var(--color-ink)]"
          >
            {item.label}
          </Link>
          <time
            dateTime={Number.isNaN(created.getTime()) ? undefined : created.toISOString()}
            title={Number.isNaN(created.getTime()) ? undefined : created.toLocaleString()}
            className="font-mono text-[11px] text-[var(--color-muted)]"
          >
            {formatInboxTime(item.created_at)}
          </time>
        </div>
        <p id={reasonId} className="text-[var(--color-ink-soft)]">
          {item.reason}
        </p>
        {item.kind === 'proposal' && item.artifact_title ? (
          <p className="font-mono text-[11.5px] text-[var(--color-muted)]">on {item.artifact_title}</p>
        ) : null}
        {item.kind === 'confirmation' && item.expires_at !== null ? (
          <p className="font-mono text-[11.5px] text-[var(--color-muted)]">
            expires {new Date(item.expires_at).toLocaleString()}
          </p>
        ) : null}
        {dismissError ? (
          <p
            className="rounded-[8px] border border-[var(--color-danger)] bg-[var(--color-danger-soft)] px-3 py-2 text-[14px] text-[var(--color-danger)]"
            role="alert"
            data-testid="inbox-dismiss-error"
          >
            {dismissError}{' '}
            <button
              type="button"
              onClick={() => void onDismiss(item)}
              disabled={dismissing}
              className="ml-2 rounded-[8px] border border-[var(--color-danger)] bg-[var(--color-surface)] px-3 py-1 text-[13px] font-medium text-[var(--color-danger)] hover:bg-[var(--color-surface-hover)] disabled:opacity-60"
            >
              Retry
            </button>
          </p>
        ) : null}
      </div>
      {isMention ? (
        <button
          type="button"
          data-testid="inbox-dismiss"
          data-touch-target
          disabled={dismissing}
          aria-busy={dismissing}
          aria-label={`Dismiss mention on ${item.label}`}
          title="Hide this mention from your inbox only; the comment stays."
          onClick={() => void onDismiss(item)}
          className="rounded-[8px] border border-[var(--color-line)] px-3 py-1.5 text-[14px] leading-[1.35] text-[var(--color-ink)] hover:bg-[var(--color-surface-hover)] disabled:opacity-60"
        >
          {dismissing ? 'Dismissing…' : 'Dismiss'}
        </button>
      ) : null}
      {/* The copy names this row's item exactly (its server-authored link); it is never offered for a
          confirmation, which has no comment or proposal to hand over. */}
      {handoff ? (
        <ReviewItemHandoff slug={handoff.slug} target={handoff.target} url={item.url} label={item.label} />
      ) : null}
    </li>
  );
});
