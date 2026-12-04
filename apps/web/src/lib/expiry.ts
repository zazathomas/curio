/**
 * JIT grant badge formatting (M23).
 *
 * Time-bounded grants show a sharp monospace deadline chip in the Share dialog and the
 * Inspect drawer: `EXPIRES IN 6D`, `EXPIRES IN 4H`, `EXPIRES IN 12M`, or `EXPIRED`.
 * Imports nothing so it stays usable from tests and from any editor chunk.
 */

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

export type ExpiryTone = 'neutral' | 'warning' | 'danger';

export interface ExpiryBadge {
  label: string;
  tone: ExpiryTone;
  /** Explicit deadline for the accessible description (`Jan 4, 2026, 3:04 PM`). */
  title: string;
}

/** Format a JIT deadline relative to `now`; `null` means the grant never expires. */
export function expiryBadge(expiresAt: number | null | undefined, now = Date.now()): ExpiryBadge | null {
  if (expiresAt === null || expiresAt === undefined) return null;
  const remaining = expiresAt - now;
  const title = `Expires ${new Date(expiresAt).toLocaleString()}`;
  if (remaining <= 0) return { label: 'EXPIRED', tone: 'danger', title };
  if (remaining < HOUR) {
    const minutes = Math.max(1, Math.floor(remaining / MINUTE));
    return { label: `EXPIRES IN ${minutes}M`, tone: 'danger', title };
  }
  if (remaining < DAY) {
    return { label: `EXPIRES IN ${Math.floor(remaining / HOUR)}H`, tone: 'warning', title };
  }
  return { label: `EXPIRES IN ${Math.floor(remaining / DAY)}D`, tone: 'neutral', title };
}

/** Tailwind classes for the badge tone; keeps every chip `0px` and hairline-bordered. */
export function expiryBadgeClass(tone: ExpiryTone): string {
  if (tone === 'danger') return 'border-[var(--color-danger)] bg-[var(--color-danger-soft)] text-[var(--color-danger)]';
  if (tone === 'warning') return 'border-[var(--color-warning)] bg-[var(--color-warning-soft)] text-[var(--color-warning)]';
  return 'border-[var(--color-line)] bg-[var(--color-surface-weak)] text-[var(--color-ink-soft)]';
}

/** Count of grants that expire within `withinMs` (used by the Inspect drawer summary). */
export function expiringSoon<T extends { expires_at: number | null; status: string }>(
  grants: T[],
  withinMs = 7 * DAY,
  now = Date.now(),
): T[] {
  return grants.filter(
    (grant) =>
      grant.status !== 'revoked' &&
      grant.status !== 'expired' &&
      grant.expires_at !== null &&
      grant.expires_at > now &&
      grant.expires_at - now <= withinMs,
  );
}
