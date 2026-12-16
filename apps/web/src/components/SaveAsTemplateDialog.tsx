import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import * as Dialog from '@radix-ui/react-dialog';
import { Check, Globe, LayoutTemplate, Lock, X } from 'lucide-react';
import { api, ApiError } from '../lib/api';
import { useDialogFocusRestore } from '../lib/workspaceFocus';

const QUICK_CATEGORIES = ['RFC', 'Dashboard', 'Design Doc', 'Slides', 'Diagram', 'Runbook', 'Tracker'];

export interface SaveAsTemplateDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  slug: string;
  initialTitle: string;
  onCreated?: (result: {
    slug: string;
    title: string;
    template_category: string | null;
    template_visibility: 'workspace' | 'shared';
  }) => void;
}

/**
 * Creates a separate, decoupled template artifact copy from an existing artifact.
 * Editing the original artifact never mutates the template copy.
 */
export function SaveAsTemplateDialog({
  open,
  onOpenChange,
  slug,
  initialTitle,
  onCreated,
}: SaveAsTemplateDialogProps) {
  const [title, setTitle] = useState(initialTitle);
  const [category, setCategory] = useState('');
  const [visibility, setVisibility] = useState<'workspace' | 'shared'>('workspace');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [created, setCreated] = useState<{
    slug: string;
    title: string;
    template_category: string | null;
    template_visibility: 'workspace' | 'shared';
  } | null>(null);
  // Openers live in dropdown menus that unmount on select; fall back to the menu launcher.
  const focus = useDialogFocusRestore(
    '[data-testid="save-as-template-menu-item"]',
    '[data-testid="artifact-more-menu"]',
    '[data-testid="library-create"]',
  );

  useEffect(() => {
    if (open) {
      setTitle(initialTitle);
      setCategory('');
      setVisibility('workspace');
      setError(null);
      setCreated(null);
    }
  }, [open, initialTitle, slug]);

  const submit = async (event: React.FormEvent): Promise<void> => {
    event.preventDefault();
    setSaving(true);
    setError(null);
    try {
      const trimmedTitle = title.trim();
      const trimmedCategory = category.trim();
      const result = await api.saveAsTemplate(slug, {
        ...(trimmedTitle ? { title: trimmedTitle } : {}),
        category: trimmedCategory || null,
        visibility,
      });
      setCreated(result);
      onCreated?.(result);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not save template.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog.Root
      open={open}
      onOpenChange={(next) => {
        if (!saving) onOpenChange(next);
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-40 bg-black/40" />
        <Dialog.Content
          {...focus}
          aria-describedby={undefined}
          data-testid="save-as-template-dialog"
          className="curio-overlay-shadow fixed left-1/2 top-1/2 z-50 w-[min(30rem,calc(100vw-2rem))] -translate-x-1/2 -translate-y-1/2 border border-[var(--color-line-strong)] bg-[var(--color-surface)] p-5 text-sm text-[var(--color-ink)] outline-none"
        >
          <div className="flex items-start justify-between gap-3">
            <div className="flex items-center gap-2">
              <LayoutTemplate className="h-4 w-4 text-[var(--color-muted)]" aria-hidden="true" />
              <Dialog.Title className="font-mono text-sm font-semibold">
                {created ? 'Template saved' : 'Save as template'}
              </Dialog.Title>
            </div>
            <Dialog.Close asChild>
              <button
                type="button"
                aria-label="Close dialog"
                className="grid h-7 w-7 place-items-center border border-transparent text-[var(--color-muted)] hover:border-[var(--color-line)] hover:text-[var(--color-ink)]"
              >
                <X className="h-4 w-4" aria-hidden="true" />
              </button>
            </Dialog.Close>
          </div>

          {created ? (
            <div className="mt-4 space-y-4" data-testid="save-as-template-success">
              <div className="flex items-start gap-2.5 border border-[var(--color-line)] bg-[var(--color-surface-weak)] p-3">
                <Check className="mt-0.5 h-4 w-4 shrink-0 text-[var(--color-ink)]" aria-hidden="true" />
                <div className="space-y-1 text-xs">
                  <p className="font-medium text-[var(--color-ink)]">{created.title}</p>
                  <p className="text-[var(--color-muted)]">
                    {created.template_visibility === 'workspace'
                      ? 'Visible to all signed-in Curio users and MCP agents under Gallery → Templates.'
                      : 'Private template copy. Share it from its Share dialog when ready.'}
                  </p>
                  <p className="text-[var(--color-muted)]">
                    Your original artifact is untouched — future edits will not affect this template.
                  </p>
                </div>
              </div>
              <div className="flex flex-wrap items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={() => onOpenChange(false)}
                  className="border border-[var(--color-line)] px-3 py-1.5 text-xs hover:bg-[var(--color-surface-hover)]"
                >
                  Done
                </button>
                <Link
                  to="/?scope=templates"
                  onClick={() => onOpenChange(false)}
                  className="border border-[var(--color-line-strong)] px-3 py-1.5 text-xs hover:bg-[var(--color-surface-hover)]"
                >
                  Browse Templates
                </Link>
                <Link
                  to={`/a/${created.slug}`}
                  onClick={() => onOpenChange(false)}
                  data-testid="open-saved-template"
                  className="border border-[var(--color-ink)] bg-[var(--color-ink)] px-3 py-1.5 text-xs font-medium text-[var(--color-ink-inverted)] hover:bg-[var(--color-ink-soft)]"
                >
                  Open template
                </Link>
              </div>
            </div>
          ) : (
            <form onSubmit={(event) => void submit(event)} className="mt-3 space-y-4">
              <Dialog.Description className="text-xs leading-relaxed text-[var(--color-muted)]">
                Creates a separate, decoupled copy as a reusable template. Continuing to edit your
                original artifact will not affect this template.
              </Dialog.Description>

              <div>
                <label className="block text-xs font-medium" htmlFor="save-template-title">
                  Template title
                </label>
                <input
                  id="save-template-title"
                  type="text"
                  value={title}
                  onChange={(event) => setTitle(event.target.value)}
                  maxLength={200}
                  required
                  data-testid="save-template-title"
                  className="mt-1 w-full border border-[var(--color-line-strong)] bg-[var(--color-surface)] px-2.5 py-1.5 text-sm text-[var(--color-ink)] outline-none focus:border-[var(--color-ink)]"
                />
              </div>

              <div>
                <label className="block text-xs font-medium" htmlFor="save-template-category">
                  Category <span className="font-normal text-[var(--color-muted)]">(optional)</span>
                </label>
                <input
                  id="save-template-category"
                  type="text"
                  value={category}
                  onChange={(event) => setCategory(event.target.value)}
                  maxLength={40}
                  placeholder="e.g. RFC, Dashboard, Runbook"
                  data-testid="save-template-category"
                  className="mt-1 w-full border border-[var(--color-line-strong)] bg-[var(--color-surface)] px-2.5 py-1.5 text-sm text-[var(--color-ink)] outline-none focus:border-[var(--color-ink)]"
                />
                <div className="mt-1.5 flex flex-wrap gap-1">
                  {QUICK_CATEGORIES.map((preset) => (
                    <button
                      key={preset}
                      type="button"
                      onClick={() => setCategory(preset)}
                      className={`border px-2 py-0.5 font-mono text-[11px] ${
                        category === preset
                          ? 'border-[var(--color-ink)] bg-[var(--color-ink)] text-[var(--color-ink-inverted)]'
                          : 'border-[var(--color-line)] bg-[var(--color-surface-weak)] text-[var(--color-ink-soft)] hover:border-[var(--color-line-strong)]'
                      }`}
                    >
                      {preset}
                    </button>
                  ))}
                </div>
              </div>

              <fieldset className="space-y-2">
                <legend className="text-xs font-medium">Who can use this template?</legend>
                <label
                  className={`flex cursor-pointer items-start gap-2.5 border p-2.5 ${
                    visibility === 'workspace'
                      ? 'border-[var(--color-ink)] bg-[var(--color-surface-weak)]'
                      : 'border-[var(--color-line)] hover:border-[var(--color-line-strong)]'
                  }`}
                >
                  <input
                    type="radio"
                    name="template-visibility"
                    value="workspace"
                    checked={visibility === 'workspace'}
                    onChange={() => setVisibility('workspace')}
                    data-testid="template-visibility-workspace"
                    className="mt-0.5"
                  />
                  <span className="min-w-0">
                    <span className="flex items-center gap-1.5 text-xs font-medium text-[var(--color-ink)]">
                      <Globe className="h-3.5 w-3.5 text-[var(--color-muted)]" aria-hidden="true" />
                      Everyone in workspace
                    </span>
                    <span className="mt-0.5 block text-xs text-[var(--color-muted)]">
                      All signed-in Curio users and MCP agents can browse and start new artifacts from it
                      without manual sharing.
                    </span>
                  </span>
                </label>

                <label
                  className={`flex cursor-pointer items-start gap-2.5 border p-2.5 ${
                    visibility === 'shared'
                      ? 'border-[var(--color-ink)] bg-[var(--color-surface-weak)]'
                      : 'border-[var(--color-line)] hover:border-[var(--color-line-strong)]'
                  }`}
                >
                  <input
                    type="radio"
                    name="template-visibility"
                    value="shared"
                    checked={visibility === 'shared'}
                    onChange={() => setVisibility('shared')}
                    data-testid="template-visibility-shared"
                    className="mt-0.5"
                  />
                  <span className="min-w-0">
                    <span className="flex items-center gap-1.5 text-xs font-medium text-[var(--color-ink)]">
                      <Lock className="h-3.5 w-3.5 text-[var(--color-muted)]" aria-hidden="true" />
                      Only people I share it with
                    </span>
                    <span className="mt-0.5 block text-xs text-[var(--color-muted)]">
                      Only you and people, folders, or groups you explicitly share the template with can
                      see or instantiate it.
                    </span>
                  </span>
                </label>
              </fieldset>

              {error ? (
                <p className="border border-[var(--color-danger)] bg-[var(--color-danger-soft)] px-3 py-2 text-xs text-[var(--color-danger)]" role="alert">
                  {error}
                </p>
              ) : null}

              <div className="flex items-center justify-end gap-2 pt-1">
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => onOpenChange(false)}
                  className="border border-[var(--color-line)] px-3 py-1.5 text-xs hover:bg-[var(--color-surface-hover)]"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={saving || !title.trim()}
                  data-testid="confirm-save-as-template"
                  className="border border-[var(--color-ink)] bg-[var(--color-ink)] px-3 py-1.5 text-xs font-medium text-[var(--color-ink-inverted)] hover:bg-[var(--color-ink-soft)] disabled:opacity-50"
                >
                  {saving ? 'Saving…' : 'Save template copy'}
                </button>
              </div>
            </form>
          )}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
