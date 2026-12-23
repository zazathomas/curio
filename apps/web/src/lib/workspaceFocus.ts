import { useRef } from 'react';

/** True when `element` can take focus right now: still in the document and rendered. */
function isFocusable(element: HTMLElement | null): element is HTMLElement {
  return Boolean(element?.isConnected && element.getClientRects().length > 0);
}

/**
 * Return keyboard focus to the control that opened an overlay.
 *
 * `fallback` selectors are used when the opener is gone — revoking a token removes its row, and
 * deleting an artifact removes its card, so the remembered launcher is detached by the time the
 * dialog closes.
 */
export function restoreOverlayFocus(opener: HTMLElement | null, ...fallback: readonly string[]): void {
  if (isFocusable(opener)) {
    opener.focus({ preventScroll: true });
    return;
  }
  for (const selector of fallback) {
    const target = document.querySelector<HTMLElement>(selector);
    if (isFocusable(target)) {
      target.focus({ preventScroll: true });
      return;
    }
  }
}

/**
 * Focus capture and restoration for a state-driven Radix dialog — one whose `open` prop comes
 * from React state and that has no `Dialog.Trigger`.
 *
 * Radix's `DialogContent` always cancels the focus scope's own unmount restore and re-focuses its
 * trigger, so without a trigger Esc or an overlay click leaves keyboard focus on `BODY`. Spread
 * the returned handlers onto `Dialog.Content`, or call `onOpenAutoFocus()` first inside a custom
 * open handler: the launch element is still focused when the mount event fires.
 */
export function useDialogFocusRestore(...fallback: readonly string[]) {
  const opener = useRef<HTMLElement | null>(null);
  return {
    onOpenAutoFocus() {
      const current = document.activeElement;
      if (current instanceof HTMLElement && current !== document.body) opener.current = current;
    },
    onCloseAutoFocus(event: Event) {
      event.preventDefault();
      restoreOverlayFocus(opener.current, ...fallback);
    },
  };
}

/** The toolbar lives in a different portal from Radix's dialog, so there is no Dialog.Trigger. */
export function useWorkspaceFocus(trigger: string) {
  const opener = useRef<HTMLElement | null>(null);
  return {
    onOpenAutoFocus() {
      const current = document.activeElement;
      // A previously dismissed dropdown may return focus to its trigger during lazy loading.
      // Only remember an actual launcher, never whichever toolbar item happened to be focused.
      if (current instanceof HTMLElement && (current.dataset.testid === trigger ||
        (trigger === 'proposals-button' && current.dataset.testid === 'propose-edit'))) opener.current = current;
    },
    onCloseAutoFocus(event: Event) {
      event.preventDefault();
      restoreOverlayFocus(opener.current, `[data-artifact-toolbar] [data-testid="${trigger}"]`);
    },
  };
}
