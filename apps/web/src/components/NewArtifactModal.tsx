import { useEffect, useRef, useState } from 'react';
import { CurioSelect } from './CurioSelect';
import * as Dialog from '@radix-ui/react-dialog';
import { api, ApiError, type ArtifactSummary } from '../lib/api';
import { useDialogFocusRestore } from '../lib/workspaceFocus';

/** Templates shown at once; search narrows across all of them on the server. */
const TEMPLATE_RESULTS = 24;

export interface NewArtifactModalProps {
  onClose: () => void;
  onCreated: (slug: string) => void;
}

const STARTERS: { id: string; label: string; type: string; language?: string; content: string }[] = [
  {
    id: 'markdown',
    label: 'Markdown document',
    type: 'text/markdown',
    content: '# Untitled document\n\nStart writing. Headings, lists, tables, code, Mermaid diagrams and $math$ all render.\n',
  },
  {
    id: 'csv',
    label: 'CSV table',
    type: 'text/csv',
    content: 'name,status,owner\nexample,planned,you\n',
  },
  {
    id: 'html',
    label: 'HTML page',
    type: 'text/html',
    content:
      '<!doctype html>\n<html lang="en">\n<head><meta charset="utf-8"><title>Prototype</title></head>\n<body class="p-8 font-sans">\n  <h1 class="text-2xl font-semibold">Prototype</h1>\n  <p class="text-slate-600">Tailwind classes work offline via the vendored runtime.</p>\n</body>\n</html>\n',
  },
  {
    id: 'svg',
    label: 'SVG image',
    type: 'image/svg+xml',
    content:
      '<svg xmlns="http://www.w3.org/2000/svg" width="320" height="180" viewBox="0 0 320 180">\n  <rect width="320" height="180" fill="#f5f5f5"/>\n  <circle cx="160" cy="90" r="48" fill="#3b5cf6"/>\n</svg>\n',
  },
  {
    id: 'mermaid',
    label: 'Mermaid diagram',
    type: 'application/vnd.curio.mermaid',
    content: 'flowchart LR\n  agent[Agent] --> curio[(Curio)]\n  curio --> human[Human]\n',
  },
  {
    id: 'code',
    label: 'Code snippet',
    type: 'application/vnd.curio.code',
    language: 'typescript',
    content: 'export function greet(name: string): string {\n  return `Hello, ${name}`;\n}\n',
  },
  {
    id: 'json',
    label: 'JSON',
    type: 'application/json',
    content: `${JSON.stringify({ name: 'example', status: 'draft', items: ['one', 'two'] }, null, 2)}\n`,
  },
  {
    id: 'slides',
    label: 'Slides',
    type: 'application/vnd.curio.slides',
    content:
      '# Slide 1\n\nOpening thesis.\n\n<!-- notes: Speaker notes go here. -->\n\n---\n\n# Slide 2\n\n- Key point A\n- Key point B\n',
  },
  {
    id: 'excalidraw',
    label: 'Excalidraw',
    type: 'application/vnd.excalidraw+json',
    content: `${JSON.stringify(
      {
        type: 'excalidraw',
        version: 2,
        elements: [],
        appState: { viewBackgroundColor: '#ffffff' },
      },
      null,
      2,
    )}\n`,
  },
  {
    id: 'react',
    label: 'React (TSX)',
    type: 'application/vnd.curio.react',
    content:
      "import { useState } from 'react';\n\nexport default function App() {\n  const [count, setCount] = useState(0);\n  return (\n    <div className=\"p-8 font-sans\">\n      <h1 className=\"text-2xl font-semibold\">Interactive Artifact</h1>\n      <p className=\"mt-2 text-slate-600\">Count: {count}</p>\n      <button\n        type=\"button\"\n        onClick={() => setCount((c) => c + 1)}\n        className=\"mt-4 border px-3 py-1.5 text-sm\"\n      >\n        Increment\n      </button>\n    </div>\n  );\n}\n",
  },
  {
    id: 'plain',
    label: 'Plain text',
    type: 'text/plain',
    content: '',
  },
  {
    id: 'board',
    label: 'Task board',
    type: 'application/vnd.curio.board+json',
    content: JSON.stringify(
      {
        version: 1,
        columns: [
          { id: 'backlog', title: 'Backlog' },
          { id: 'todo', title: 'To Do' },
          { id: 'in_progress', title: 'In Progress' },
          { id: 'in_review', title: 'In Review' },
          { id: 'done', title: 'Done' },
        ],
        cards: [
          {
            id: 'card-1',
            column_id: 'todo',
            title: 'Draft architecture summary',
            description: 'Summarize key decisions and link the resulting Curio artifact.',
            assignee: '@pi',
            priority: 'medium',
            tags: ['planning'],
            links: [],
          },
        ],
      },
      null,
      2,
    ),
  },
];

/** Human artifact creation (WEB-5): Markdown, CSV, or paste an HTML/SVG/Mermaid source. */
export function NewArtifactModal({ onClose, onCreated }: NewArtifactModalProps) {
  const [starter, setStarter] = useState(STARTERS[0]!);
  const [title, setTitle] = useState('');
  const [content, setContent] = useState(starter.content);
  const [capabilities, setCapabilities] = useState<string[]>([]);
  const [expiresInHours, setExpiresInHours] = useState<string>('never');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [images, setImages] = useState<File[]>([]);
  const [uploadNotice, setUploadNotice] = useState<string | null>(null);
  /** M27: organization templates the caller can start from. */
  const [templates, setTemplates] = useState<ArtifactSummary[]>([]);
  /** Whether any template exists at all, so the section stays visible while a search is empty. */
  const [hasTemplates, setHasTemplates] = useState(false);
  const [templateQuery, setTemplateQuery] = useState('');
  const [templatesLoading, setTemplatesLoading] = useState(false);
  const titleRef = useRef<HTMLInputElement | null>(null);
  // Mounted by GalleryPage from state, so there is no Dialog.Trigger to restore focus to.
  const focus = useDialogFocusRestore('[data-testid="library-create"]');

  // M27: templates the caller can read become one-click starting points. Search runs on the
  // server across every template the caller can read (title and content index), not just the
  // first page, debounced so typing stays responsive.
  useEffect(() => {
    let cancelled = false;
    const query = templateQuery.trim();
    setTemplatesLoading(true);
    const timer = window.setTimeout(
      () => {
        api
          .listArtifacts({ scope: 'templates', limit: TEMPLATE_RESULTS, ...(query ? { query } : {}) })
          .then((result) => {
            if (cancelled) return;
            setTemplates(result.artifacts);
            if (!query) setHasTemplates(result.artifacts.length > 0);
            else if (result.artifacts.length > 0) setHasTemplates(true);
          })
          .catch(() => {
            if (!cancelled) setTemplates([]);
          })
          .finally(() => {
            if (!cancelled) setTemplatesLoading(false);
          });
      },
      query ? 200 : 0,
    );
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [templateQuery]);

  const submit = async (event: React.FormEvent): Promise<void> => {
    event.preventDefault();
    const trimmedTitle = title.trim();
    if (!trimmedTitle) {
      setError('Title is required.');
      titleRef.current?.focus();
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const ttlHours = expiresInHours === 'never' ? null : Number(expiresInHours);
      const result = await api.createArtifact({
        title: trimmedTitle,
        type: starter.type,
        content,
        ...(starter.language ? { language: starter.language } : {}),
        ...(capabilities.length > 0 ? { capabilities } : {}),
        ...(ttlHours ? { expires_in_hours: ttlHours } : {}),
      });

      // CM-7: attachments go through the sniffing/re-encoding pipeline after creation.
      if (starter.id === 'markdown' && images.length > 0) {
        let appended = '';
        for (const file of images) {
          setUploadNotice(`Uploading ${file.name}…`);
          const { asset } = await api.uploadAsset(result.slug, file);
          appended += `\n\n![${asset.filename}](${asset.url})`;
        }
        if (appended.length > 0) {
          await api.updateArtifact(result.slug, {
            content: `${content}${appended}`,
            parent_version: result.version,
            change_note: 'Added uploaded images',
          });
        }
      }
      onCreated(result.slug);
    } catch (err) {
      if (err instanceof ApiError) setError(err.message);
      else setError('Could not create the artifact.');
    } finally {
      setBusy(false);
    }
  };

  const instantiate = async (templateSlug: string): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      const result = await api.instantiate(templateSlug, title.trim() ? { title: title.trim() } : {});
      onCreated(result.slug);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not start from that template.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog.Root
      open={true}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-40 bg-black/30" />
        <Dialog.Content
          data-new-artifact
          aria-describedby={undefined}
          onEscapeKeyDown={(event) => {
            // Escape in a non-empty template search clears it instead of closing the dialog.
            const target = document.activeElement as HTMLElement | null;
            if (templateQuery && target?.dataset.testid === 'template-search') {
              event.preventDefault();
              setTemplateQuery('');
            }
          }}
          onOpenAutoFocus={(event) => {
            // Capture the launcher before the title field takes focus.
            focus.onOpenAutoFocus();
            event.preventDefault();
            titleRef.current?.focus();
          }}
          onCloseAutoFocus={focus.onCloseAutoFocus}
          className="curio-card curio-overlay-shadow fixed left-1/2 top-1/2 z-50 max-h-[90dvh] w-[min(42rem,calc(100vw-2rem))] -translate-x-1/2 -translate-y-1/2 overflow-y-auto border border-[var(--color-line-strong)] bg-[var(--color-surface)] p-6 outline-none"
        >
          <Dialog.Title className="text-lg text-[var(--color-ink)]">
            New artifact
          </Dialog.Title>
        <p className="mt-1 text-sm text-[var(--color-muted)]">
          Create a document directly. Agents publish richer artifacts (React, bundles) through MCP.
        </p>
        {hasTemplates ? (
          <section className="mt-4 border border-[var(--color-line)] p-3" aria-labelledby="start-from-template">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3
                id="start-from-template"
                className="font-mono text-[11px] uppercase tracking-[0.12em] text-[var(--color-muted)]"
              >
                Start from a template
              </h3>
              <input
                type="search"
                value={templateQuery}
                onChange={(event) => setTemplateQuery(event.target.value)}
                onKeyDown={(event) => {
                  // Escape clears the search first instead of closing the dialog.
                  if (event.key === 'Escape' && templateQuery) {
                    event.preventDefault();
                    event.stopPropagation();
                    setTemplateQuery('');
                  }
                }}
                placeholder="Search templates…"
                aria-label="Search templates"
                aria-controls="template-starters"
                data-testid="template-search"
                className="min-w-0 flex-1 border border-[var(--color-line)] bg-[var(--color-surface)] px-2 py-1 text-xs outline-none focus:border-[var(--color-accent)] sm:max-w-60"
              />
            </div>
            <p className="sr-only" role="status" aria-live="polite">
              {templatesLoading ? '' : `${templates.length} ${templates.length === 1 ? 'template' : 'templates'}`}
            </p>
            {templates.length === 0 && !templatesLoading ? (
              <p className="mt-2 text-xs text-[var(--color-muted)]" data-testid="template-search-empty">
                No templates match “{templateQuery.trim()}”.
              </p>
            ) : null}
            <ul id="template-starters" className="mt-2 flex max-h-48 flex-wrap gap-2 overflow-y-auto" data-testid="template-starters">
              {templates.map((template) => (
                <li key={template.slug}>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void instantiate(template.slug)}
                    className="border border-[var(--color-line)] px-2 py-1 text-left text-xs hover:bg-[var(--color-surface-hover)] disabled:opacity-60"
                    data-testid={`template-starter-${template.slug}`}
                  >
                    <span className="block max-w-40 truncate font-medium">{template.title}</span>
                    <span className="block font-mono text-[10px] uppercase tracking-[0.08em] text-[var(--color-muted)]">
                      {template.type}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          </section>
        ) : null}

        <form className="mt-4 space-y-4" onSubmit={(event) => void submit(event)}>
          <div className="flex flex-wrap gap-2">
            {STARTERS.map((option) => (
              <button
                key={option.id}
                type="button"
                onClick={() => {
                  setStarter(option);
                  setContent(option.content);
                }}
                className={`border px-3 py-1.5 text-sm ${
                  starter.id === option.id
                    ? 'border-[var(--color-primary)] bg-[var(--color-primary)] font-medium text-[var(--color-on-primary)]'
                    : 'border-[var(--color-line)] text-[var(--color-ink)] hover:bg-[var(--color-surface-hover)]'
                }`}
              >
                {option.label}
              </button>
            ))}
          </div>

          <div>
            <label className="block text-sm font-medium" htmlFor="new-artifact-name">
              Title
            </label>
            <input
              id="new-artifact-name"
              ref={titleRef}
              value={title}
              aria-invalid={error === 'Title is required.' ? true : undefined}
              onChange={(event) => {
                const next = event.target.value;
                setTitle(next);
                if (error === 'Title is required.' && next.trim().length > 0) {
                  setError(null);
                }
              }}
              className="mt-1 w-full border border-[var(--color-line-strong)] bg-[var(--color-surface)] px-3 py-2 text-sm text-[var(--color-ink)]"
              placeholder="Deploy review"
            />
          </div>

          <div>
            <label className="block text-sm font-medium" htmlFor="new-artifact-content">
              Content
            </label>
            <textarea
              id="new-artifact-content"
              value={content}
              onChange={(event) => setContent(event.target.value)}
              rows={8}
              spellCheck={false}
              className="mt-1 w-full border border-[var(--color-line-strong)] bg-[var(--color-surface)] px-3 py-2 font-mono text-xs text-[var(--color-ink)]"
            />
          </div>

          {starter.id === 'markdown' ? (
            <div className="text-sm">
              <label className="block font-medium" htmlFor="new-artifact-images">
                Attach images (optional)
              </label>
              <input
                id="new-artifact-images"
                type="file"
                multiple
                accept="image/png,image/jpeg,image/webp,image/gif,image/svg+xml"
                onChange={(event) => setImages(Array.from(event.target.files ?? []))}
                className="mt-1 w-full text-xs"
              />
              <p className="mt-1 text-xs text-[var(--color-muted)]">
                Uploads are sniffed by magic bytes, re-encoded to strip metadata, and inserted as Markdown images.
              </p>
            </div>
          ) : null}

          {uploadNotice ? (
            <p className="text-xs text-[var(--color-muted)]" role="status">
              {uploadNotice}
            </p>
          ) : null}

          <div className="text-sm">
            <label className="block font-medium" htmlFor="new-artifact-expiry">
              Auto-expire
            </label>
            <CurioSelect
              id="new-artifact-expiry"
              aria-label="Auto-expire"
              value={expiresInHours}
              onChange={(val) => setExpiresInHours(val)}
              data-testid="new-artifact-expiry"
              options={[
                { value: 'never', label: 'Never' },
                { value: '1', label: '1 hour' },
                { value: '24', label: '24 hours' },
                { value: '168', label: '7 days' },
                { value: '720', label: '30 days' },
              ]}
              className="mt-1 w-full text-sm"
            />
            <p className="mt-1 text-xs text-[var(--color-muted)]">
              Optional TTL. Expired artifacts are soft-deleted automatically (unless protected by legal hold).
            </p>
          </div>

          <fieldset className="text-sm">
            <legend className="font-medium">Capabilities</legend>
            <label className="mt-1 flex items-center gap-2">
              <input
                type="checkbox"
                checked={capabilities.includes('downloads')}
                onChange={(event) =>
                  setCapabilities(event.target.checked ? [...capabilities, 'downloads'] : capabilities.filter((cap) => cap !== 'downloads'))
                }
              />
              <span>
                <code>downloads</code> — allows <code>window.curio.download()</code> in the sandbox
              </span>
            </label>
          </fieldset>

          {error ? (
            <p className="border border-[var(--color-danger)] bg-[var(--color-danger-soft)] px-3 py-2 text-sm text-[var(--color-danger)]" role="alert">
              {error}
            </p>
          ) : null}

          <div className="flex justify-end gap-2">
            <button type="button" onClick={onClose} className="border border-[var(--color-line)] px-3 py-2 text-sm text-[var(--color-ink)] hover:bg-[var(--color-surface-hover)]">
              Cancel
            </button>
            <button type="submit" disabled={busy} className="border border-[var(--color-primary)] bg-[var(--color-primary)] px-4 py-2 text-sm font-medium text-[var(--color-on-primary)] hover:bg-[var(--color-primary-strong)] disabled:opacity-60">
              {busy ? 'Creating…' : 'Create artifact'}
            </button>
          </div>
        </form>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
