import {
  describeRefreshFreshness,
  durationWords,
  type RefreshFreshnessInput,
  type RefreshTone,
} from '../lib/refresh';

/**
 * Living dashboard freshness bar (M28).
 *
 * Explains, in one glance, how fresh the artifact's data is against its refresh schedule: the
 * pill (overall status), the expected interval or "on demand", the last successful refresh with
 * its absolute and relative time, the outcome of the latest attempt (independently of how old the
 * last success is), and whether the data is overdue. The previous success stays on screen when a
 * later attempt fails. The page advances `now`, so labels and the overdue state update in place.
 *
 * On-demand schedules never show an expected time or an overdue state, and while the viewer is on
 * a historical snapshot of a bundle-file dashboard the bar says the latest refresh lives in the
 * latest version rather than implying the snapshot contains it.
 */

const TONE_CLASS: Record<RefreshTone, string> = {
  danger: 'border-[var(--color-danger)] bg-[var(--color-danger-soft)] text-[var(--color-danger)]',
  warning: 'border-[var(--color-warning)] bg-[var(--color-warning-soft)] text-[var(--color-warning)]',
  neutral: 'border-[var(--color-line)] bg-[var(--color-surface-weak)] text-[var(--color-ink-soft)]',
};

export interface RefreshSnapshot {
  /** Version on screen. */
  viewing: number;
  /** Version that scheduled refreshes are published into. */
  latest: number;
}

export interface RefreshFreshnessProps {
  schedule: RefreshFreshnessInput;
  /** Viewer clock; the page ticks it so the status keeps up with time without a reload. */
  now: number;
  /** Set while the viewer is on a historical snapshot of the artifact. */
  snapshot?: RefreshSnapshot | null;
  canRefresh: boolean;
  refreshing: boolean;
  onRefreshNow: () => void;
}

function iso(at: number): string {
  return new Date(at).toISOString();
}

export function RefreshFreshness({
  schedule,
  now,
  snapshot = null,
  canRefresh,
  refreshing,
  onRefreshNow,
}: RefreshFreshnessProps) {
  const freshness = describeRefreshFreshness(schedule, now);
  // Refresh now is also the half-open probe that re-enables a paused schedule (M28), so it stays
  // available while paused and is only disabled when an owner switched the schedule off.
  const probeAllowed = schedule.enabled || schedule.last_status === 'paused_error';
  // Bundle-file refreshes publish a new version, so an older snapshot cannot contain them.
  // Storage-key refreshes are read live by the artifact and are not part of any version.
  const frozenSnapshot = snapshot !== null && schedule.target_kind === 'bundle_file';

  const lastAttempt = freshness.lastAttempt;
  const failures = lastAttempt?.consecutiveFailures ?? 0;
  const failureCount = failures > 1 ? ` (${failures} in a row)` : '';

  return (
    <div
      className="flex flex-col gap-1 px-4 py-2 text-xs text-[var(--color-ink-soft)]"
      data-print-hide
      data-testid="refresh-freshness"
    >
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <span
          className={`border px-2 py-1 font-mono tracking-[0.08em] ${TONE_CLASS[freshness.tone]}`}
          data-testid="refresh-pill"
        >
          {freshness.label}
        </span>
        <span className="font-mono text-[var(--color-muted)]" data-testid="refresh-cadence">
          {schedule.connector_tool && schedule.target_key ? `${schedule.connector_tool} → ${schedule.target_key} · ` : ''}
          Refreshes {freshness.cadenceLabel}
        </span>

        <span data-testid="refresh-last-success">
          {freshness.lastSuccessAt !== null ? (
            <>
              {frozenSnapshot ? 'Latest successful refresh' : 'Last successful refresh'}{' '}
              <time dateTime={iso(freshness.lastSuccessAt)}>{freshness.lastSuccessAbsolute}</time>
              <span className="text-[var(--color-muted)]"> ({freshness.lastSuccessAgo})</span>
            </>
          ) : freshness.state === 'never_run' ? (
            'Never refreshed.'
          ) : (
            'Last successful refresh unknown: only the latest attempt is recorded, and it failed.'
          )}
        </span>

        {lastAttempt ? (
          <span data-testid="refresh-last-attempt">
            {lastAttempt.outcome === 'ok' ? (
              <>
                Last attempt: succeeded{' '}
                <time dateTime={iso(lastAttempt.at)} title={freshness.lastAttemptAbsolute ?? undefined}>
                  {freshness.lastAttemptAgo}
                </time>
              </>
            ) : lastAttempt.outcome === 'paused_error' ? (
              <span role="status">
                Last attempt: failed {freshness.lastAttemptAgo}
                {failureCount} and paused the schedule. Fix the cause, then click Refresh now to probe and re-enable.
                {lastAttempt.error ? <span className="text-[var(--color-danger)]"> — {lastAttempt.error}</span> : null}
              </span>
            ) : (
              <span role="status">
                Last attempt: failed {freshness.lastAttemptAgo}
                {failureCount}. The previous successful data is still shown.
                {lastAttempt.error ? <span className="text-[var(--color-danger)]"> — {lastAttempt.error}</span> : null}
              </span>
            )}
          </span>
        ) : freshness.state === 'never_run' ? (
          <span className="text-[var(--color-muted)]" data-testid="refresh-note">
            {freshness.cadence === 'scheduled' ? 'Waiting for the first scheduled refresh.' : 'Waiting for the first manual refresh.'}
          </span>
        ) : null}

        {freshness.dueAt !== null ? (
          <span className="text-[var(--color-muted)]" data-testid="refresh-due">
            Next refresh expected <time dateTime={iso(freshness.dueAt)}>{freshness.dueAbsolute}</time>
          </span>
        ) : null}
        {freshness.overdueByMs !== null ? (
          <span className="font-medium text-[var(--color-warning)]" data-testid="refresh-overdue">
            Overdue by {durationWords(freshness.overdueByMs)}
          </span>
        ) : null}
        {freshness.state === 'disabled' ? (
          <span className="text-[var(--color-muted)]" data-testid="refresh-note">
            Schedule is off; no refreshes until an owner re-enables it.
          </span>
        ) : null}

        {canRefresh ? (
          <button
            type="button"
            onClick={onRefreshNow}
            disabled={refreshing || !probeAllowed}
            title={probeAllowed ? undefined : 'The refresh schedule is off.'}
            className="border border-[var(--color-line)] px-2 py-1 hover:bg-[var(--color-surface-hover)] disabled:opacity-50"
            data-testid="refresh-now"
            data-touch-target
          >
            {refreshing ? 'Refreshing…' : 'Refresh now'}
          </button>
        ) : null}
      </div>

      {frozenSnapshot ? (
        <p className="text-[var(--color-muted)]" data-testid="refresh-snapshot-note">
          You are viewing snapshot <span className="font-mono text-[var(--color-ink)]">v{snapshot.viewing}</span>. Data
          refreshes publish a new version, so the latest refresh (
          <span className="font-mono text-[var(--color-ink)]">v{snapshot.latest}</span>) is not part of this snapshot.
        </p>
      ) : null}
    </div>
  );
}
