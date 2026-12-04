/**
 * Deep-linkable Markdown section anchors (CM-6).
 *
 * Heading ids are deterministic and slugified, so `/a/<slug>#usage` lands on the "Usage"
 * section. Static (sanitized HTML) views get ids by walking the rendered DOM; the
 * collaborative TipTap editor gets them as ProseMirror node decorations, which never
 * mutate the shared Yjs document. Unknown anchors fall back to the top of the document
 * with a non-blocking notice.
 */

import { useEffect, useRef, useState } from 'react';
import { Extension } from '@tiptap/react';
import { Plugin, PluginKey } from '@tiptap/pm/state';
import { Decoration, DecorationSet } from '@tiptap/pm/view';
import type { Node as ProseMirrorNode } from '@tiptap/pm/model';

/** Lowercase, punctuation dropped, whitespace collapsed to single dashes. */
export function slugifyHeading(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/[^\w\s-]/g, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
}

/** Assign deduplicated slug ids to every heading inside a rendered container. */
export function assignHeadingIds(container: HTMLElement): void {
  const seen = new Map<string, number>();
  for (const heading of Array.from(container.querySelectorAll<HTMLElement>('h1, h2, h3, h4, h5, h6'))) {
    const base = slugifyHeading(heading.textContent ?? '') || 'section';
    const count = seen.get(base) ?? 0;
    seen.set(base, count + 1);
    heading.id = count === 0 ? base : `${base}-${count + 1}`;
  }
}

function headingDecorations(doc: ProseMirrorNode): DecorationSet {
  const seen = new Map<string, number>();
  const decorations: Decoration[] = [];
  doc.descendants((node, pos) => {
    if (node.type.name !== 'heading') return;
    const base = slugifyHeading(node.textContent) || 'section';
    const count = seen.get(base) ?? 0;
    seen.set(base, count + 1);
    const id = count === 0 ? base : `${base}-${count + 1}`;
    decorations.push(Decoration.node(pos, pos + node.nodeSize, { id }));
  });
  return DecorationSet.create(doc, decorations);
}

/**
 * TipTap extension that gives collaborative Markdown headings the same ids as the static
 * viewer, without writing attributes into the shared document.
 */
export const HeadingAnchors = Extension.create({
  name: 'curioHeadingAnchors',
  addProseMirrorPlugins() {
    return [
      new Plugin({
        key: new PluginKey('curioHeadingAnchors'),
        props: {
          decorations: (state) => headingDecorations(state.doc),
        },
      }),
    ];
  },
});

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export interface AnchorJumpOptions {
  /** How many times to look for the target before declaring it missing. */
  attempts?: number;
  /** Delay between attempts (content can arrive after mount, e.g. over the collab socket). */
  retryDelayMs?: number;
  /** Re-run the jump whenever these values change (rendered HTML, editor instance, …). */
  deps: readonly unknown[];
}

/**
 * Scroll to `window.location.hash` inside `getContainer()` on mount and on `hashchange`.
 * Returns the anchor that could not be found (rendered as a non-blocking notice).
 */
export function useAnchorJump(
  getContainer: () => HTMLElement | null,
  options: AnchorJumpOptions,
): string | null {
  const { deps, attempts = 1, retryDelayMs = 250 } = options;
  const [missing, setMissing] = useState<string | null>(null);
  const containerGetter = useRef(getContainer);
  containerGetter.current = getContainer;

  useEffect(() => {
    let cancelled = false;
    let timer: number | null = null;
    let attemptsUsed = 0;

    const locate = (anchor: string): HTMLElement | null => {
      const container = containerGetter.current();
      if (!container) return null;
      return (
        Array.from(container.querySelectorAll<HTMLElement>('[id]')).find(
          (element) => element.id === anchor,
        ) ?? null
      );
    };

    const run = (): void => {
      if (cancelled) return;
      const raw = window.location.hash.replace(/^#/, '');
      if (raw.length === 0) {
        setMissing(null);
        return;
      }
      const anchor = safeDecode(raw);
      const target = locate(anchor);
      if (target) {
        setMissing(null);
        target.scrollIntoView({ block: 'start' });
        return;
      }
      attemptsUsed += 1;
      if (attemptsUsed < attempts) {
        timer = window.setTimeout(run, retryDelayMs);
        return;
      }
      // CM-6: unknown anchor falls back to the top with a non-blocking notice.
      setMissing(anchor);
      containerGetter.current()?.scrollIntoView({ block: 'start' });
    };

    const onHashChange = (): void => {
      if (timer !== null) window.clearTimeout(timer);
      timer = null;
      attemptsUsed = 0;
      run();
    };

    run();
    window.addEventListener('hashchange', onHashChange);
    return () => {
      cancelled = true;
      if (timer !== null) window.clearTimeout(timer);
      window.removeEventListener('hashchange', onHashChange);
    };
    // Callers pass the exact value deps the jump should react to.
  }, deps);

  return missing;
}

/** Non-blocking notice for a deep link that does not exist in this version (CM-6). */
export function AnchorNotice({ anchor }: { anchor: string }) {
  return (
    <p
      role="status"
      data-testid="anchor-notice"
      className="mb-4 border border-[var(--color-warning)] bg-[var(--color-warning-soft)] px-3 py-2 text-sm text-[var(--color-warning)]"
    >
      Anchor <code>#{anchor}</code> was not found in this version.
    </p>
  );
}
