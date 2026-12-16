import { useCallback, useContext, useEffect, useRef, useState } from 'react';
import { EditorContent, useEditor } from '@tiptap/react';
import StarterKit from '@tiptap/starter-kit';
import { LocalAssetContext } from '../../lib/localAssets';
import { localImage } from './localImage';
import { Markdown } from '@tiptap/markdown';
import { api, ApiError, type CommentAnchorView } from '../../lib/api';
import { CalloutDecorations } from '../../lib/editorExtensions';
import { deriveAnchor } from '../../lib/anchors';
import { SlashCommandMenu, useSlashCommands } from './SlashCommandMenu';
import { SelectionToolbar } from './SelectionToolbar';
import { PipeTableDecorations } from './pipeTableDecorations';
import { restoreMarkdownLiterals } from './markdownRoundTrip';
import '../viewers/doc-viewers.css';

export interface TipTapMarkdownEditorProps {
  content: string;
  onChange: (next: string) => void;
  readOnly?: boolean;
  /** When set, images can be uploaded into this artifact (CM-7). */
  slug?: string | undefined;
}

/**
 * Markdown WYSIWYG editor (ED-1, WEB-3).
 *
 * TipTap/ProseMirror with the Markdown extension round-trips to clean CommonMark/GFM, and
 * the same extension set is CRDT-ready for Phase 2 co-editing.
 */
export function TipTapMarkdownEditor({ content, onChange, readOnly = false, slug }: TipTapMarkdownEditorProps) {
  const [mode, setMode] = useState<'wysiwyg' | 'source'>('wysiwyg');
  const modeRef = useRef(mode);
  modeRef.current = mode;
  const [sourceDraft, setSourceDraft] = useState<string | null>(null);
  const sourceDraftRef = useRef<string | null>(null);
  const [uploadNotice, setUploadNotice] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const slashKeyDownRef = useRef<(event: KeyboardEvent) => boolean>(() => false);
  const resolveImage = useContext(LocalAssetContext);
  const editor = useEditor({
    extensions: [
      StarterKit,
      localImage(resolveImage),
      Markdown,
      // M26: `> [!NOTE]` callouts render inline while editing.
      CalloutDecorations,
      // P2 #10: pipe-table rows stay paragraphs (lossless Markdown), styled as monospace.
      PipeTableDecorations,
    ],
    content,
    contentType: 'markdown',
    editable: !readOnly,
    editorProps: {
      // M26: intercept `/` menu keys inside ProseMirror before Enter/arrow keymaps fire.
      handleKeyDown: (_view, event) => slashKeyDownRef.current(event),
      attributes: {
        class:
          'prose prose-slate max-w-none min-h-[320px] p-6 outline-none [&_pre]:bg-[var(--color-code-bg)] [&_pre]:p-3 [&_pre]:text-sm [&_pre]:text-[var(--color-code-ink)] [&_h1]:text-2xl [&_h1]:font-semibold [&_h2]:text-xl [&_h2]:font-semibold [&_h3]:text-lg [&_h3]:font-semibold [&_p.curio-pipe-row]:font-mono [&_p.curio-pipe-row]:text-[0.86em] [&_p.curio-pipe-row]:tracking-tight [&_p.curio-pipe-delimiter]:font-mono [&_p.curio-pipe-delimiter]:text-[0.8em] [&_p.curio-pipe-delimiter]:text-[var(--color-muted)]',
        'aria-label': 'Markdown editor',
        role: 'textbox',
        'aria-multiline': 'true',
      },
    },
    onUpdate: ({ editor: instance }) => {
      // P1 #1: undo the serializer's escaping of LaTeX and GFM alert markers.
      onChange(restoreMarkdownLiterals(instance.getMarkdown()));
    },
  });

  const openImagePicker = useCallback(() => fileInputRef.current?.click(), []);
  const slash = useSlashCommands(editor, openImagePicker);
  slashKeyDownRef.current = slash.onKeyDown;

  const getAnchor = useCallback((): CommentAnchorView | null => {
    if (!editor) return null;
    return deriveAnchor(editor.view.dom as HTMLElement, { type: 'text/markdown' });
  }, [editor]);

  // Keep ProseMirror's editable flag in sync when the parent flips readOnly after mount.
  useEffect(() => {
    if (!editor) return;
    editor.setEditable(!readOnly);
  }, [editor, readOnly]);

  // Reload content when the version changes (skip while source mode owns the draft).
  useEffect(() => {
    if (!editor) return;
    if (modeRef.current === 'source') return;
    const current = restoreMarkdownLiterals(editor.getMarkdown()).trim();
    if (content.trim() !== current) {
      editor.commands.setContent(content, { contentType: 'markdown', emitUpdate: false });
    }
  }, [content, editor]);

  // A version reload while in source mode updates the textarea without re-parsing ProseMirror.
  useEffect(() => {
    if (mode !== 'source') return;
    if (sourceDraftRef.current === null) return;
    if (content === sourceDraftRef.current) return;
    sourceDraftRef.current = content;
    setSourceDraft(content);
  }, [content, mode]);

  const flushSourceDraft = useCallback((): void => {
    if (!editor) return;
    const draft = sourceDraftRef.current;
    if (draft === null) return;
    if (restoreMarkdownLiterals(editor.getMarkdown()) === draft) return;
    editor.commands.setContent(draft, { contentType: 'markdown', emitUpdate: false });
  }, [editor]);

  const enterSourceMode = useCallback((): void => {
    if (!editor || modeRef.current === 'source') return;
    const current = restoreMarkdownLiterals(editor.getMarkdown());
    sourceDraftRef.current = current;
    setSourceDraft(current);
    setMode('source');
  }, [editor]);

  const leaveSourceMode = useCallback((): void => {
    flushSourceDraft();
    sourceDraftRef.current = null;
    setSourceDraft(null);
    setMode('wysiwyg');
  }, [flushSourceDraft]);

  if (!editor) {
    return <div className="border border-[var(--color-line)] bg-[var(--color-surface)] p-6 text-sm">Loading editor…</div>;
  }


  const button = (label: string, action: () => void, active = false): React.ReactElement => (
    <button
      type="button"
      onClick={action}
      disabled={readOnly}
      aria-pressed={active}
      className={`px-2 py-1 text-sm ${active ? 'bg-[var(--color-ink)] text-[var(--color-ink-inverted)]' : 'border border-[var(--color-line)]'} disabled:opacity-50`}
    >
      {label}
    </button>
  );

  return (
    <div className="border border-[var(--color-line)] bg-[var(--color-surface)]">
      <div className="flex flex-wrap items-center gap-1 border-b border-[var(--color-line)] p-2" data-print-hide>
        {mode === 'wysiwyg' ? (
          <>
            {button('B', () => editor.chain().focus().toggleBold().run(), editor.isActive('bold'))}
            {button('I', () => editor.chain().focus().toggleItalic().run(), editor.isActive('italic'))}
            {button('H2', () => editor.chain().focus().toggleHeading({ level: 2 }).run(), editor.isActive('heading', { level: 2 }))}
            {button('•', () => editor.chain().focus().toggleBulletList().run(), editor.isActive('bulletList'))}
            {button('1.', () => editor.chain().focus().toggleOrderedList().run(), editor.isActive('orderedList'))}
            {button('“', () => editor.chain().focus().toggleBlockquote().run(), editor.isActive('blockquote'))}
            {button('</>', () => editor.chain().focus().toggleCodeBlock().run(), editor.isActive('codeBlock'))}
            {button('↶', () => editor.chain().focus().undo().run())}
            {button('↷', () => editor.chain().focus().redo().run())}
          </>
        ) : null}
        {slug && !readOnly ? (
          <label className="border border-[var(--color-line)] px-2 py-1 text-xs">
            Insert image
            <input
              type="file"
              accept="image/png,image/jpeg,image/webp,image/gif,image/svg+xml"
              className="sr-only"
              onChange={(event) => {
                const file = event.target.files?.[0];
                event.target.value = '';
                if (!file) return;
                void (async () => {
                  try {
                    const { asset } = await api.uploadAsset(slug, file);
                    editor.chain().focus().setImage({ src: asset.url, alt: asset.filename }).run();
                    onChange(restoreMarkdownLiterals(editor.getMarkdown()));
                    setUploadNotice(`Inserted ${asset.filename}.`);
                  } catch (err) {
                    setUploadNotice(err instanceof ApiError ? err.message : 'Could not upload that image.');
                  }
                })();
              }}
            />
          </label>
        ) : null}
        {uploadNotice ? <span className="text-xs text-[var(--color-muted)]">{uploadNotice}</span> : null}
        <fieldset className="ml-auto flex gap-1 border-0 p-0">
          <legend className="sr-only">Editor mode</legend>
          <button
            type="button"
            onClick={leaveSourceMode}
            aria-pressed={mode === 'wysiwyg'}
            className={`px-2 py-1 text-xs ${mode === 'wysiwyg' ? 'bg-[var(--color-ink)] text-[var(--color-ink-inverted)]' : 'border border-[var(--color-line)]'}`}
          >
            WYSIWYG
          </button>
          <button
            type="button"
            onClick={enterSourceMode}
            aria-pressed={mode === 'source'}
            className={`px-2 py-1 text-xs ${mode === 'source' ? 'bg-[var(--color-ink)] text-[var(--color-ink-inverted)]' : 'border border-[var(--color-line)]'}`}
          >
            Markdown
          </button>
        </fieldset>
      </div>

      {mode === 'wysiwyg' ? (
        <div className="md-paper md-paper--editor md-paper--single">
          <div className="md-paper__page">
            <EditorContent editor={editor} />
          </div>
        </div>
      ) : (
        <textarea
          aria-label="Markdown source"
          className="min-h-[320px] w-full resize-y  bg-[var(--color-code-bg)] p-4 font-mono text-xs text-[var(--color-code-ink)] outline-none"
          value={sourceDraft ?? ''}
          readOnly={readOnly}
          onChange={(event) => {
            const next = event.target.value;
            sourceDraftRef.current = next;
            setSourceDraft(next);
            onChange(next);
          }}
          onBlur={flushSourceDraft}
        />
      )}
      {slug && !readOnly ? (
        <input
          ref={fileInputRef}
          type="file"
          accept="image/png,image/jpeg,image/webp,image/gif,image/svg+xml"
          className="sr-only"
          data-testid="slash-image-input"
          onChange={(event) => {
            const file = event.target.files?.[0];
            event.target.value = '';
            if (!file) return;
            void (async () => {
              try {
                const { asset } = await api.uploadAsset(slug, file);
                editor.chain().focus().setImage({ src: asset.url, alt: asset.filename }).run();
                onChange(restoreMarkdownLiterals(editor.getMarkdown()));
                setUploadNotice(`Inserted ${asset.filename}.`);
              } catch (err) {
                setUploadNotice(err instanceof ApiError ? err.message : 'Could not upload that image.');
              }
            })();
          }}
        />
      ) : null}
      <SlashCommandMenu state={slash.state} onSelect={slash.select} onHover={slash.setIndex} />
      {slug && !readOnly ? (
        <SelectionToolbar slug={slug} editor={editor} getAnchor={getAnchor} />
      ) : null}
    </div>
  );
}
