/**
 * Floating selection toolbar for the Markdown editor (M26).
 *
 * Appears above a non-empty text selection with `B`, `I`, `Code`, `Strike`, `Link`,
 * `Comment`, and `Ask agent`. The last two wire straight into the existing anchored-comment
 * and pending-edit-request flows so a reviewer never leaves the document.
 */

import { useEffect, useRef, useState } from 'react';
import type { Editor } from '@tiptap/react';
import { api, ApiError, type CommentAnchorView } from '../../lib/api';

export interface SelectionToolbarProps {
  slug: string;
  editor: Editor | null;
  /** Anchor for the current selection (derived by the editor from its DOM). */
  getAnchor: () => CommentAnchorView | null;
  onPosted?: (() => void) | undefined;
}

interface Position {
  left: number;
  top: number;
}

export function SelectionToolbar({ slug, editor, getAnchor, onPosted }: SelectionToolbarProps) {
  const [position, setPosition] = useState<Position | null>(null);
  const [mode, setMode] = useState<'idle' | 'comment' | 'agent' | 'link'>('idle');
  const [value, setValue] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const barRef = useRef<HTMLDivElement | null>(null);
  // Captured when the composer opens: focusing the input collapses the DOM selection.
  const anchorRef = useRef<CommentAnchorView | null>(null);

  useEffect(() => {
    if (!editor) return;
    let rafId: number | null = null;
    const measure = (): void => {
      rafId = null;
      const selection = window.getSelection();
      if (!selection || selection.isCollapsed || selection.rangeCount === 0) {
        if (mode === 'idle') setPosition((prev) => (prev === null ? prev : null));
        return;
      }
      const anchorNode = selection.anchorNode;
      if (!anchorNode || !editor.view.dom.contains(anchorNode)) {
        setPosition((prev) => (prev === null ? prev : null));
        return;
      }
      const rect = selection.getRangeAt(0).getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) {
        setPosition((prev) => (prev === null ? prev : null));
        return;
      }
      const nextLeft = Math.round(Math.max(8, rect.left + rect.width / 2));
      const nextTop = Math.round(Math.max(8, rect.top - 44));
      setPosition((prev) => (prev && prev.left === nextLeft && prev.top === nextTop ? prev : { left: nextLeft, top: nextTop }));
    };
    const update = (): void => {
      if (rafId !== null) return;
      rafId = window.requestAnimationFrame(measure);
    };
    document.addEventListener('selectionchange', update);
    return () => {
      document.removeEventListener('selectionchange', update);
      if (rafId !== null) window.cancelAnimationFrame(rafId);
    };
  }, [editor, mode]);

  const close = (): void => {
    setMode('idle');
    setValue('');
    setError(null);
    setPosition(null);
  };

  const post = async (): Promise<void> => {
    const anchor = anchorRef.current ?? getAnchor();
    if (!anchor) {
      setError('Select some text first.');
      return;
    }
    const text = value.trim();
    if (text.length === 0) {
      setError(mode === 'agent' ? 'Describe the change you want.' : 'Write a comment first.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      if (mode === 'agent') {
        await api.createPendingEdit(slug, {
          anchor,
          excerpt: typeof anchor.quote === 'string' && anchor.quote.length > 0 ? anchor.quote : 'selection',
          instruction: text,
        });
        setNotice('Edit request queued for the next agent.');
      } else {
        await api.addComment(slug, text, undefined, { anchor });
        setNotice('Comment posted on this selection.');
      }
      onPosted?.();
      close();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not save that.');
    } finally {
      setBusy(false);
    }
  };

  const applyLink = (): void => {
    const url = value.trim();
    if (!editor || url.length === 0) {
      setError('Paste a URL first.');
      return;
    }
    editor.chain().focus().extendMarkRange('link').setLink({ href: url }).run();
    close();
  };

  if (!position) {
    return notice ? (
      <p className="mt-1 text-xs text-[var(--color-muted)]" role="status">
        {notice}
      </p>
    ) : null;
  }

  const button = (label: string, action: () => void, pressed = false): React.ReactElement => (
    <button
      type="button"
      // Preserve the selection on pointer down, activate only on a completed tap or keyboard click.
      onMouseDown={(event) => event.preventDefault()}
      onClick={action}
      aria-pressed={pressed}
      data-touch-target
      className={`h-8 min-w-8 border px-1.5 font-mono text-xs ${
        pressed
          ? 'border-[var(--color-ink)] bg-[var(--color-ink)] text-[var(--color-ink-inverted)]'
          : 'border-[var(--color-line)] bg-[var(--color-surface)] text-[var(--color-ink)] hover:bg-[var(--color-surface-hover)]'
      }`}
    >
      {label}
    </button>
  );

  return (
    <div
      ref={barRef}
      role="toolbar"
      aria-label="Selection actions"
      data-testid="selection-toolbar"
      className="curio-overlay-shadow fixed z-50 -translate-x-1/2 border border-[var(--color-line-strong)] bg-[var(--color-surface)] p-1"
      style={{ left: position.left, top: position.top }}
    >
      {mode === 'idle' ? (
        <div className="flex items-center gap-1">
          {button('B', () => editor?.chain().focus().toggleBold().run(), editor?.isActive('bold') ?? false)}
          {button('I', () => editor?.chain().focus().toggleItalic().run(), editor?.isActive('italic') ?? false)}
          {button('Code', () => editor?.chain().focus().toggleCode().run(), editor?.isActive('code') ?? false)}
          {button('Strike', () => editor?.chain().focus().toggleStrike().run(), editor?.isActive('strike') ?? false)}
          {button('Link', () => setMode('link'))}
          {button('Comment', () => {
            anchorRef.current = getAnchor();
            setMode('comment');
          })}
          {button('Ask agent', () => {
            anchorRef.current = getAnchor();
            setMode('agent');
          })}
        </div>
      ) : (
        <form
          className="flex flex-wrap items-center gap-1"
          onSubmit={(event) => {
            event.preventDefault();
            if (mode === 'link') applyLink();
            else void post();
          }}
        >
          <label className="sr-only" htmlFor="selection-toolbar-input">
            {mode === 'agent' ? 'What should the agent change?' : mode === 'link' ? 'Link URL' : 'Comment'}
          </label>
          <input
            id="selection-toolbar-input"
            autoFocus
            value={value}
            onChange={(event) => setValue(event.target.value)}
            placeholder={
              mode === 'agent'
                ? 'What should the agent change?'
                : mode === 'link'
                  ? 'https://example.com'
                  : 'Comment on this selection…'
            }
            className="curio-control-sm w-56 border border-[var(--color-line-strong)] px-2 py-1 text-xs"
            data-testid="selection-toolbar-input"
            data-touch-target
          />
          <button
            type="submit"
            disabled={busy}
            className="curio-control-sm inline-flex items-center border border-[var(--color-ink)] bg-[var(--color-ink)] px-2 py-1 font-mono text-[11px] uppercase tracking-[0.08em] text-[var(--color-ink-inverted)] disabled:opacity-60"
          >
            {mode === 'agent' ? 'Queue' : mode === 'link' ? 'Apply' : 'Post'}
          </button>
          <button
            type="button"
            onClick={close}
            className="curio-control-sm inline-flex items-center border border-[var(--color-line)] px-2 py-1 font-mono text-[11px] uppercase tracking-[0.08em]"
          >
            Cancel
          </button>
        </form>
      )}
      {error ? (
        <p className="mt-1 max-w-72 text-[11px] text-[var(--color-danger)]" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}
