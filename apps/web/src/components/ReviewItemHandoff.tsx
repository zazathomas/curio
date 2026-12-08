import { useEffect, useRef, useState } from 'react';
import { copyReviewItem } from '../lib/handoff';
import type { ReviewTarget } from '../lib/reviewTargets';

type CopyState =
  | { state: 'idle' }
  | { state: 'copying' }
  | { state: 'copied' }
  | { state: 'failed'; message: string };

/** How long the button reads "Copied" before returning to its resting label. */
const COPIED_RESET_MS = 2_000;

/**
 * "Copy for agent" for one exact review item (a comment thread or a proposal) — on inbox rows,
 * on each comments-rail thread, and on the proposals drawer's selected proposal.
 *
 * The click never reuses what the surface already shows: it fetches the item afresh through the
 * same permission-checked read the artifact page uses for `?comment=` / `?proposal=` links and
 * writes the handoff only once that read succeeded. An item that is missing or no longer
 * readable, a selection that moved on while the fetch was in flight, or a refused clipboard
 * copies nothing and says so; nothing stale or from another item ever takes its place.
 */
export function ReviewItemHandoff({
  slug,
  target,
  url,
  label = null,
  className,
}: {
  slug: string;
  target: ReviewTarget;
  /** Canonical link to the item (`?comment=<id>` / `?proposals=1&proposal=<id>`); the copy names it absolutely. */
  url: string;
  /** What the item is called, for the button's accessible name (the comment's artifact or the proposal title). */
  label?: string | null | undefined;
  className?: string | undefined;
}) {
  const [copy, setCopy] = useState<CopyState>({ state: 'idle' });
  const aliveRef = useRef(true);
  const resetTimerRef = useRef<number | null>(null);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      if (resetTimerRef.current !== null) window.clearTimeout(resetTimerRef.current);
    };
  }, []);

  const copyForAgent = async (): Promise<void> => {
    if (copy.state === 'copying') return;
    if (resetTimerRef.current !== null) window.clearTimeout(resetTimerRef.current);
    setCopy({ state: 'copying' });
    const result = await copyReviewItem({ slug, target, url, alive: () => aliveRef.current });
    if (!aliveRef.current) return;
    switch (result.outcome) {
      case 'copied':
        setCopy({ state: 'copied' });
        resetTimerRef.current = window.setTimeout(() => setCopy({ state: 'idle' }), COPIED_RESET_MS);
        return;
      case 'superseded':
        // A newer copy elsewhere in the page owns the clipboard now; this one steps back quietly.
        setCopy({ state: 'idle' });
        return;
      case 'clipboard_refused':
        setCopy({ state: 'failed', message: 'Your browser refused clipboard access; nothing was copied.' });
        return;
      case 'unavailable':
        setCopy({ state: 'failed', message: result.message ?? 'Could not copy this item.' });
        return;
    }
  };

  const busy = copy.state === 'copying';
  const text = busy ? 'Copying…' : copy.state === 'copied' ? 'Copied' : 'Copy for agent';
  return (
    <span className={`inline-flex flex-wrap items-center gap-1.5 ${className ?? ''}`}>
      <button
        type="button"
        onClick={() => void copyForAgent()}
        disabled={busy}
        aria-label={label ? `Copy ${label} for an agent` : 'Copy for agent'}
        title="Copy a handoff for your agent: this item's id, its link, the exact version it refers to, and its content as untrusted data."
        data-testid="review-item-handoff"
        data-kind={target.kind}
        data-target-id={target.id}
        data-state={copy.state}
        data-touch-target
        className="border border-[var(--color-line)] px-2 py-1 font-mono text-[11px] text-[var(--color-ink)] hover:bg-[var(--color-surface-hover)] disabled:opacity-60"
      >
        {text}
      </button>
      <span role="status" aria-live="polite" className="sr-only">
        {copy.state === 'copying' ? 'Copying handoff…' : copy.state === 'copied' ? 'Handoff copied.' : ''}
      </span>
      {copy.state === 'failed' ? (
        <span
          role="alert"
          data-testid="review-item-handoff-error"
          className="text-[11px] text-[var(--color-danger)]"
        >
          {copy.message}
        </span>
      ) : null}
    </span>
  );
}
