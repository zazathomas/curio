import { useEffect, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { useDialogFocusRestore } from '../lib/workspaceFocus';

/**
 * Keyboard shortcuts sheet (UI-UX U3): press `?` outside of text inputs, or use the
 * header `?` button (`curio:open-shortcuts` event). Escape closes.
 */

interface ShortcutRow {
  keys: string;
  description: string;
}

interface ShortcutGroup {
  title: string;
  rows: ShortcutRow[];
}

const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform ?? navigator.userAgent ?? '');
const MOD = isMac ? '⌘' : 'Ctrl';

function shortcutGroups(mod: string): ShortcutGroup[] {
  return [
    {
      title: 'Navigation',
      rows: [
        { keys: `${mod} K`, description: 'Open the command palette' },
        { keys: 'F6 / Shift F6', description: 'Cycle regions: header → content → side rail' },
        { keys: '?', description: 'Show this shortcut sheet' },
      ],
    },
    {
      title: 'Artifact viewer',
      rows: [
        { keys: 'f', description: 'Toggle Focus mode (hide app chrome)' },
        { keys: 'c', description: 'Open or close the comments rail' },
        { keys: 'a', description: 'Select an area on the artifact to comment' },
        { keys: 'i', description: 'Open the artifact Inspect drawer' },
        { keys: 'e', description: 'Toggle editing (when you can edit)' },
        { keys: 'Esc', description: 'Close dialogs, drawers, or Focus mode' },
      ],
    },
    {
      title: 'Editor',
      rows: [
        { keys: `${mod} S`, description: 'Save a new version (while editing)' },
        { keys: 'Drag divider', description: 'Resize split panes; double-click resets to 50/50' },
      ],
    },
  ];
}

/** True when the focused element is a text entry control that owns typed keys. */
function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName.toLowerCase();
  return tag === 'input' || tag === 'textarea' || tag === 'select';
}

export function ShortcutsModal() {
  const [open, setOpen] = useState(false);
  const groups = shortcutGroups(MOD);
  // Opened by `?` or from the account menu, so there is no Dialog.Trigger to restore focus to.
  const focus = useDialogFocusRestore('[data-testid="nav-account"]');

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== '?') return;
      // Only outside text entry controls (UI-UX U3) and open modal dialogs.
      if (isTypingTarget(event.target)) return;
      if (document.querySelector('[role="dialog"]')) return;
      event.preventDefault();
      setOpen(true);
    };
    const onOpenEvent = (): void => setOpen(true);
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('curio:open-shortcuts', onOpenEvent);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('curio:open-shortcuts', onOpenEvent);
    };
  }, []);

  return (
    <Dialog.Root open={open} onOpenChange={setOpen}>
      <Dialog.Portal>
        <Dialog.Overlay className="curio-overlay-in fixed inset-0 z-50 bg-black/40" />
        <Dialog.Content
          {...focus}
          className="curio-overlay-shadow fixed left-1/2 top-1/2 z-50 max-h-[85vh] w-[min(32rem,calc(100vw-2rem))] -translate-x-1/2 -translate-y-1/2 overflow-y-auto border border-[var(--color-line-strong)] bg-[var(--color-surface)] p-6 focus:outline-none"
          aria-describedby={undefined}
          data-testid="shortcuts-modal"
        >
          <Dialog.Title className="font-mono text-base text-[var(--color-ink)]">Keyboard shortcuts</Dialog.Title>
          <div className="mt-4 space-y-5">
            {groups.map((group) => (
              <section key={group.title} aria-labelledby={`shortcuts-${group.title}`}>
                <h2 id={`shortcuts-${group.title}`} className="font-mono text-[11px] uppercase tracking-[0.12em] text-[var(--color-muted)]">
                  {group.title}
                </h2>
                <ul className="mt-2 space-y-1.5">
                  {group.rows.map((row) => (
                    <li key={row.keys} className="flex items-center justify-between gap-4 text-sm">
                      <span className="text-[var(--color-ink-soft)]">{row.description}</span>
                      <kbd className="shrink-0 border border-[var(--color-line)] bg-[var(--color-surface-weak)] px-2 py-1 font-mono text-xs text-[var(--color-ink)]">
                        {row.keys}
                      </kbd>
                    </li>
                  ))}
                </ul>
              </section>
            ))}
          </div>
          <Dialog.Close
            className="mt-6 min-h-[44px] w-full border border-[var(--color-ink)] bg-[var(--color-ink)] px-4 py-2 font-medium text-[var(--color-ink-inverted)] hover:bg-[var(--color-ink-soft)]"
            aria-label="Close keyboard shortcuts"
          >
            Close
          </Dialog.Close>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
