import { useEffect, useMemo, useState } from 'react';
import { api, ApiError } from '../lib/api';
import {
  SLIDE_THUMBNAIL_PAGE,
  alignSlides,
  groupSlideChanges,
  parseSlideComparison,
  planSlideRows,
  slideChangeLabel,
  slideThumbnailLabel,
  type SlideChange,
  type SlideComparison,
} from '../lib/slideComparison';
import { SlideThumbnail } from './viewers/SlideThumbnail';

/**
 * Slide-by-slide review of one slides proposal: the base version's deck against the staged deck,
 * aligned around unchanged slides so an insertion or a removal never shifts the rest of the deck.
 * Each change shows labelled before/after thumbnails; runs of unchanged slides start collapsed;
 * the source diff stays available next to it in the drawer.
 *
 * The payloads come from the exact immutable versions through the permission-checked slide-diff
 * read. The drawer mounts one instance per selected proposal (`key={proposal.id}`), and the read
 * is cancelled on unmount or when the proposal changes, so a late response for a proposal the
 * reviewer already left never renders. Thumbnails are parsed and attached only up to a budget
 * and "Show more" adds a page at a time, bounding the DOM however long the deck is.
 */
export function SlideProposalDiff({ slug, proposalId, onAvailability, additions, deletions }: {
  slug: string;
  proposalId: string;
  onAvailability: (value: 'loading' | 'ready' | 'failed') => void;
  /** Exact source additions/deletions, kept visible outside the supporting Details disclosure. */
  additions?: number | undefined;
  deletions?: number | undefined;
}) {
  const [comparison, setComparison] = useState<SlideComparison | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<ReadonlySet<number>>(() => new Set());
  const [budget, setBudget] = useState(SLIDE_THUMBNAIL_PAGE);

  useEffect(() => {
    let cancelled = false;
    setComparison(null);
    setError(null);
    api.proposalSlideDiff(slug, proposalId)
      .then((payload) => {
        if (cancelled) return;
        const parsed = parseSlideComparison(payload);
        if (!parsed) {
          setError('The slide comparison could not be read.');
          return;
        }
        setComparison(parsed);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setError(err instanceof ApiError || err instanceof Error ? err.message : 'Could not load the slide comparison.');
      });
    return () => {
      cancelled = true;
    };
  }, [slug, proposalId]);

  useEffect(() => {
    onAvailability(error || comparison?.status === 'unavailable' ? 'failed' : comparison ? 'ready' : 'loading');
  }, [comparison, error, onAvailability]);

  const rows = useMemo(
    () =>
      comparison?.status === 'ok'
        ? groupSlideChanges(alignSlides(comparison.base.slides, comparison.staged.slides))
        : [],
    [comparison],
  );
  const plan = useMemo(() => planSlideRows(rows, budget, expanded), [rows, budget, expanded]);

  // Only the Markdown of thumbnails that may render now is parsed, each distinct slide once.
  const markdowns = useMemo(
    () =>
      plan.rows.flatMap((planned) => {
        if (planned.row.kind === 'change') return thumbnailsOf(planned.row.change);
        return planned.row.slides.slice(0, planned.thumbnails).map((pair) => pair.staged.markdown);
      }),
    [plan],
  );
  const { html } = useSlideHtml(markdowns);

  if (error) {
    return (
      <p
        role="status"
        data-testid="slide-comparison-unavailable"
        className="border border-[var(--color-warning)] bg-[var(--color-warning-soft)] px-3 py-2 text-sm text-[var(--color-warning)]"
      >
        {error}
      </p>
    );
  }
  if (!comparison) {
    return <p className="text-sm text-[var(--color-muted)]">Loading slide comparison…</p>;
  }
  if (comparison.status === 'unavailable') {
    return (
      <p
        role="status"
        data-testid="slide-comparison-unavailable"
        className="border border-[var(--color-warning)] bg-[var(--color-warning-soft)] px-3 py-2 text-sm text-[var(--color-warning)]"
      >
        {comparison.message}
      </p>
    );
  }

  const baseVersion = comparison.from.version;
  const tally = { changed: 0, added: 0, removed: 0 };
  for (const row of rows) {
    if (row.kind === 'change') tally[row.change.kind as keyof typeof tally] += 1;
  }
  const undeclared = (side: 'base' | 'staged'): string => {
    const deck = comparison[side];
    return `${deck.slides.length} of ${deck.count} ${side === 'base' ? 'base' : 'proposed'} slides`;
  };

  return (
    <section className="space-y-2 border border-[var(--color-line)] p-3" aria-label="Slide changes" data-testid="slide-comparison">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 font-mono text-[11px] uppercase tracking-[0.12em] text-[var(--color-muted)]">
        <span>
          Slides · base v{baseVersion} → proposal
        </span>
        <span>
          {tally.changed} edited · {tally.added} added · {tally.removed} removed
        </span>
        {additions !== undefined && deletions !== undefined ? (
          <span className="rs-compare-counts" data-testid="proposal-slide-source-counts">
            +{additions} −{deletions}
          </span>
        ) : null}
      </div>
      {comparison.base.truncated || comparison.staged.truncated ? (
        <p
          role="status"
          data-testid="slide-comparison-truncated"
          className="border border-[var(--color-warning)] bg-[var(--color-warning-soft)] px-2 py-1 text-xs text-[var(--color-warning)]"
        >
          The comparison is limited to the first{' '}
          {comparison.base.truncated ? undeclared('base') : `${comparison.base.count} base slides`} and the first{' '}
          {comparison.staged.truncated ? undeclared('staged') : `${comparison.staged.count} proposed slides`}; later
          slides are not compared.
        </p>
      ) : null}

      <ol className="space-y-3" data-testid="slide-comparison-rows">
        {plan.rows.map((planned, index) => {
          if (planned.row.kind === 'unchanged-run') {
            const { slides } = planned.row;
            const first = slides[0];
            const last = slides[slides.length - 1];
            const isOpen = expanded.has(index);
            return (
              <li key={`unchanged-${first?.base.index ?? index}`}>
                <details
                  className="curio-toggle my-0"
                  data-testid="slide-unchanged-run"
                  data-count={slides.length}
                  data-open={isOpen ? 'true' : 'false'}
                  open={isOpen}
                  onToggle={(event) => {
                    const open = event.currentTarget.open;
                    setExpanded((current) => {
                      const next = new Set(current);
                      if (open) next.add(index);
                      else next.delete(index);
                      return next;
                    });
                  }}
                >
                  <summary className="curio-toggle-summary">
                    {slides.length} unchanged {slides.length === 1 ? 'slide' : 'slides'}
                    {first && last && first.base.index !== last.base.index
                      ? ` · slides ${first.base.index}–${last.base.index}`
                      : first
                        ? ` · slide ${first.base.index}`
                        : ''}
                  </summary>
                  {isOpen ? (
                    <ol className="grid grid-cols-2 gap-2 py-2">
                      {slides.slice(0, planned.thumbnails).map((pair) => (
                        <li key={`unchanged-${pair.staged.index}`} className="space-y-1">
                          <p className="font-mono text-[11px] text-[var(--color-muted)]">
                            {slideThumbnailLabel('staged', pair.staged, baseVersion)} · unchanged
                          </p>
                          <SlideThumbnail
                            html={html(pair.staged.markdown)}
                            label={`Slide ${pair.staged.index}, unchanged`}
                            side="staged"
                            slideIndex={pair.staged.index}
                          />
                        </li>
                      ))}
                    </ol>
                  ) : null}
                </details>
              </li>
            );
          }
          const change: SlideChange = planned.row.change;
          // An added slide has no base copy and a removed slide no proposed copy; every other side renders.
          const before = change.kind === 'added' ? null : change.base;
          const after = change.kind === 'removed' ? null : change.staged;
          return (
            <li key={`change-${index}`} className="space-y-1" data-testid="slide-change-row" data-kind={change.kind}>
              <p className="font-mono text-xs text-[var(--color-ink)]">{slideChangeLabel(change)}</p>
              <div className="grid grid-cols-2 gap-2">
                <div className="space-y-1">
                  <p className="font-mono text-[11px] uppercase tracking-[0.08em] text-[var(--color-muted)]">
                    {slideThumbnailLabel('base', before, baseVersion)}
                  </p>
                  <SlideThumbnail
                    html={before ? html(before.markdown) : null}
                    label={slideThumbnailLabel('base', before, baseVersion)}
                    side="base"
                    slideIndex={before?.index ?? null}
                    empty={before === null}
                  />
                </div>
                <div className="space-y-1">
                  <p className="font-mono text-[11px] uppercase tracking-[0.08em] text-[var(--color-muted)]">
                    {slideThumbnailLabel('staged', after, baseVersion)}
                  </p>
                  <SlideThumbnail
                    html={after ? html(after.markdown) : null}
                    label={slideThumbnailLabel('staged', after, baseVersion)}
                    side="staged"
                    slideIndex={after?.index ?? null}
                    empty={after === null}
                  />
                </div>
              </div>
            </li>
          );
        })}
      </ol>
      {plan.deferred > 0 ? (
        <button
          type="button"
          onClick={() => setBudget((current) => current + SLIDE_THUMBNAIL_PAGE)}
          className="border border-[var(--color-line)] px-2 py-1 font-mono text-[11px] uppercase tracking-[0.08em] hover:bg-[var(--color-surface-hover)]"
          data-testid="slide-comparison-more"
          data-touch-target
        >
          Show more slide thumbnails ({plan.deferred} remaining)
        </button>
      ) : null}
    </section>
  );
}

function thumbnailsOf(change: SlideChange): string[] {
  if (change.kind === 'unchanged') return [change.staged.markdown];
  if (change.kind === 'added') return [change.staged.markdown];
  if (change.kind === 'removed') return [change.base.markdown];
  return [change.base.markdown, change.staged.markdown];
}

/** Parse the given Markdown with `marked` once it loads; a slide renders once its HTML is ready. */
function useSlideHtml(markdowns: readonly string[]): { html: (markdown: string) => string | null } {
  const [parsed, setParsed] = useState<ReadonlyMap<string, string>>(() => new Map());
  const unique = useMemo(() => Array.from(new Set(markdowns)), [markdowns]);
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const { marked } = await import('marked');
      const next = new Map<string, string>();
      for (const markdown of unique) {
        if (cancelled) return;
        next.set(markdown, marked.parse(markdown, { gfm: true, async: false, breaks: false }) as string);
      }
      if (!cancelled) setParsed(next);
    })();
    return () => {
      cancelled = true;
    };
  }, [unique]);
  return { html: (markdown) => parsed.get(markdown) ?? null };
}
