import { useRef } from 'react';

/** The toolbar lives in a different portal from Radix's dialog, so there is no Dialog.Trigger. */
export function useWorkspaceFocus(trigger: string) {
  const opener = useRef<HTMLElement | null>(null);
  return {
    onOpenAutoFocus() {
      const current = document.activeElement;
      // A previously dismissed dropdown may return focus to its chevron during lazy loading.
      // Only remember an actual launcher, never whichever toolbar item happened to be focused.
      if (current instanceof HTMLElement && (current.dataset.testid === trigger ||
        (trigger === 'proposals-button' && current.dataset.testid === 'propose-edit'))) opener.current = current;
    },
    onCloseAutoFocus(event: Event) {
      event.preventDefault();
      const previous = opener.current;
      const target = previous?.isConnected && previous.getClientRects().length
        ? previous
        : document.querySelector<HTMLElement>(`[data-artifact-toolbar] [data-testid="${trigger}"]`);
      target?.focus({ preventScroll: true });
    },
  };
}
