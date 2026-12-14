import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { slideAnchor, splitSlides, withSlideNotes } from '@curio/shared/slides';
import { CurioCollabProvider, type CollabStatus } from '../../lib/collab';
import { ANCHOR_EVENTS, deriveAnchor } from '../../lib/anchors';
import { MarkdownViewer, withMathPlaceholders } from '../viewers';
import { useSwipe } from '../../lib/touch';
import { useFollowPresenter } from '../../lib/follow';
import { CollaboratorChips, FollowBanner } from '../PresenceChips';
import { PresenceBadge, type CollabEditorProps } from './MarkdownCollabEditor';

/**
 * Marp/Reveal-style slide editor (ED-2, CM-6, WEB-3).
 *
 * The room's `Y.Text("content")` holds the Markdown deck; local edits are applied as a
 * character diff so concurrent typing merges instead of replacing the document. Speaker
 * notes live in HTML comments, and present mode is keyboard navigable with `#slide-N` links.
 */
export function SlidesCollabEditor({ slug, editable, user, onReadOnly, onAccessRevoked }: CollabEditorProps) {
  const [status, setStatus] = useState<CollabStatus>('connecting');
  const [participants, setParticipants] = useState(1);
  const [readOnly, setReadOnly] = useState(!editable);
  const [value, setValue] = useState('');
  const [index, setIndex] = useState(1);
  const [presenting, setPresenting] = useState(false);
  const containerRef = useRef<HTMLDivElement | null>(null);

  // Stable provider: callbacks live in a ref so the Y.Doc and socket are not recreated.
  const callbacks = useRef({ onReadOnly, onAccessRevoked });
  useEffect(() => {
    callbacks.current = { onReadOnly, onAccessRevoked };
  }, [onReadOnly, onAccessRevoked]);
  const provider = useMemo(
    () =>
      new CurioCollabProvider({
        slug,
        onStatus: setStatus,
        onReadOnly: (reason) => {
          setReadOnly(true);
          callbacks.current.onReadOnly?.(reason);
        },
        onAccessRevoked: () => callbacks.current.onAccessRevoked?.(),
      }),
    [slug],
  );
  const text = provider.doc.getText('content');

  useEffect(() => {
    provider.connect();
    const sync = (): void => setValue(text.toString());
    const updateParticipants = (): void => setParticipants(provider.participantCount());
    sync();
    updateParticipants();
    text.observe(sync);
    const unsubscribe = provider.onAwarenessChange(updateParticipants);
    return () => {
      text.unobserve(sync);
      unsubscribe();
      provider.destroy();
    };
  }, [provider, text]);

  // Deep link support: `#slide-3` opens that slide (CM-6), including anchor jumps (CO-2).
  useEffect(() => {
    const fromHash = (): void => {
      const match = window.location.hash.match(/^#slide-(\d+)$/);
      if (match) setIndex(Math.max(1, Number(match[1])));
    };
    const onGoto = (event: Event): void => {
      const detail = (event as CustomEvent<{ index?: number }>).detail;
      if (typeof detail?.index === 'number') setIndex(Math.max(1, detail.index));
    };
    fromHash();
    window.addEventListener('hashchange', fromHash);
    window.addEventListener(ANCHOR_EVENTS.gotoSlide, onGoto);
    return () => {
      window.removeEventListener('hashchange', fromHash);
      window.removeEventListener(ANCHOR_EVENTS.gotoSlide, onGoto);
    };
  }, []);

  // Expose the current slide for comment anchors.
  useEffect(() => {
    const anchor = deriveAnchor(null, { type: 'application/vnd.curio.slides', slideIndex: index });
    window.__curioSlideIndex = anchor && anchor.kind === 'slide' ? Number(anchor.index) : index;
  }, [index]);

  useEffect(() => {
    return () => {
      delete window.__curioSlideIndex;
    };
  }, []);

  const applyValue = useCallback(
    (next: string) => {
      if (readOnly) return;
      const current = text.toString();
      if (current === next) return;
      setValue(next);
      // Compute the minimal changed splice in O(N) via longest common prefix + suffix
      // instead of Myers char-diffing the entire deck on every keystroke.
      let prefix = 0;
      const minLen = Math.min(current.length, next.length);
      while (prefix < minLen && current.charCodeAt(prefix) === next.charCodeAt(prefix)) {
        prefix += 1;
      }
      let currentEnd = current.length;
      let nextEnd = next.length;
      while (
        currentEnd > prefix &&
        nextEnd > prefix &&
        current.charCodeAt(currentEnd - 1) === next.charCodeAt(nextEnd - 1)
      ) {
        currentEnd -= 1;
        nextEnd -= 1;
      }
      const deleteCount = currentEnd - prefix;
      const insertText = next.slice(prefix, nextEnd);
      provider.doc.transact(() => {
        if (deleteCount > 0) text.delete(prefix, deleteCount);
        if (insertText.length > 0) text.insert(prefix, insertText);
      }, 'local');
    },
    [provider.doc, readOnly, text],
  );

  const slides = useMemo(() => splitSlides(value), [value]);
  const current = slides.find((slide) => slide.index === index) ?? slides[0];

  const goRef = useRef<(next: number) => void>(() => undefined);

  const go = useCallback(
    (next: number) => {
      const clamped = Math.min(Math.max(next, 1), slides.length);
      setIndex(clamped);
      window.history.replaceState(window.history.state, '', slideAnchor(clamped));
    },
    [slides.length],
  );

  const swipe = useSwipe((direction) => go(index + direction));
  const follow = useFollowPresenter(provider, {
    status,
    user,
    publish: () => ({ kind: 'slides', slideIndex: index }),
    apply: (view) => {
      if (view.kind !== 'slides') return;
      goRef.current(view.slideIndex);
    },
    stopOn: 'pointer',
  });
  goRef.current = go;

  useEffect(() => {
    if (!presenting) return;
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'ArrowRight' || event.key === ' ' || event.key === 'PageDown') {
        event.preventDefault();
        go(index + 1);
      } else if (event.key === 'ArrowLeft' || event.key === 'PageUp') {
        event.preventDefault();
        go(index - 1);
      } else if (event.key === 'Escape') {
        setPresenting(false);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [presenting, index, go]);

  const editorPane = (
    <div className="flex min-h-0 flex-col">
      <div className="flex flex-wrap items-center gap-2 border-b border-[var(--color-line)] p-2 text-xs">
        <PresenceBadge status={status} participants={participants} readOnly={readOnly} />
        <CollaboratorChips peers={follow.peers} followingId={follow.following?.clientId ?? null} onFollow={follow.follow} />
        <span className="text-[var(--color-muted)]">{slides.length} slides</span>
        <button
          type="button"
          onClick={() => setPresenting(true)}
          className="ml-auto border border-[var(--color-line)] px-2 py-1"
        >
          Present
        </button>
      </div>
      <textarea
        aria-label="Slide deck Markdown"
        data-testid="slides-source"
        value={value}
        readOnly={readOnly}
        onChange={(event) => applyValue(event.target.value)}
        spellCheck={false}
        rows={18}
        className="w-full resize-y  bg-[var(--color-code-bg)] p-4 font-mono text-xs text-[var(--color-code-ink)] outline-none"
      />
    </div>
  );

  return (
    <div className="slides-editor space-y-3" ref={containerRef}>
      {follow.following ? <FollowBanner
          peerName={follow.following.name}
          onStop={follow.stop}
          view={(follow.following.view ?? null) as Record<string, unknown> | null}
        /> : null}
      <div className="grid gap-3 lg:grid-cols-2">
        <div className="overflow-hidden border border-[var(--color-line)] bg-[var(--color-surface)]">{editorPane}</div>
        <div className="overflow-hidden border border-[var(--color-line)] bg-[var(--color-surface)]">
          <div className="flex flex-wrap items-center gap-2 border-b border-[var(--color-line)] p-2 text-xs">
            <button
              type="button"
              onClick={() => go(index - 1)}
              disabled={index <= 1}
              className="border border-[var(--color-line)] px-2 py-1 disabled:opacity-50"
            >
              Prev
            </button>
            <span data-testid="slide-counter">
              Slide {index} / {slides.length}
            </span>
            <button
              type="button"
              onClick={() => go(index + 1)}
              disabled={index >= slides.length}
              className="border border-[var(--color-line)] px-2 py-1 disabled:opacity-50"
            >
              Next
            </button>
            <a className="ml-auto underline" href={slideAnchor(index)}>
              {slideAnchor(index)}
            </a>
          </div>
          <div {...swipe} data-testid="slide-preview" className="touch-swipe min-h-[16rem] p-4">
            <MarkdownViewer slide content={withMathPlaceholders(current?.markdown ?? '')} />
          </div>
          <div className="border-t border-[var(--color-line)] p-2 text-xs">
            <label className="block font-medium" htmlFor="slide-notes">
              Speaker notes
            </label>
            <textarea
              id="slide-notes"
              value={current?.notes ?? ''}
              readOnly={readOnly}
              onChange={(event) => applyValue(withSlideNotes(value, index, event.target.value))}
              rows={3}
              className="mt-1 w-full border border-[var(--color-line)] p-2"
            />
          </div>
        </div>
      </div>

      {presenting ? (
        <div className="fixed inset-0 z-50 flex flex-col bg-[var(--color-code-bg)] text-[var(--color-code-ink)]" role="dialog" aria-modal="true" data-testid="present-mode">
          <div className="flex items-center gap-2 p-3 text-xs">
            <span>
              Slide {index} / {slides.length}
            </span>
            <button
              type="button"
              onClick={() => setPresenting(false)}
              className="ml-auto border border-white/40 px-2 py-1"
            >
              Exit present mode
            </button>
          </div>
          <div {...swipe} className="touch-swipe print-surface mx-auto w-full max-w-4xl flex-1 overflow-auto bg-[var(--color-surface)] p-8 text-[var(--color-ink)]">
            <MarkdownViewer slide content={withMathPlaceholders(current?.markdown ?? '')} />
          </div>
          <div className="flex items-center justify-center gap-3 p-4 text-xs">
            <button type="button" aria-label="Previous slide" disabled={index <= 1} onClick={() => go(index - 1)} className="border border-white/40 px-3 py-1 disabled:opacity-50">
              ←
            </button>
            <button type="button" aria-label="Next slide" disabled={index >= slides.length} onClick={() => go(index + 1)} className="border border-white/40 px-3 py-1 disabled:opacity-50">
              →
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
