/**
 * Shared keyboard helpers (UI-UX U3/U5): single-letter shortcuts must never fire
 * while the user is typing in a form control or contenteditable region.
 */

/** True when the focused element is a text entry control that owns typed keys. */
export function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName.toLowerCase();
  return tag === 'input' || tag === 'textarea' || tag === 'select';
}
