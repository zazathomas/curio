import { useCallback, useContext, useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { EditorContent, useEditor } from '@tiptap/react';
import StarterKit from '@tiptap/starter-kit';
import { LocalAssetContext } from '../../lib/localAssets';
import { localImage } from './localImage';
import { Markdown } from '@tiptap/markdown';
import Collaboration from '@tiptap/extension-collaboration';
import CollaborationCaret from '@tiptap/extension-collaboration-caret';
import { CurioCollabProvider, type CollabStatus } from '../../lib/collab';
import { api, ApiError, type CommentAnchorView } from '../../lib/api';
import { AnchorNotice, useAnchorJump } from '../../lib/headingAnchors';
import { deriveAnchor } from '../../lib/anchors';
import {
  CalloutDecorations,
  ChecklistContinuation,
  CodeBlockHighlight,
  HeadingAnchors,
} from '../../lib/editorExtensions';
import { applyScrollRatio, readMarkdownView, smoothScrollBehavior, useFollowPresenter } from '../../lib/follow';
import { CollaboratorChips, FollowBanner } from '../PresenceChips';
import { DocumentOutline } from '../DocumentOutline';
import '../viewers/doc-viewers.css';
import { SlashCommandMenu, useSlashCommands } from './SlashCommandMenu';
import { SelectionToolbar } from './SelectionToolbar';
import { MarkdownFormattingSidebar } from './MarkdownFormattingSidebar';
import { PipeTableDecorations } from './pipeTableDecorations';

export interface CollabEditorProps {
  slug: string;
  editable: boolean;
  user: { name: string; color: string };
  onReadOnly?: (reason: string) => void;
  onAccessRevoked?: () => void;
  /** Excalidraw selection, used to anchor comments to an element (CO-2). */
  onSelectionChange?: (elementIds: string[]) => void;
  /** Called after the selection toolbar posts a comment or edit request. */
  onCommentPosted?: () => void;
  /** Optional Save named version handler surfaced in the right-hand formatting sidebar. */
  onSave?: () => void;
  saving?: boolean;
  /** Optional Done handler to exit edit mode back to read-only view. */
  onDone?: () => void;
}

const EDITOR_CLASS =
  'prose prose-slate max-w-none min-h-[320px] p-6 outline-none [&_pre]:bg-[var(--color-code-bg)] [&_pre]:p-3 [&_pre]:text-sm [&_pre]:text-[var(--color-code-ink)] [&_h1]:text-2xl [&_h1]:font-semibold [&_h2]:text-xl [&_h2]:font-semibold [&_h3]:text-lg [&_h3]:font-semibold [&_p.curio-pipe-row]:font-mono [&_p.curio-pipe-row]:text-[0.86em] [&_p.curio-pipe-row]:tracking-tight [&_p.curio-pipe-delimiter]:font-mono [&_p.curio-pipe-delimiter]:text-[0.8em] [&_p.curio-pipe-delimiter]:text-[var(--color-muted)]';

/** Live presence badge shared by the collaborative editors (ED-2). */
export function PresenceBadge({ status, participants, readOnly }: { status: CollabStatus; participants: number; readOnly: boolean }) {
  const label =
    status === 'connected'
      ? readOnly
        ? 'read-only session'
        : `${Math.max(participants, 1)} editing`
      : status === 'connecting'
        ? 'connecting…'
        : 'reconnecting…';
  const dot = status === 'connected' ? (readOnly ? 'bg-[var(--color-warning)]' : 'bg-[var(--color-success)]') : 'bg-[var(--color-line-strong)]';
  return (
    <span
      className="inline-flex items-center gap-1.5 border border-[var(--color-line)] px-2 py-1 text-xs"
      data-testid="collab-presence"
      role="status"
    >
      <span aria-hidden="true" className={`h-1.5 w-1.5  ${dot}`} />
      {label}
    </span>
  );
}

function MarkdownPresenceHeader({
  provider,
  status,
  readOnly,
  user,
  editor,
  uploadState,
  uploadNotice,
  fileInputRef,
  onUploadFile,
}: {
  provider: CurioCollabProvider;
  status: CollabStatus;
  readOnly: boolean;
  user: { name: string; color: string };
  editor: ReturnType<typeof useEditor>;
  uploadState: 'idle' | 'uploading';
  uploadNotice: string | null;
  fileInputRef: RefObject<HTMLInputElement | null>;
  onUploadFile: (file: File | undefined) => void;
}) {
  const [participants, setParticipants] = useState(1);

  // Awareness (cursor, viewport, presence) updates live only inside this header component so
  // remote cursor ticks never re-render EditorContent or DocumentOutline.
  useEffect(() => {
    const updateParticipants = (): void => setParticipants(provider.participantCount());
    updateParticipants();
    return provider.onAwarenessChange(updateParticipants);
  }, [provider]);

  const follow = useFollowPresenter(provider, {
    status,
    user,
    publish: () => readMarkdownView(editor?.view.dom ?? null),
    apply: (view) => {
      if (view.kind !== 'markdown') return;
      if (view.headingId) {
        const target = document.getElementById(view.headingId);
        if (target) {
          target.scrollIntoView({ block: 'start', behavior: smoothScrollBehavior() });
          return;
        }
      }
      applyScrollRatio((editor?.view.dom as HTMLElement | undefined) ?? null, view.scrollRatio);
    },
    stopOn: 'wheel',
  });

  return (
    <>
      <div className="flex flex-wrap items-center gap-2 border-b border-[var(--color-line)] p-2 text-xs" data-print-hide>
        <PresenceBadge status={status} participants={participants} readOnly={readOnly} />
        <CollaboratorChips peers={follow.peers} followingId={follow.following?.clientId ?? null} onFollow={follow.follow} />
        <span className="text-[var(--color-muted)]">
          {readOnly ? 'You can follow along; edits are disabled.' : 'Changes sync live and autosave as a snapshot.'}
        </span>
        {!readOnly ? (
          <label className="ml-auto cursor-pointer border border-[var(--color-line)] px-2 py-1">
            {uploadState === 'uploading' ? 'Uploading…' : 'Insert image'}
            <input
              ref={fileInputRef}
              type="file"
              accept="image/png,image/jpeg,image/webp,image/gif,image/svg+xml"
              className="sr-only"
              data-testid="upload-image-input"
              onChange={(event) => {
                onUploadFile(event.target.files?.[0]);
                event.target.value = '';
              }}
            />
          </label>
        ) : null}
        {uploadNotice ? (
          <span className="text-[var(--color-muted)]" role="status">
            {uploadNotice}
          </span>
        ) : null}
      </div>
      {follow.following ? (
        <FollowBanner
          peerName={follow.following.name}
          onStop={follow.stop}
          view={(follow.following.view ?? null) as Record<string, unknown> | null}
        />
      ) : null}
    </>
  );
}

/**
 * Collaborative Markdown editor (ED-2): TipTap binds to the room's ProseMirror Y.XmlFragment
 * through the Yjs collaboration extension, with cursor awareness from the caret extension.
 * A downgraded editor flips to read-only without a reload.
 *
 * M26 adds the `/slash` menu, the selection bubble toolbar, GFM callout styling, the sticky
 * outline, and follow-presenter mode over the same awareness channel.
 */
export function MarkdownCollabEditor({
  slug,
  editable,
  user,
  onReadOnly,
  onAccessRevoked,
  onCommentPosted,
  onSave,
  saving,
  onDone,
}: CollabEditorProps) {
  const [status, setStatus] = useState<CollabStatus>('connecting');
  const [readOnly, setReadOnly] = useState(!editable);
  const [uploadState, setUploadState] = useState<'idle' | 'uploading'>('idle');
  const [uploadNotice, setUploadNotice] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const slashKeyDownRef = useRef<(event: KeyboardEvent) => boolean>(() => false);

  // Callbacks are held in a ref so the provider (and its Y.Doc) survives parent re-renders;
  // recreating it would tear down the editor DOM and the WebSocket on every render.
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

  useEffect(() => {
    provider.connect();
    return () => {
      provider.destroy();
    };
  }, [provider]);

  const resolveImage = useContext(LocalAssetContext);
  const editor = useEditor(
    {
      extensions: [
        StarterKit.configure({
          undoRedo: false,
          link: { openOnClick: false, HTMLAttributes: { rel: 'noopener noreferrer' } },
        }),
        localImage(resolveImage),
        Markdown,
        Collaboration.configure({ document: provider.doc }),
        CollaborationCaret.configure({ provider, user }),
        // CM-6: deterministic heading ids for `/a/:slug#heading` deep links.
        HeadingAnchors,
        // M26: `> [!NOTE]` blockquotes render as callouts (decoration only, source untouched).
        CalloutDecorations,
        // Live syntax highlighting in code blocks + Enter continuation on checklists.
        CodeBlockHighlight,
        ChecklistContinuation,
        // P2 #10: pipe-table rows stay paragraphs (lossless Markdown), styled as monospace.
        PipeTableDecorations,
      ],
      editable: !readOnly,
      editorProps: {
        // M26: intercept `/` menu keys inside ProseMirror before Enter/arrow keymaps fire.
        handleKeyDown: (_view, event) => slashKeyDownRef.current(event),
        handleClick(_view, _pos, event) {
          const anchor = (event.target as HTMLElement | null)?.closest('a[href]');
          if (!anchor) return false;
          const href = anchor.getAttribute('href')?.trim() ?? '';
          if (!href) return false;
          if (href.startsWith('#')) {
            const target = document.getElementById(href.slice(1));
            if (target) {
              event.preventDefault();
              target.scrollIntoView({ behavior: smoothScrollBehavior(), block: 'start' });
              return true;
            }
            return false;
          }
          try {
            const parsed = new URL(href, window.location.origin);
            if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
            event.preventDefault();
            // pi-lens-ignore: no-open-redirect
            window.open(parsed.href, '_blank', 'noopener,noreferrer');
            return true;
          } catch {
            return false;
          }
        },
        attributes: {
          class: EDITOR_CLASS,
          'aria-label': 'Collaborative Markdown editor',
          role: 'textbox',
          'aria-multiline': 'true',
          'data-testid': 'markdown-collab-editor',
        },
      },
    },
    [provider],
  );

  useEffect(() => {
    editor?.setEditable(!readOnly);
  }, [editor, readOnly]);

  // CM-6: the room's content arrives over the socket, so retry the deep-link jump briefly.
  const missingAnchor = useAnchorJump(
    () => (editor?.view.dom as HTMLElement | undefined) ?? null,
    { deps: [editor, status], attempts: 24, retryDelayMs: 250 },
  );

  /** CM-7: upload through the asset pipeline, then insert the served URL. */
  const uploadImage = useCallback(
    async (file: File | undefined): Promise<void> => {
      if (!file || !editor) return;
      setUploadState('uploading');
      setUploadNotice(null);
      try {
        const { asset } = await api.uploadAsset(slug, file);
        editor.chain().focus().setImage({ src: asset.url, alt: asset.filename }).run();
        setUploadNotice(
          asset.scan_state === 'clean'
            ? `Inserted ${asset.filename}.`
            : `${asset.filename} is still ${asset.scan_state}; it renders once scanning is clean.`,
        );
      } catch (err) {
        setUploadNotice(err instanceof ApiError ? err.message : 'Could not upload that image.');
      } finally {
        setUploadState('idle');
      }
    },
    [editor, slug],
  );

  const openImagePicker = useCallback(() => fileInputRef.current?.click(), []);
  const slash = useSlashCommands(editor, openImagePicker);
  slashKeyDownRef.current = slash.onKeyDown;

  const getAnchor = useCallback((): CommentAnchorView | null => {
    if (!editor) return null;
    return deriveAnchor(editor.view.dom as HTMLElement, { type: 'text/markdown' });
  }, [editor]);

  const outlineContainer = useCallback(() => (editor?.view.dom as HTMLElement | undefined) ?? null, [editor]);

  return (
    <div className="markdown-editor border border-[var(--color-line)] bg-[var(--color-surface)]">
      <MarkdownPresenceHeader
        provider={provider}
        status={status}
        readOnly={readOnly}
        user={user}
        editor={editor}
        uploadState={uploadState}
        uploadNotice={uploadNotice}
        fileInputRef={fileInputRef}
        onUploadFile={(file) => {
          void uploadImage(file);
        }}
      />
      {missingAnchor ? (
        <div className="p-2">
          <AnchorNotice anchor={missingAnchor} />
        </div>
      ) : null}
      <div className="markdown-columns md-paper md-paper--editor">
        <div className="md-paper__page">
          {editor ? (
            <EditorContent editor={editor} />
          ) : (
            <div className="p-6 text-sm text-[var(--color-muted)]">Connecting editor…</div>
          )}
        </div>
        <div className="md-paper__aside">
          {!readOnly ? (
            <MarkdownFormattingSidebar
              editor={editor}
              onInsertImage={openImagePicker}
              onSave={onSave}
              saving={saving}
              onDone={onDone}
            />
          ) : null}
          <DocumentOutline getContainer={outlineContainer} deps={[editor, status]} />
        </div>
      </div>
      <SlashCommandMenu state={slash.state} onSelect={slash.select} onHover={slash.setIndex} />
      {editor && !readOnly ? (
        <SelectionToolbar
          slug={slug}
          editor={editor}
          getAnchor={getAnchor}
          onPosted={onCommentPosted}
        />
      ) : null}
    </div>
  );
}
