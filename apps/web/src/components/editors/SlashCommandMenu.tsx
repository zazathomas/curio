/**
 * `/slash` command menu for the Markdown editors (M26).
 *
 * Typing `/` at the start of a line (or after whitespace) opens a sharp `0px` command list.
 * Arrow keys move, Enter/Tab run the command, Escape closes. Commands use real ProseMirror
 * nodes where one exists (headings, lists, code, rule) and canonical Markdown text where the
 * authoring format is text (tables, callouts, toggles) so the saved Markdown stays portable.
 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { Editor } from '@tiptap/react';

export interface SlashItem {
  id: string;
  label: string;
  hint: string;
  keywords: string;
  run: (editor: Editor) => void;
}

/** Insert one paragraph per line so Markdown block syntax round-trips unchanged. */
function insertLines(editor: Editor, lines: string[]): void {
  editor
    .chain()
    .focus()
    .insertContent(
      lines.map((line) => ({
        type: 'paragraph',
        ...(line.length > 0 ? { content: [{ type: 'text', text: line }] } : {}),
      })),
    )
    .run();
}

/** Insert a GFM alert as a real blockquote so it renders as a callout immediately. */
function insertCallout(editor: Editor, kind: 'NOTE' | 'TIP' | 'WARNING', body: string): void {
  editor
    .chain()
    .focus()
    .insertContent({
      type: 'blockquote',
      content: [
        { type: 'paragraph', content: [{ type: 'text', text: `[!${kind}]` }] },
        { type: 'paragraph', content: [{ type: 'text', text: body }] },
      ],
    })
    .run();
}

export function buildSlashItems(onImageUpload?: (() => void) | undefined): SlashItem[] {
  return [
    {
      id: 'h1',
      label: 'Heading 1',
      hint: 'H1',
      keywords: 'heading title h1',
      run: (editor) => editor.chain().focus().toggleHeading({ level: 1 }).run(),
    },
    {
      id: 'h2',
      label: 'Heading 2',
      hint: 'H2',
      keywords: 'heading subtitle h2',
      run: (editor) => editor.chain().focus().toggleHeading({ level: 2 }).run(),
    },
    {
      id: 'h3',
      label: 'Heading 3',
      hint: 'H3',
      keywords: 'heading h3',
      run: (editor) => editor.chain().focus().toggleHeading({ level: 3 }).run(),
    },
    {
      id: 'bullet',
      label: 'Bullet list',
      hint: '•',
      keywords: 'bullet list unordered ul',
      run: (editor) => editor.chain().focus().toggleBulletList().run(),
    },
    {
      id: 'ordered',
      label: 'Numbered list',
      hint: '1.',
      keywords: 'numbered ordered list ol',
      run: (editor) => editor.chain().focus().toggleOrderedList().run(),
    },
    {
      id: 'task',
      label: 'Task list',
      hint: '- [ ]',
      keywords: 'task todo checkbox list',
      run: (editor) => insertLines(editor, ['- [ ] ']),
    },
    {
      id: 'callout-note',
      label: 'Callout (Note)',
      hint: '> [!NOTE]',
      keywords: 'callout note alert info',
      run: (editor) => insertCallout(editor, 'NOTE', 'Note text'),
    },
    {
      id: 'callout-tip',
      label: 'Callout (Tip)',
      hint: '> [!TIP]',
      keywords: 'callout tip success hint',
      run: (editor) => insertCallout(editor, 'TIP', 'Tip text'),
    },
    {
      id: 'callout-warning',
      label: 'Callout (Warning)',
      hint: '> [!WARNING]',
      keywords: 'callout warning caution danger alert',
      run: (editor) => insertCallout(editor, 'WARNING', 'Warning text'),
    },
    {
      id: 'toggle',
      label: 'Collapsible toggle',
      hint: '<details>',
      keywords: 'toggle details collapsible accordion',
      run: (editor) =>
        insertLines(editor, ['<details><summary>Summary</summary>', '', 'Hidden body', '', '</details>']),
    },
    {
      id: 'code',
      label: 'Code block',
      hint: '```',
      keywords: 'code block pre fence',
      run: (editor) => editor.chain().focus().toggleCodeBlock().run(),
    },
    {
      id: 'mermaid',
      label: 'Mermaid diagram',
      hint: '```mermaid',
      keywords: 'mermaid diagram graph flowchart',
      run: (editor) =>
        editor
          .chain()
          .focus()
          .insertContent({
            type: 'codeBlock',
            content: [{ type: 'text', text: 'graph TD\n  A --> B' }],
          })
          .run(),
    },
    {
      id: 'table',
      label: 'Table',
      // Pipe text stays pipe text: the editors have no table node, so the rows remain portable
      // Markdown and the two delimiter-adjacent rows read as monospace while editing.
      hint: '| a | b |',
      keywords: 'table grid rows columns gfm pipe',
      run: (editor) =>
        insertLines(editor, ['| Column | Column |', '| --- | --- |', '| Cell | Cell |']),
    },
    {
      id: 'image',
      label: 'Image upload',
      hint: 'img',
      keywords: 'image picture upload media',
      run: () => onImageUpload?.(),
    },
    {
      id: 'hr',
      label: 'Horizontal rule',
      hint: '---',
      keywords: 'horizontal rule divider hr separator',
      run: (editor) => editor.chain().focus().setHorizontalRule().run(),
    },
  ];
}

/** Case-insensitive filter over label + keywords, in canonical menu order. */
export function filterSlashItems(items: SlashItem[], query: string): SlashItem[] {
  const needle = query.trim().toLowerCase();
  if (needle.length === 0) return items;
  return items.filter(
    (item) => item.label.toLowerCase().includes(needle) || item.keywords.includes(needle),
  );
}

const SLASH_PATTERN = /(?:^|\s)\/([A-Za-z0-9-]*)$/;

export interface SlashMenuState {
  open: boolean;
  query: string;
  index: number;
  items: SlashItem[];
  /** Viewport coordinates of the caret used to place and flip the popover. */
  left: number;
  top: number;
  caretTop: number;
  caretBottom: number;
}

export interface UseSlashCommandsResult {
  state: SlashMenuState;
  /** Handled keys are consumed by the menu (call from the editor's keydown handler). */
  onKeyDown: (event: KeyboardEvent) => boolean;
  select: (item: SlashItem) => void;
  close: () => void;
  setIndex: (index: number) => void;
}

/** Detect `/query` immediately before the caret and drive the command menu. */
export function useSlashCommands(editor: Editor | null, onImageUpload?: () => void): UseSlashCommandsResult {
  const [state, setState] = useState<SlashMenuState>({
    open: false,
    query: '',
    index: 0,
    items: [],
    left: 0,
    top: 0,
    caretTop: 0,
    caretBottom: 0,
  });
  const items = useMemo(() => buildSlashItems(onImageUpload), [onImageUpload]);
  const stateRef = useRef(state);
  stateRef.current = state;

  const close = useCallback(() => setState((current) => ({ ...current, open: false })), []);

  const select = useCallback(
    (item: SlashItem) => {
      if (!editor) return;
      const { from } = editor.state.selection;
      const before = editor.state.doc.textBetween(Math.max(0, from - 60), from, '\n', '\n');
      const match = SLASH_PATTERN.exec(before);
      if (match) {
        const length = (match[1]?.length ?? 0) + 1;
        editor.chain().focus().deleteRange({ from: from - length, to: from }).run();
      }
      item.run(editor);
      close();
    },
    [editor, close],
  );

  const refresh = useCallback(() => {
    if (!editor || editor.isDestroyed) return;
    const { from, to } = editor.state.selection;
    if (from !== to) {
      setState((current) => (current.open ? { ...current, open: false } : current));
      return;
    }
    const before = editor.state.doc.textBetween(Math.max(0, from - 60), from, '\n', '\n');
    const match = SLASH_PATTERN.exec(before);
    if (!match) {
      setState((current) => (current.open ? { ...current, open: false } : current));
      return;
    }
    const query = match[1] ?? '';
    const filtered = filterSlashItems(items, query);
    let coords = { left: 0, top: 0, caretTop: 0, caretBottom: 0 };
    try {
      const pos = editor.view.coordsAtPos(from);
      coords = { left: pos.left, top: pos.bottom + 4, caretTop: pos.top, caretBottom: pos.bottom };
    } catch {
      coords = { left: 0, top: 0, caretTop: 0, caretBottom: 0 };
    }
    setState((current) => ({
      open: filtered.length > 0,
      query,
      index: current.open ? Math.min(current.index, Math.max(filtered.length - 1, 0)) : 0,
      items: filtered,
      left: coords.left,
      top: coords.top,
      caretTop: coords.caretTop,
      caretBottom: coords.caretBottom,
    }));
  }, [editor, items]);

  useEffect(() => {
    if (!editor) return;
    const onUpdate = (): void => refresh();
    editor.on('update', onUpdate);
    editor.on('selectionUpdate', onUpdate);
    return () => {
      editor.off('update', onUpdate);
      editor.off('selectionUpdate', onUpdate);
    };
  }, [editor, refresh]);

  const onKeyDown = useCallback(
    (event: KeyboardEvent): boolean => {
      const current = stateRef.current;
      if (!current.open || current.items.length === 0) return false;
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        setState((value) => ({ ...value, index: (value.index + 1) % value.items.length }));
        return true;
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault();
        setState((value) => ({
          ...value,
          index: (value.index - 1 + value.items.length) % value.items.length,
        }));
        return true;
      }
      if (event.key === 'Enter' || event.key === 'Tab') {
        event.preventDefault();
        const item = current.items[current.index];
        if (item) select(item);
        return true;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        close();
        return true;
      }
      return false;
    },
    [select, close],
  );

  return {
    state,
    onKeyDown,
    select,
    close,
    setIndex: (index: number) => setState((value) => ({ ...value, index })),
  };
}

const VIEWPORT_MARGIN = 12;
const CARET_GAP = 4;
const DEFAULT_MENU_WIDTH = 256;
const DEFAULT_MENU_MAX_HEIGHT = 288;

function computePopoverRect(
  left: number,
  caretTop: number,
  caretBottom: number,
  menuWidth: number,
  menuHeight: number,
): { left: number; top: number; maxHeight: number } {
  const vw = typeof window !== 'undefined' ? window.innerWidth : 1280;
  const vh = typeof window !== 'undefined' ? window.innerHeight : 800;

  const clampedLeft = Math.max(VIEWPORT_MARGIN, Math.min(left, vw - menuWidth - VIEWPORT_MARGIN));
  const spaceBelow = vh - caretBottom - CARET_GAP - VIEWPORT_MARGIN;
  const spaceAbove = caretTop - CARET_GAP - VIEWPORT_MARGIN;

  if (spaceBelow >= menuHeight || spaceBelow >= spaceAbove) {
    const maxHeight = Math.max(120, Math.min(DEFAULT_MENU_MAX_HEIGHT, spaceBelow));
    const clampedTop = Math.max(VIEWPORT_MARGIN, Math.min(caretBottom + CARET_GAP, vh - Math.min(menuHeight, maxHeight) - VIEWPORT_MARGIN));
    return { left: clampedLeft, top: clampedTop, maxHeight };
  }

  // Flip above the caret when near the bottom of the viewport.
  const maxHeight = Math.max(120, Math.min(DEFAULT_MENU_MAX_HEIGHT, spaceAbove));
  const renderedHeight = Math.min(menuHeight, maxHeight);
  const top = Math.max(VIEWPORT_MARGIN, caretTop - CARET_GAP - renderedHeight);
  return { left: clampedLeft, top, maxHeight };
}

/** The popover itself: a fixed-position listbox anchored at the caret, flipping above when near the viewport bottom. */
export function SlashCommandMenu({
  state,
  onSelect,
  onHover,
}: {
  state: SlashMenuState;
  onSelect: (item: SlashItem) => void;
  onHover: (index: number) => void;
}) {
  const listRef = useRef<HTMLUListElement | null>(null);
  const [rect, setRect] = useState<{ left: number; top: number; maxHeight: number }>(() =>
    computePopoverRect(state.left, state.caretTop, state.caretBottom, DEFAULT_MENU_WIDTH, DEFAULT_MENU_MAX_HEIGHT),
  );

  useLayoutEffect(() => {
    if (!state.open || state.items.length === 0) return;
    const node = listRef.current;
    const width = node?.offsetWidth || DEFAULT_MENU_WIDTH;
    const height = Math.min(node?.scrollHeight || DEFAULT_MENU_MAX_HEIGHT, DEFAULT_MENU_MAX_HEIGHT);
    setRect(computePopoverRect(state.left, state.caretTop, state.caretBottom, width, height));
  }, [state.open, state.left, state.caretTop, state.caretBottom, state.items.length]);

  useEffect(() => {
    if (!state.open) return;
    const active = listRef.current?.querySelector<HTMLElement>('[aria-selected="true"]');
    active?.scrollIntoView({ block: 'nearest' });
  }, [state.open, state.index]);

  if (!state.open || state.items.length === 0) return null;
  return (
    <ul
      ref={listRef}
      role="listbox"
      aria-label="Insert block"
      data-testid="slash-menu"
      className="curio-overlay-shadow fixed z-50 w-64 overflow-auto border border-[var(--color-line-strong)] bg-[var(--color-surface)] p-1"
      style={{ left: rect.left, top: rect.top, maxHeight: rect.maxHeight }}
    >
      {state.items.map((item, index) => (
        <li key={item.id}>
          <button
            type="button"
            role="option"
            aria-selected={index === state.index}
            onMouseMove={() => {
              if (index !== state.index) onHover(index);
            }}
            // mousedown keeps the editor selection alive so the command applies in place.
            onMouseDown={(event) => {
              event.preventDefault();
              onSelect(item);
            }}
            className={`flex w-full items-center gap-2 px-2 py-1.5 text-left text-sm ${
              index === state.index ? 'bg-[var(--color-surface-hover)]' : ''
            }`}
            data-testid={`slash-item-${item.id}`}
            data-touch-target
          >
            <span className="min-w-0 flex-1 truncate">{item.label}</span>
            <span className="font-mono text-[10px] uppercase tracking-[0.08em] text-[var(--color-muted)]">
              {item.hint}
            </span>
          </button>
        </li>
      ))}
    </ul>
  );
}
