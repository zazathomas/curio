import { useEffect, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { AlertTriangle } from 'lucide-react';
import { api, ApiError } from '../lib/api';
import { useDialogFocusRestore } from '../lib/workspaceFocus';

export interface MaxVersionsDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  slug: string;
  title: string;
  currentVersionCount: number;
  maxVersions: number | null;
  effectiveMaxVersions: number;
  onUpdated: (result: { max_versions: number | null; effective_max_versions: number; truncated_versions: number[] }) => void;
}

interface TruncationWarning {
  targetInput: number | null;
  targetLimit: number;
  currentCount: number;
  versionsToRemove: number[];
}

/**
 * Custom Radix modal for configuring per-artifact max versions (default 5, ceiling 20).
 * When lowering the cap below the current number of stored versions, shows a clear
 * confirmation warning listing the oldest versions that will be permanently removed.
 */
export function MaxVersionsDialog({
  open,
  onOpenChange,
  slug,
  title,
  currentVersionCount,
  maxVersions,
  effectiveMaxVersions,
  onUpdated,
}: MaxVersionsDialogProps) {
  const [draft, setDraft] = useState(maxVersions != null ? String(maxVersions) : '');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [warning, setWarning] = useState<TruncationWarning | null>(null);
  // Opened from a state-driven dropdown/picker, so there is no Dialog.Trigger to restore focus to.
  const focus = useDialogFocusRestore(
    '[data-testid="open-max-versions-dialog"]',
    '[data-testid="artifact-actions-menu"]',
    '[data-testid="history-max-versions-button"]',
  );

  useEffect(() => {
    if (!open) return;
    setDraft(maxVersions != null ? String(maxVersions) : '');
    setError(null);
    setWarning(null);
  }, [open, maxVersions]);

  const submit = async (truncate: boolean): Promise<void> => {
    const trimmed = draft.trim();
    const parsed = trimmed === '' ? null : Number(trimmed);
    if (parsed !== null && (!Number.isInteger(parsed) || parsed < 1 || parsed > 20)) {
      setError('Enter a whole number between 1 and 20 (or leave blank for default 5).');
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const result = await api.setMaxVersions(slug, parsed, truncate ? { truncate: true } : {});
      setWarning(null);
      onUpdated(result);
      onOpenChange(false);
    } catch (err) {
      if (err instanceof ApiError && err.status === 409 && err.code === 'truncation_required') {
        const body = err.payload as {
          current_count?: number;
          target_limit?: number;
          versions_to_remove?: number[];
        };
        setWarning({
          targetInput: parsed,
          targetLimit: body.target_limit ?? parsed ?? 5,
          currentCount: body.current_count ?? currentVersionCount,
          versionsToRemove: Array.isArray(body.versions_to_remove) ? body.versions_to_remove : [],
        });
      } else {
        setError(err instanceof ApiError ? err.message : 'Could not update version limit.');
      }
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
          data-testid="max-versions-dialog"
          className="curio-overlay-shadow fixed left-1/2 top-1/2 z-50 w-[min(28rem,calc(100vw-2rem))] -translate-x-1/2 -translate-y-1/2 border border-[var(--color-line-strong)] bg-[var(--color-surface)] p-5 text-sm text-[var(--color-ink)] outline-none"
        >
          <Dialog.Title className="font-mono text-base font-medium text-[var(--color-ink)]">
            Version limit
          </Dialog.Title>
          <Dialog.Description className="mt-1.5 text-xs text-[var(--color-muted)]">
            Configure how many versions <span className="font-medium text-[var(--color-ink)]">{title}</span> retains
            (default 5, absolute ceiling 20). Currently storing{' '}
            <span className="font-mono text-[var(--color-ink)]">{currentVersionCount}</span> of{' '}
            <span className="font-mono text-[var(--color-ink)]">{effectiveMaxVersions}</span> max.
          </Dialog.Description>

          {warning ? (
            <div
              data-testid="max-versions-truncation-warning"
              className="mt-4 space-y-3 border border-[var(--color-warning)] bg-[var(--color-warning-soft)] p-3 text-xs text-[var(--color-warning)]"
              role="alert"
            >
              <div className="flex items-start gap-2">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                <div>
                  <p className="font-medium">Older versions will be permanently truncated</p>
                  <p className="mt-1">
                    This artifact currently has <strong>{warning.currentCount}</strong> version(s). Lowering the limit
                    to <strong>{warning.targetLimit}</strong> will permanently delete the{' '}
                    <strong>{warning.versionsToRemove.length}</strong> oldest version(s):{' '}
                    <span className="font-mono">{warning.versionsToRemove.map((v) => `v${v}`).join(', ')}</span>.
                  </p>
                </div>
              </div>
              <div className="flex items-center justify-end gap-2 pt-1">
                <button
                  type="button"
                  disabled={saving}
                  data-testid="max-versions-cancel-truncate"
                  onClick={() => setWarning(null)}
                  className="border border-[var(--color-line-strong)] bg-[var(--color-surface)] px-3 py-1.5 text-xs text-[var(--color-ink)] hover:bg-[var(--color-surface-hover)] disabled:opacity-50"
                >
                  Back
                </button>
                <button
                  type="button"
                  disabled={saving}
                  data-testid="max-versions-confirm-truncate"
                  onClick={() => void submit(true)}
                  className="border border-[var(--color-danger)] bg-[var(--color-danger)] px-3 py-1.5 text-xs font-medium text-[var(--color-danger-ink)] hover:opacity-90 disabled:opacity-50"
                >
                  {saving ? 'Truncating…' : 'Truncate & save'}
                </button>
              </div>
            </div>
          ) : (
            <form
              className="mt-4 space-y-3"
              onSubmit={(event) => {
                event.preventDefault();
                void submit(false);
              }}
            >
              <label className="block text-xs font-medium text-[var(--color-ink)]" htmlFor="max-versions-modal-input">
                Max versions (1–20, leave blank for default 5)
                <input
                  id="max-versions-modal-input"
                  type="number"
                  min={1}
                  max={20}
                  value={draft}
                  onChange={(event) => setDraft(event.target.value)}
                  placeholder="5 (default)"
                  data-testid="max-versions-modal-input"
                  className="mt-1.5 w-full border border-[var(--color-line-strong)] bg-[var(--color-surface)] px-2.5 py-2 font-mono text-sm text-[var(--color-ink)]"
                />
              </label>

              {error ? (
                <p className="text-xs text-[var(--color-danger)]" role="alert">
                  {error}
                </p>
              ) : null}

              <div className="flex items-center justify-end gap-2 pt-2">
                <Dialog.Close asChild>
                  <button
                    type="button"
                    disabled={saving}
                    className="border border-[var(--color-line)] bg-[var(--color-surface)] px-3 py-1.5 text-xs text-[var(--color-ink-soft)] hover:bg-[var(--color-surface-hover)]"
                  >
                    Cancel
                  </button>
                </Dialog.Close>
                <button
                  type="submit"
                  disabled={saving}
                  data-testid="max-versions-modal-save"
                  className="border border-[var(--color-ink)] bg-[var(--color-ink)] px-3 py-1.5 text-xs font-medium text-[var(--color-ink-inverted)] hover:bg-[var(--color-ink-soft)] disabled:opacity-50"
                >
                  {saving ? 'Saving…' : 'Save limit'}
                </button>
              </div>
            </form>
          )}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
