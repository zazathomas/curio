/** "REFRESHED 2M AGO" style labels for living dashboards (M28). */

export function relativeAgo(at: number | null | undefined, now = Date.now()): string | null {
  if (at === null || at === undefined) return null;
  const seconds = Math.max(0, Math.floor((now - at) / 1000));
  if (seconds < 60) return `${seconds}S AGO`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}M AGO`;
  if (seconds < 86_400) return `${Math.floor(seconds / 3600)}H AGO`;
  return `${Math.floor(seconds / 86_400)}D AGO`;
}

export interface RefreshStatusInput {
  last_run_at: number | null;
  last_status: string | null;
  enabled: boolean;
}

/** Monospace pill text plus a tone for the status chip. */
export function refreshPill(
  schedule: RefreshStatusInput,
  now = Date.now(),
): { label: string; tone: 'neutral' | 'warning' | 'danger' } | null {
  const ago = relativeAgo(schedule.last_run_at, now);
  if (schedule.last_status === 'paused_error') return { label: 'REFRESH PAUSED', tone: 'danger' };
  if (schedule.last_status === 'error') return { label: 'REFRESH FAILED', tone: 'danger' };
  if (ago === null) return schedule.enabled ? { label: 'NOT REFRESHED YET', tone: 'warning' } : null;
  return { label: `REFRESHED ${ago}`, tone: schedule.enabled ? 'neutral' : 'warning' };
}
