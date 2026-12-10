import * as Dialog from '@radix-ui/react-dialog';
import { AlertTriangle } from 'lucide-react';

/**
 * Reusable accessible confirmation modal for destructive or irreversible actions (flat design:
 * hairline borders, monospace title, inverted-ink or danger confirm button).
 *
 * It owns only presentation: the caller passes `onConfirm` (which may be async) and flips
 * `busy` while the action runs. While busy, Cancel, Escape, and the overlay are inert so the
 * dialog cannot be dismissed mid-action. Nothing here talks to the API.
 */

export interface ConfirmActionDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  /** One sentence explaining what the action does (also the dialog's accessible description). */
  description: string;
  /** Optional structured content: the affected rows, warning callouts, a reason field… */
  details?: React.ReactNode;
  confirmLabel: string;
  /** Label while `busy` is true; defaults to `<confirmLabel>…`. */
  busyLabel?: string;
  cancelLabel?: string;
  /** `danger` renders the confirm button in the danger tone; `default` uses inverted ink. */
  tone?: 'danger' | 'default';
  busy?: boolean;
  onConfirm: () => void | Promise<void>;
  /** Prefix for `data-testid`s (`-dialog`, `-title`, `-description`, `-details`, `-cancel`, `-confirm`). */
  testIdPrefix?: string;
}

export function ConfirmActionDialog({
  open,
  onOpenChange,
  title,
  description,
  details,
  confirmLabel,
  busyLabel,
  cancelLabel = 'Cancel',
  tone = 'default',
  busy = false,
  onConfirm,
  testIdPrefix = 'confirm-action',
}: ConfirmActionDialogProps) {
  return (
    <Dialog.Root
      open={open}
      onOpenChange={(next) => {
        // The dialog stays put until the confirmed action has settled.
        if (busy) return;
        onOpenChange(next);
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-40 bg-black/40" />
        <Dialog.Content
          data-testid={`${testIdPrefix}-dialog`}
          aria-busy={busy || undefined}
          className="curio-overlay-shadow fixed left-1/2 top-1/2 z-50 w-[min(28rem,calc(100vw-2rem))] -translate-x-1/2 -translate-y-1/2 border border-[var(--color-line-strong)] bg-[var(--color-surface)] p-5 text-sm text-[var(--color-ink)] outline-none"
        >
          <div className="flex items-start gap-2">
            {tone === 'danger' ? (
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-[var(--color-danger)]" aria-hidden="true" />
            ) : null}
            <Dialog.Title
              data-testid={`${testIdPrefix}-title`}
              className="font-mono text-base font-medium text-[var(--color-ink)]"
            >
              {title}
            </Dialog.Title>
          </div>
          <Dialog.Description
            data-testid={`${testIdPrefix}-description`}
            className="mt-2 text-xs text-[var(--color-muted)]"
          >
            {description}
          </Dialog.Description>

          {details ? (
            <div
              data-testid={`${testIdPrefix}-details`}
              className="mt-4 border border-[var(--color-line)] bg-[var(--color-surface-weak)] p-3 text-xs text-[var(--color-ink-soft)]"
            >
              {details}
            </div>
          ) : null}

          <div className="mt-5 flex items-center justify-end gap-2">
            <Dialog.Close asChild>
              <button
                type="button"
                disabled={busy}
                data-testid={`${testIdPrefix}-cancel`}
                className="border border-[var(--color-line)] bg-[var(--color-surface)] px-3 py-1.5 text-xs text-[var(--color-ink-soft)] hover:bg-[var(--color-surface-hover)] disabled:opacity-50"
              >
                {cancelLabel}
              </button>
            </Dialog.Close>
            <button
              type="button"
              disabled={busy}
              onClick={() => void onConfirm()}
              data-testid={`${testIdPrefix}-confirm`}
              className={
                tone === 'danger'
                  ? 'border border-[var(--color-danger)] bg-[var(--color-danger)] px-3 py-1.5 text-xs font-medium text-[var(--color-danger-ink)] hover:opacity-90 disabled:opacity-50'
                  : 'border border-[var(--color-ink)] bg-[var(--color-ink)] px-3 py-1.5 text-xs font-medium text-[var(--color-ink-inverted)] hover:bg-[var(--color-ink-soft)] disabled:opacity-50'
              }
            >
              {busy ? busyLabel ?? `${confirmLabel}…` : confirmLabel}
            </button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
