/**
 * Sticky document outline for Markdown artifacts (M26).
 *
 * `h1`–`h3` headings are read from the rendered editor/viewer container (they already carry
 * deterministic slug ids from `headingAnchors`). Desktop (`xl+`) gets a quiet sticky monospace
 * rail; tablet and mobile get an `Outline` button that opens the same list in a sharp panel.
 * The active section is tracked with an IntersectionObserver.
 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { smoothScrollBehavior } from '../lib/follow';

export interface OutlineHeading {
  id: string;
  text: string;
  level: number;
}

export interface DocumentOutlineProps {
  /** Live DOM container to read headings from (editor or viewer root). */
  getContainer: () => HTMLElement | null;
  /** Re-scan when these change (editor instance, rendered HTML, editor status…). */
  deps: readonly unknown[];
}

/** Read `h1`–`h3` headings that already have ids; ignores empty text. */
export function readHeadings(container: HTMLElement | null): OutlineHeading[] {
  if (!container) return [];
  return Array.from(container.querySelectorAll<HTMLElement>('h1, h2, h3'))
    .map((heading) => ({
      id: heading.id,
      text: (heading.textContent ?? '').trim(),
      level: Number(heading.tagName.slice(1)),
    }))
    .filter((heading) => heading.id.length > 0 && heading.text.length > 0);
}

/** Scroll an element into view (smooth unless the user prefers reduced motion). */
export function jumpToHeading(id: string): boolean {
  const target = document.getElementById(id);
  if (!target) return false;
  target.scrollIntoView({ block: 'start', behavior: smoothScrollBehavior() });
  return true;
}

export function DocumentOutline({ getContainer, deps }: DocumentOutlineProps) {
  const [headings, setHeadings] = useState<OutlineHeading[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [open, setOpen] = useState(false);

  const rescan = useCallback(() => {
    const next = readHeadings(getContainer());
    setHeadings((prev) => {
      if (
        prev.length === next.length &&
        prev.every(
          (item, index) =>
            item.id === next[index]?.id &&
            item.text === next[index]?.text &&
            item.level === next[index]?.level,
        )
      ) {
        return prev;
      }
      return next;
    });
    // Callers re-run this whenever the document changes.
  }, deps);

  useEffect(() => {
    rescan();
  }, [rescan]);

  // Headings arrive asynchronously (socket sync, decoration pass), so watch the container
  // for subtree/attribute changes instead of trusting a single mount-time scan.
  useEffect(() => {
    const container = getContainer();
    if (!container) return;
    let timer: number | null = null;
    const observer = new MutationObserver(() => {
      if (timer !== null) return;
      timer = window.setTimeout(() => {
        timer = null;
        rescan();
      }, 60);
    });
    observer.observe(container, { childList: true, subtree: true, attributes: true, attributeFilter: ['id'] });
    return () => {
      observer.disconnect();
      if (timer !== null) window.clearTimeout(timer);
    };
  }, [getContainer, rescan]);

  useEffect(() => {
    const container = getContainer();
    if (!container || headings.length === 0) return;
    const elements = headings
      .map((heading) => container.querySelector<HTMLElement>(`[id="${CSS.escape(heading.id)}"]`))
      .filter((element): element is HTMLElement => element !== null);
    if (elements.length === 0) return;
    const observer = new IntersectionObserver(
      (records) => {
        const visible = records
          .filter((record) => record.isIntersecting)
          .sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top)[0];
        if (visible?.target.id) setActiveId(visible.target.id);
      },
      { rootMargin: '0px 0px -70% 0px', threshold: [0, 1] },
    );
    for (const element of elements) observer.observe(element);
    return () => observer.disconnect();
  }, [getContainer, headings]);

  const items = useMemo(
    () =>
      headings.map((heading) => (
        <li key={heading.id}>
          <button
            type="button"
            onClick={() => {
              jumpToHeading(heading.id);
              setOpen(false);
            }}
            aria-current={activeId === heading.id ? 'true' : undefined}
            data-testid="outline-entry"
            data-touch-target
            className={`block w-full truncate border-l-2 py-1.5 pl-2 text-left font-mono text-[11px] leading-5 ${
              activeId === heading.id
                ? 'border-l-[var(--color-ink)] text-[var(--color-ink)]'
                : 'border-l-[var(--color-line)] text-[var(--color-muted)] hover:text-[var(--color-ink)]'
            } ${heading.level === 1 ? '' : heading.level === 2 ? 'pl-4' : 'pl-6'}`}
            title={heading.text}
          >
            {heading.text}
          </button>
        </li>
      )),
    [headings, activeId],
  );

  if (headings.length === 0) return null;

  return (
    <>
      {/* Desktop: quiet sticky rail. */}
      <aside
        aria-label="Document outline"
        data-testid="document-outline"
        className="sticky top-4 hidden max-h-[70vh] overflow-y-auto border border-[var(--color-line)] bg-[var(--color-surface)] p-2 xl:block"
      >
        <p className="mb-1 font-mono text-[10px] uppercase tracking-[0.12em] text-[var(--color-muted)]">Outline</p>
        <ul className="space-y-0.5">{items}</ul>
      </aside>

      {/* Tablet/mobile: a drawer button with the same list. */}
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="border border-[var(--color-line)] px-2 py-1 font-mono text-[11px] uppercase tracking-[0.08em] xl:hidden"
        data-testid="outline-open"
        data-touch-target
        aria-expanded={open}
      >
        Outline
      </button>
      <Dialog.Root open={open} onOpenChange={setOpen}>
        <Dialog.Portal>
          <Dialog.Overlay className="fixed inset-0 z-40 bg-black/40 xl:hidden" />
          <Dialog.Content
            aria-describedby={undefined}
            data-testid="outline-panel"
            className="curio-overlay-shadow fixed inset-x-0 bottom-0 z-50 max-h-[70vh] overflow-y-auto border-t border-[var(--color-line-strong)] bg-[var(--color-surface)] p-3 outline-none xl:hidden"
          >
            <div className="mb-2 flex items-center">
              <Dialog.Title className="font-mono text-[11px] uppercase tracking-[0.12em] text-[var(--color-muted)]">
                Outline
              </Dialog.Title>
              <Dialog.Close asChild>
                <button
                  type="button"
                  className="ml-auto border border-[var(--color-line)] px-2 py-1 font-mono text-[10px] uppercase tracking-[0.08em]"
                  data-testid="outline-close"
                  data-touch-target
                >
                  Close
                </button>
              </Dialog.Close>
            </div>
            <ul className="space-y-1">{items}</ul>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
    </>
  );
}
