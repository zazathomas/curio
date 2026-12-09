/**
 * GFM alert blocks (`> [!NOTE]`) for the editor and the sanitized viewer (M26).
 *
 * The TipTap Markdown serializer escapes the bracket on round-trip (`> \[!NOTE\]`), so both
 * the escaped and unescaped forms are recognised. Alerts are rendered as a `0px` block with a
 * `2px` left semantic bar; the ProseMirror side is a decoration so nothing is written into the
 * shared Yjs document.
 */

export type CalloutKind = 'note' | 'tip' | 'warning' | 'important' | 'caution';

const CALLOUT_ALIASES: Record<string, CalloutKind> = {
  NOTE: 'note',
  TIP: 'tip',
  WARNING: 'warning',
  IMPORTANT: 'important',
  CAUTION: 'caution',
  // Some docs use DANGER; it renders with the caution bar rather than being dropped.
  DANGER: 'caution',
};

/** `[!NOTE]` / `\[!TIP]` / `[!warning]` at the start of a blockquote's first line. */
export function detectCallout(text: string): CalloutKind | null {
  const match = /^\s*\\?\[!([A-Za-z]+)\]?/.exec(text);
  if (!match) return null;
  const kind = CALLOUT_ALIASES[(match[1] ?? '').toUpperCase()];
  return kind ?? null;
}

/** The user-visible label for the left bar. */
export const CALLOUT_LABELS: Record<CalloutKind, string> = {
  note: 'Note',
  tip: 'Tip',
  warning: 'Warning',
  important: 'Important',
  caution: 'Caution',
};

/** Tailwind classes for the `2px` left semantic bar (0px radius, achromatic surface). */
export function calloutClass(kind: CalloutKind): string {
  if (kind === 'warning' || kind === 'caution') {
    return 'border-l-2 border-l-[var(--color-warning)] bg-[var(--color-warning-soft)]';
  }
  if (kind === 'important') {
    return 'border-l-2 border-l-[var(--color-danger)] bg-[var(--color-danger-soft)]';
  }
  if (kind === 'tip') {
    return 'border-l-2 border-l-[var(--color-success)] bg-[var(--color-success-soft)]';
  }
  return 'border-l-2 border-l-[var(--color-info)] bg-[var(--color-info-soft)]';
}
