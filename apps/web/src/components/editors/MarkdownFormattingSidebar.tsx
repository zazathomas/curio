import { useState } from 'react';
import type { Editor } from '@tiptap/react';
import {
  AlertTriangle,
  Bold,
  ChevronsUpDown,
  Code,
  FileCode,
  GitBranch,
  Heading1,
  Heading2,
  Heading3,
  ImagePlus,
  Info,
  Italic,
  Lightbulb,
  Link2,
  List,
  ListChecks,
  ListOrdered,
  Minus,
  Pilcrow,
  Quote,
  Strikethrough,
  Table,
  Unlink,
} from 'lucide-react';

export interface MarkdownFormattingSidebarProps {
  editor: Editor | null;
  onInsertImage: () => void;
  onSave?: (() => void) | undefined;
  saving?: boolean | undefined;
  onDone?: (() => void) | undefined;
}

function insertParagraphLines(editor: Editor, lines: string[]): void {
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

function insertCalloutBlock(editor: Editor, kind: 'NOTE' | 'TIP' | 'WARNING', body: string): void {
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

/**
 * Right-hand sticky formatting sidebar shown while editing a Markdown artifact.
 *
 * Groups text styles, inline marks, lists, and block inserts into a sharp, monochrome
 * palette docked to the right of the editor canvas.
 */
export function MarkdownFormattingSidebar({
  editor,
  onInsertImage,
  onSave,
  saving = false,
  onDone,
}: MarkdownFormattingSidebarProps) {
  const [linkOpen, setLinkOpen] = useState(false);
  const [linkUrl, setLinkUrl] = useState('');

  const applyLink = (): void => {
    if (!editor) return;
    const trimmed = linkUrl.trim();
    if (!trimmed) {
      editor.chain().focus().unsetLink().run();
    } else {
      editor.chain().focus().extendMarkRange('link').setLink({ href: trimmed }).run();
    }
    setLinkUrl('');
    setLinkOpen(false);
  };

  const btn = (
    id: string,
    label: string,
    icon: React.ReactNode,
    onClick: () => void,
    active = false,
  ): React.ReactElement => (
    <button
      key={id}
      type="button"
      data-testid={`fmt-${id}`}
      data-touch-target
      aria-pressed={active}
      disabled={!editor}
      onMouseDown={(event) => event.preventDefault()}
      onClick={onClick}
      className={`flex items-center gap-1.5 border px-2 py-1.5 text-left text-xs transition-colors disabled:opacity-40 ${
        active
          ? 'border-[var(--color-ink)] bg-[var(--color-ink)] font-medium text-[var(--color-ink-inverted)]'
          : 'border-[var(--color-line)] bg-[var(--color-surface)] text-[var(--color-ink-soft)] hover:bg-[var(--color-surface-hover)] hover:text-[var(--color-ink)]'
      }`}
    >
      <span className="shrink-0" aria-hidden="true">
        {icon}
      </span>
      <span className="truncate">{label}</span>
    </button>
  );

  return (
    <aside
      aria-label="Formatting tools"
      data-testid="markdown-formatting-sidebar"
      data-print-hide
      className="space-y-4 border border-[var(--color-line)] bg-[var(--color-surface)] p-3 xl:sticky xl:top-16 xl:self-start"
    >
      <div className="flex items-center justify-between border-b border-[var(--color-line)] pb-2">
        <span className="font-mono text-[11px] uppercase tracking-[0.12em] text-[var(--color-muted)]">
          Formatting
        </span>
        {onSave || onDone ? (
          <div className="flex items-center gap-1">
            {onSave ? (
              <button
                type="button"
                onClick={onSave}
                disabled={saving}
                className="border border-[var(--color-ink)] bg-[var(--color-ink)] px-2 py-0.5 font-mono text-[11px] font-medium text-[var(--color-ink-inverted)] hover:bg-[var(--color-ink-soft)] disabled:opacity-50"
              >
                {saving ? 'Saving…' : 'Save'}
              </button>
            ) : null}
            {onDone ? (
              <button
                type="button"
                onClick={onDone}
                className="border border-[var(--color-line)] px-2 py-0.5 font-mono text-[11px] text-[var(--color-ink-soft)] hover:bg-[var(--color-surface-hover)]"
              >
                Done
              </button>
            ) : null}
          </div>
        ) : null}
      </div>

      {/* Headings & text style */}
      <div className="space-y-1.5">
        <p className="font-mono text-[10px] uppercase tracking-[0.12em] text-[var(--color-faint)]">Text</p>
        <div className="grid grid-cols-2 gap-1">
          {btn(
            'paragraph',
            'Body',
            <Pilcrow className="h-3.5 w-3.5" />,
            () => editor?.chain().focus().setParagraph().run(),
            Boolean(editor?.isActive('paragraph') && !editor.isActive('heading')),
          )}
          {btn(
            'h1',
            'Heading 1',
            <Heading1 className="h-3.5 w-3.5" />,
            () => editor?.chain().focus().toggleHeading({ level: 1 }).run(),
            Boolean(editor?.isActive('heading', { level: 1 })),
          )}
          {btn(
            'h2',
            'Heading 2',
            <Heading2 className="h-3.5 w-3.5" />,
            () => editor?.chain().focus().toggleHeading({ level: 2 }).run(),
            Boolean(editor?.isActive('heading', { level: 2 })),
          )}
          {btn(
            'h3',
            'Heading 3',
            <Heading3 className="h-3.5 w-3.5" />,
            () => editor?.chain().focus().toggleHeading({ level: 3 }).run(),
            Boolean(editor?.isActive('heading', { level: 3 })),
          )}
        </div>
      </div>

      {/* Inline marks */}
      <div className="space-y-1.5">
        <p className="font-mono text-[10px] uppercase tracking-[0.12em] text-[var(--color-faint)]">Style</p>
        <div className="grid grid-cols-2 gap-1">
          {btn(
            'bold',
            'Bold',
            <Bold className="h-3.5 w-3.5" />,
            () => editor?.chain().focus().toggleBold().run(),
            Boolean(editor?.isActive('bold')),
          )}
          {btn(
            'italic',
            'Italic',
            <Italic className="h-3.5 w-3.5" />,
            () => editor?.chain().focus().toggleItalic().run(),
            Boolean(editor?.isActive('italic')),
          )}
          {btn(
            'strike',
            'Strike',
            <Strikethrough className="h-3.5 w-3.5" />,
            () => editor?.chain().focus().toggleStrike().run(),
            Boolean(editor?.isActive('strike')),
          )}
          {btn(
            'code',
            'Code',
            <Code className="h-3.5 w-3.5" />,
            () => editor?.chain().focus().toggleCode().run(),
            Boolean(editor?.isActive('code')),
          )}
          {btn(
            'link',
            editor?.isActive('link') ? 'Edit link' : 'Link',
            <Link2 className="h-3.5 w-3.5" />,
            () => {
              const currentHref = (editor?.getAttributes('link').href as string | undefined) ?? '';
              setLinkUrl(currentHref);
              setLinkOpen((open) => !open);
            },
            Boolean(editor?.isActive('link') || linkOpen),
          )}
          {editor?.isActive('link')
            ? btn('unlink', 'Unlink', <Unlink className="h-3.5 w-3.5" />, () => {
                editor.chain().focus().unsetLink().run();
                setLinkOpen(false);
              })
            : null}
        </div>
        {linkOpen ? (
          <form
            onSubmit={(event) => {
              event.preventDefault();
              applyLink();
            }}
            className="flex items-center gap-1 pt-1"
          >
            <input
              type="url"
              value={linkUrl}
              onChange={(event) => setLinkUrl(event.target.value)}
              placeholder="https://example.com"
              aria-label="Link URL"
              data-testid="fmt-link-input"
              className="curio-control-sm min-w-0 flex-1 border border-[var(--color-line)] bg-[var(--color-surface)] px-2 py-1 text-xs"
            />
            <button
              type="submit"
              data-testid="fmt-link-apply"
              className="curio-control-sm inline-flex items-center border border-[var(--color-ink)] bg-[var(--color-ink)] px-2 py-1 text-xs text-[var(--color-ink-inverted)]"
            >
              Set
            </button>
          </form>
        ) : null}
      </div>

      {/* Lists */}
      <div className="space-y-1.5">
        <p className="font-mono text-[10px] uppercase tracking-[0.12em] text-[var(--color-faint)]">Lists</p>
        <div className="grid grid-cols-1 gap-1">
          {btn(
            'bullet-list',
            'Bullet list',
            <List className="h-3.5 w-3.5" />,
            () => editor?.chain().focus().toggleBulletList().run(),
            Boolean(editor?.isActive('bulletList')),
          )}
          {btn(
            'ordered-list',
            'Numbered list',
            <ListOrdered className="h-3.5 w-3.5" />,
            () => editor?.chain().focus().toggleOrderedList().run(),
            Boolean(editor?.isActive('orderedList')),
          )}
          {btn('task-list', 'Task list', <ListChecks className="h-3.5 w-3.5" />, () => {
            if (editor) insertParagraphLines(editor, ['- [ ] ']);
          })}
        </div>
      </div>

      {/* Blocks */}
      <div className="space-y-1.5">
        <p className="font-mono text-[10px] uppercase tracking-[0.12em] text-[var(--color-faint)]">Insert block</p>
        <div className="grid grid-cols-2 gap-1">
          {btn(
            'blockquote',
            'Quote',
            <Quote className="h-3.5 w-3.5" />,
            () => editor?.chain().focus().toggleBlockquote().run(),
            Boolean(editor?.isActive('blockquote')),
          )}
          {btn(
            'code-block',
            'Code block',
            <FileCode className="h-3.5 w-3.5" />,
            () => editor?.chain().focus().toggleCodeBlock().run(),
            Boolean(editor?.isActive('codeBlock')),
          )}
          {btn('callout-note', 'Note', <Info className="h-3.5 w-3.5" />, () => {
            if (editor) insertCalloutBlock(editor, 'NOTE', 'Note text');
          })}
          {btn('callout-tip', 'Tip', <Lightbulb className="h-3.5 w-3.5" />, () => {
            if (editor) insertCalloutBlock(editor, 'TIP', 'Tip text');
          })}
          {btn('callout-warning', 'Warning', <AlertTriangle className="h-3.5 w-3.5" />, () => {
            if (editor) insertCalloutBlock(editor, 'WARNING', 'Warning text');
          })}
          {btn('divider', 'Divider', <Minus className="h-3.5 w-3.5" />, () => {
            editor?.chain().focus().setHorizontalRule().run();
          })}
          {btn('table', 'Table', <Table className="h-3.5 w-3.5" />, () => {
            if (editor) {
              insertParagraphLines(editor, ['| Column A | Column B |', '| --- | --- |', '| Value 1 | Value 2 |']);
            }
          })}
          {btn('mermaid', 'Mermaid', <GitBranch className="h-3.5 w-3.5" />, () => {
            editor
              ?.chain()
              .focus()
              .insertContent({
                type: 'codeBlock',
                attrs: { language: 'mermaid' },
                content: [{ type: 'text', text: 'flowchart LR\n  A[Start] --> B[End]' }],
              })
              .run();
          })}
          {btn('toggle', 'Toggle', <ChevronsUpDown className="h-3.5 w-3.5" />, () => {
            if (editor) {
              insertParagraphLines(editor, ['<details><summary>Summary</summary>', '', 'Hidden body', '', '</details>']);
            }
          })}
          {btn('image', 'Image', <ImagePlus className="h-3.5 w-3.5" />, onInsertImage)}
        </div>
      </div>

      <p className="border-t border-[var(--color-line)] pt-2 font-mono text-[10px] text-[var(--color-faint)]">
        Tip: type <kbd className="border border-[var(--color-line)] px-1">/</kbd> inline for commands.
      </p>
    </aside>
  );
}
