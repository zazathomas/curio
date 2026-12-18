/**
 * Floating inline comment popover anchored beside a drawn region box.
 *
 * Shares `@mention` autocomplete and connected-agent notices with `CommentRail` and submits
 * directly to `POST /api/v1/artifacts/:slug/comments` with a `region` anchor.
 */

import { useId, useLayoutEffect, useRef, useState } from 'react';
import { Send, X } from 'lucide-react';
import type { RegionAnchor } from '@curio/shared/schemas';
import { api, ApiError, type CommentAnchorView } from '../lib/api';
import { describeAnchor } from '../lib/anchors';
import { offlineAgentNotice, useMentionAutocomplete } from '../lib/commentMentions';
import type { PixelRect } from '../lib/regionAdapters';

export interface InlineRegionComposerProps {
  slug: string;
  anchor: RegionAnchor;
  /** Viewport-relative bounding box of the drawn selection (CSS pixels). */
  anchorViewportRect: PixelRect;
  onPosted: (commentId: string) => void;
  onCancel: () => void;
}

const POPOVER_FALLBACK_WIDTH = 320;
const POPOVER_FALLBACK_HEIGHT = 210;
const VIEWPORT_MARGIN = 12;
const BOX_GAP = 10;

export function computePopoverPosition(
  anchorRect: PixelRect,
  popoverSize: { width: number; height: number },
  viewport: { width: number; height: number },
): { left: number; top: number } {
  const pw = Math.min(popoverSize.width || POPOVER_FALLBACK_WIDTH, Math.max(200, viewport.width - VIEWPORT_MARGIN * 2));
  const ph = popoverSize.height || POPOVER_FALLBACK_HEIGHT;
  const maxLeft = Math.max(VIEWPORT_MARGIN, viewport.width - pw - VIEWPORT_MARGIN);
  const maxTop = Math.max(VIEWPORT_MARGIN, viewport.height - ph - VIEWPORT_MARGIN);

  // Prefer below the box; flip above if below overflows; otherwise clamp beside it.
  const belowTop = anchorRect.y + anchorRect.height + BOX_GAP;
  const aboveTop = anchorRect.y - ph - BOX_GAP;
  let top: number;
  let left = anchorRect.x;

  if (belowTop + ph <= viewport.height - VIEWPORT_MARGIN) {
    top = belowTop;
  } else if (aboveTop >= VIEWPORT_MARGIN) {
    top = aboveTop;
  } else {
    // Tall selection: try placing to the right or left of the box.
    top = Math.min(maxTop, Math.max(VIEWPORT_MARGIN, anchorRect.y));
    const rightLeft = anchorRect.x + anchorRect.width + BOX_GAP;
    const leftSide = anchorRect.x - pw - BOX_GAP;
    if (rightLeft + pw <= viewport.width - VIEWPORT_MARGIN) {
      left = rightLeft;
    } else if (leftSide >= VIEWPORT_MARGIN) {
      left = leftSide;
    }
  }

  return {
    left: Math.round(Math.min(maxLeft, Math.max(VIEWPORT_MARGIN, left))),
    top: Math.round(Math.min(maxTop, Math.max(VIEWPORT_MARGIN, top))),
  };
}

export function InlineRegionComposer({
  slug,
  anchor,
  anchorViewportRect,
  onPosted,
  onCancel,
}: InlineRegionComposerProps) {
  const inputId = useId();
  const errorId = useId();
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const [body, setBody] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [position, setPosition] = useState<{ left: number; top: number }>(() =>
    computePopoverPosition(
      anchorViewportRect,
      { width: POPOVER_FALLBACK_WIDTH, height: POPOVER_FALLBACK_HEIGHT },
      { width: window.innerWidth, height: window.innerHeight },
    ),
  );

  const {
    mention,
    mentionIndex,
    setMention,
    setMentionIndex,
    candidates,
    agents,
    syncMention,
    insertMention,
  } = useMentionAutocomplete(slug, textareaRef);

  const agentNotice = offlineAgentNotice(body, agents);
  const anchorSummary = describeAnchor(anchor as CommentAnchorView);

  useLayoutEffect(() => {
    const el = dialogRef.current;
    if (!el) return;
    const measure = (): void => {
      const rect = el.getBoundingClientRect();
      const next = computePopoverPosition(
        anchorViewportRect,
        { width: rect.width || POPOVER_FALLBACK_WIDTH, height: rect.height || POPOVER_FALLBACK_HEIGHT },
        { width: window.innerWidth, height: window.innerHeight },
      );
      setPosition((prev) => (prev.left === next.left && prev.top === next.top ? prev : next));
    };
    measure();
    window.addEventListener('resize', measure, { passive: true });
    return () => window.removeEventListener('resize', measure);
  }, [anchorViewportRect, agentNotice, error, mention, candidates.length]);

  useLayoutEffect(() => {
    textareaRef.current?.focus();
  }, []);

  const submit = async (sendToAgent = false): Promise<void> => {
    const trimmed = body.trim();
    if (trimmed.length === 0 || busy) return;
    setBusy(true);
    setError(null);
    try {
      const result = await api.addComment(slug, trimmed, undefined, {
        anchor: anchor as CommentAnchorView,
        ...(sendToAgent ? { send_to_agent: true } : {}),
      });
      onPosted(result.comment.id);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not post the comment.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      ref={dialogRef}
      role="dialog"
      aria-label="Comment on selected region"
      data-testid="region-inline-composer"
      data-region-overlay="true"
      className="region-composer curio-overlay-shadow"
      style={{ left: position.left, top: position.top }}
      onPointerDown={(event) => event.stopPropagation()}
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          event.stopPropagation();
          if (mention) {
            event.preventDefault();
            setMention(null);
            return;
          }
          event.preventDefault();
          onCancel();
        }
      }}
    >
      <div className="region-composer__head">
        <span className="region-composer__anchor" data-testid="region-composer-anchor" title={anchorSummary}>
          ↳ {anchorSummary}
        </span>
        <button
          type="button"
          onClick={onCancel}
          aria-label="Cancel region comment"
          className="region-composer__close"
          data-testid="region-composer-cancel-x"
        >
          <X aria-hidden="true" />
        </button>
      </div>

      <form
        className="region-composer__form"
        onSubmit={(event) => {
          event.preventDefault();
          void submit(false);
        }}
      >
        <label htmlFor={inputId} className="sr-only">
          Comment on selected area
        </label>
        <div className="relative">
          <textarea
            id={inputId}
            ref={textareaRef}
            value={body}
            rows={3}
            placeholder="Add a comment on this area… (@mention teammates or agents)"
            aria-autocomplete="list"
            aria-expanded={mention !== null && candidates.length > 0}
            aria-invalid={error !== null ? true : undefined}
            aria-describedby={error !== null ? errorId : undefined}
            data-testid="region-composer-input"
            className="comment-input region-composer__input"
            onChange={(event) => {
              setBody(event.target.value);
              syncMention(event.target.value, event.target.selectionStart ?? event.target.value.length);
            }}
            onKeyDown={(event) => {
              if (mention && candidates.length > 0) {
                if (event.key === 'ArrowDown') {
                  event.preventDefault();
                  setMentionIndex((current) => (current + 1) % candidates.length);
                  return;
                }
                if (event.key === 'ArrowUp') {
                  event.preventDefault();
                  setMentionIndex((current) => (current - 1 + candidates.length) % candidates.length);
                  return;
                }
                if (event.key === 'Enter' || event.key === 'Tab') {
                  event.preventDefault();
                  const candidate = candidates[mentionIndex];
                  if (candidate) insertMention(candidate, body, setBody);
                  return;
                }
              }
              if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
                event.preventDefault();
                void submit(false);
              }
            }}
          />
          {mention && candidates.length > 0 ? (
            <ul
              role="listbox"
              aria-label="Mention a teammate, group, or agent"
              data-testid="region-mention-popover"
              className="curio-overlay-shadow absolute left-0 top-full z-30 mt-1 max-h-44 w-full overflow-auto border border-[var(--color-line-strong)] bg-[var(--color-surface)] p-1 text-sm"
            >
              {candidates.map((candidate, index) => (
                <li key={`${candidate.kind}:${candidate.value}`}>
                  <button
                    type="button"
                    role="option"
                    aria-selected={index === mentionIndex}
                    data-touch-target
                    onMouseDown={(event) => {
                      event.preventDefault();
                      insertMention(candidate, body, setBody);
                    }}
                    className={`flex w-full items-center gap-2 px-2 py-1 text-left ${
                      index === mentionIndex ? 'bg-[var(--color-surface-hover)]' : ''
                    }`}
                  >
                    <span
                      className={`border px-1.5 py-0.5 font-mono text-[10px] uppercase tracking-wide ${
                        candidate.kind === 'agent'
                          ? 'border-[var(--color-info)] bg-[var(--color-info-soft)] text-[var(--color-info)]'
                          : 'border-[var(--color-line)] text-[var(--color-muted)]'
                      }`}
                    >
                      {candidate.kind === 'agent' ? (candidate.online ? 'agent · on' : 'agent') : candidate.kind}
                    </span>
                    <span className="min-w-0 flex-1 truncate">{candidate.value}</span>
                  </button>
                </li>
              ))}
            </ul>
          ) : null}
        </div>

        {agentNotice ? (
          <p className="comment-agent-notice" data-testid="region-offline-agent-notice">
            {agentNotice}
          </p>
        ) : null}

        {error ? (
          <p id={errorId} role="alert" className="region-composer__error" data-testid="region-composer-error">
            {error}
          </p>
        ) : null}

        <div className="region-composer__actions">
          <button
            type="submit"
            disabled={busy || body.trim().length === 0}
            className="btn btn-primary"
            data-testid="region-composer-submit"
          >
            <Send aria-hidden="true" />
            {busy ? 'Posting…' : 'Post'}
          </button>
          <button
            type="button"
            disabled={busy || body.trim().length === 0}
            onClick={() => void submit(true)}
            className="btn btn-soft"
            data-testid="region-composer-send-to-agent"
          >
            Send to agent
          </button>
          <button
            type="button"
            onClick={onCancel}
            disabled={busy}
            className="btn btn-ghost ml-auto"
            data-testid="region-composer-cancel"
          >
            Cancel
          </button>
        </div>
      </form>
    </div>
  );
}
