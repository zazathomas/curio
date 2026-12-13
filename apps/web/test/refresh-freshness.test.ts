import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { RefreshFreshness, type RefreshFreshnessProps } from '../src/components/RefreshFreshness';
import {
  applyRefreshStatusEvent,
  describeRefreshFreshness,
  formatInterval,
  reconcileRefreshSchedule,
  refreshOverdueGraceMs,
  refreshPill,
  type RefreshFreshnessInput,
} from '../src/lib/refresh';

/**
 * Scheduled data freshness (M28): the viewer explains how old the artifact's data is against
 * its refresh schedule. Every boundary below is pinned to a fixed clock.
 */

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** Dec 8, 2026, 10:15:00 UTC. */
const T0 = Date.UTC(2026, 11, 8, 10, 15, 0);
const iso = (at: number): string => new Date(at).toISOString();

function schedule(overrides: Partial<RefreshFreshnessInput> = {}): RefreshFreshnessInput {
  return {
    last_run_at: null,
    last_status: null,
    last_error: null,
    enabled: true,
    interval_seconds: 60,
    connector_tool: 'prometheus/get_service_metrics',
    target_key: 'metrics',
    target_kind: 'storage_key',
    ...overrides,
  };
}

function explain(schedule: RefreshFreshnessInput, now: number) {
  return describeRefreshFreshness(schedule, now, { formatAbsolute: iso });
}

describe('refresh freshness: expected interval', () => {
  it('is fresh through the interval and its scheduling grace, then overdue', () => {
    const grace = refreshOverdueGraceMs(60);
    expect(grace).toBe(11_000); // 10 % jitter + the 5 s scheduler tick
    expect(refreshOverdueGraceMs(300)).toBe(35_000);

    const healthy = schedule({ last_run_at: T0, last_status: 'ok' });
    const beforeDue = explain(healthy, T0 + 60_000 - 1);
    expect(beforeDue.state).toBe('fresh');
    expect(beforeDue.label).toBe('REFRESHED 59S AGO');
    expect(beforeDue.tone).toBe('neutral');
    expect(beforeDue.dueAt).toBe(T0 + 60_000);
    expect(beforeDue.overdueByMs).toBeNull();

    // Due exactly one interval later, and through the last millisecond of the grace window: not yet overdue.
    expect(explain(healthy, T0 + 60_000).state).toBe('fresh');
    expect(explain(healthy, T0 + 60_000 + grace).state).toBe('fresh');

    const overdue = explain(healthy, T0 + 60_000 + grace + 1);
    expect(overdue.state).toBe('overdue');
    expect(overdue.label).toBe('REFRESH OVERDUE');
    expect(overdue.tone).toBe('warning');
    expect(overdue.dueAt).toBe(T0 + 60_000);
    expect(overdue.overdueByMs).toBe(grace + 1);
  });

  it('shows the absolute and relative time of the last success and the expected next run', () => {
    const freshness = explain(schedule({ last_run_at: T0, last_status: 'ok' }), T0 + 2 * MINUTE);
    expect(freshness.lastSuccessAt).toBe(T0);
    expect(freshness.lastSuccessAbsolute).toBe('2026-12-08T10:15:00.000Z');
    expect(freshness.lastSuccessAgo).toBe('2 minutes ago');
    expect(freshness.lastAttemptAgo).toBe('2 minutes ago');
    expect(freshness.lastAttemptAbsolute).toBe('2026-12-08T10:15:00.000Z');
    expect(freshness.dueAbsolute).toBe('2026-12-08T10:16:00.000Z');
    expect(freshness.cadence).toBe('scheduled');
    expect(freshness.cadenceLabel).toBe('every 1m');
    expect(freshness.successUnknown).toBe(false);
  });

  it('never fabricates an expectation for on-demand schedules', () => {
    const manual = schedule({ last_run_at: T0, last_status: 'ok', interval_seconds: 0 });
    const freshness = explain(manual, T0 + 90 * DAY);
    expect(freshness.cadence).toBe('on_demand');
    expect(freshness.cadenceLabel).toBe('on demand');
    expect(freshness.state).toBe('fresh');
    expect(freshness.label).toBe('REFRESHED 90D AGO');
    expect(freshness.tone).toBe('neutral');
    expect(freshness.dueAt).toBeNull();
    expect(freshness.overdueByMs).toBeNull();
  });

  it('formats intervals, durations, and ages in whole units', () => {
    expect(formatInterval(60)).toBe('1m');
    expect(formatInterval(300)).toBe('5m');
    expect(formatInterval(3600)).toBe('1h');
    expect(formatInterval(90)).toBe('90s');
    const base = schedule({ last_run_at: T0, last_status: 'ok' });
    expect(explain(base, T0 + 5_000).lastSuccessAgo).toBe('just now');
    expect(explain(base, T0 + MINUTE).lastSuccessAgo).toBe('1 minute ago');
    expect(explain(base, T0 + 3 * HOUR).lastSuccessAgo).toBe('3 hours ago');
  });
});

describe('refresh freshness: failure after success', () => {
  const success = reconcileRefreshSchedule(schedule({ last_run_at: T0, last_status: 'ok' }), null)!;
  const failed = applyRefreshStatusEvent(success, {
    status: 'error',
    last_run_at: T0 + MINUTE,
    error: 'Connector "prometheus" reported an error for "get_service_metrics". Nothing was retried.',
  })!;

  it('keeps the previous success visible when a later attempt fails', () => {
    const freshness = explain(failed, T0 + MINUTE + SECOND);
    expect(freshness.state).toBe('failing');
    expect(freshness.label).toBe('REFRESH FAILED');
    expect(freshness.tone).toBe('danger');
    expect(failed.enabled).toBe(true); // still retrying with backoff
    expect(freshness.lastSuccessAt).toBe(T0);
    expect(freshness.lastSuccessAbsolute).toBe('2026-12-08T10:15:00.000Z');
    expect(freshness.lastSuccessAgo).toBe('1 minute ago');
    expect(freshness.lastAttempt).toEqual({
      outcome: 'error',
      at: T0 + MINUTE,
      error: 'Connector "prometheus" reported an error for "get_service_metrics". Nothing was retried.',
      consecutiveFailures: 1,
    });
    expect(freshness.lastAttemptAgo).toBe('just now');
    // The data is only a second past due; the last attempt outcome is reported regardless.
    expect(freshness.overdueByMs).toBeNull();
    expect(freshness.dueAt).toBeNull();
  });

  it('reports the data as overdue against the kept success while attempts keep failing', () => {
    const freshness = explain(failed, T0 + MINUTE + refreshOverdueGraceMs(60) + 29_000);
    expect(freshness.state).toBe('failing');
    expect(freshness.label).toBe('REFRESH FAILED');
    // Measured from the kept success: one interval, the grace, and 29 s more.
    expect(freshness.overdueByMs).toBe(refreshOverdueGraceMs(60) + 29_000);
    expect(freshness.dueAt).toBeNull();
  });

  it('pauses (circuit breaker) without losing the success, and re-enables on a successful probe', () => {
    const paused = applyRefreshStatusEvent(failed, {
      status: 'paused_error',
      last_run_at: T0 + 2 * MINUTE,
      error: 'Connector "prometheus" is not available on this deployment.',
    })!;
    expect(paused.enabled).toBe(false);
    const freshness = explain(paused, T0 + 2 * MINUTE + 10 * SECOND);
    expect(freshness.state).toBe('paused');
    expect(freshness.label).toBe('REFRESH PAUSED');
    expect(freshness.tone).toBe('danger');
    expect(freshness.lastSuccessAt).toBe(T0);
    expect(freshness.lastSuccessAgo).toBe('2 minutes ago');
    expect(freshness.lastAttempt?.consecutiveFailures).toBe(2);
    // Nothing is scheduled while paused, so nothing is overdue.
    expect(freshness.dueAt).toBeNull();
    expect(freshness.overdueByMs).toBeNull();

    const probed = applyRefreshStatusEvent(paused, { status: 'ok', last_run_at: T0 + 200_000, error: null })!;
    expect(probed.enabled).toBe(true);
    expect(probed.consecutive_failures).toBe(0);
    const recovered = explain(probed, T0 + 200_000);
    expect(recovered.state).toBe('fresh');
    expect(recovered.label).toBe('REFRESHED 0S AGO');
    expect(recovered.lastSuccessAt).toBe(T0 + 200_000);
    expect(recovered.dueAt).toBe(T0 + 260_000);
  });

  it('keeps the remembered success across a reload that reports the failure', () => {
    const reloaded = reconcileRefreshSchedule(
      schedule({
        last_run_at: T0 + MINUTE,
        last_status: 'error',
        last_error: 'Connector "prometheus" reported an error',
        consecutive_failures: 3,
      }),
      failed,
    )!;
    expect(reloaded.last_success_at).toBe(T0);
    expect(explain(reloaded, T0 + 2 * MINUTE).lastSuccessAt).toBe(T0);

    // A reload that reports a success moves the remembered success to it.
    const afterSuccess = reconcileRefreshSchedule(schedule({ last_run_at: T0 + 300_000, last_status: 'ok' }), failed)!;
    expect(afterSuccess.last_success_at).toBe(T0 + 300_000);
    expect(afterSuccess.consecutive_failures).toBe(0);
    expect(reconcileRefreshSchedule(null, failed)).toBeNull();
  });

  it('uses the persisted timestamp after a full reload, and honors an explicit unknown', () => {
    const row = schedule({ last_run_at: T0 + MINUTE, last_status: 'error', last_success_at: T0 });
    expect(reconcileRefreshSchedule(row, null)?.last_success_at).toBe(T0);
    expect(reconcileRefreshSchedule({ ...row, last_success_at: null }, row)?.last_success_at).toBeNull();
  });

  it('reports the success as unknown when the first load already shows a failure', () => {
    const loaded = reconcileRefreshSchedule(
      schedule({ last_run_at: T0 + MINUTE, last_status: 'error', last_error: 'upstream timed out', consecutive_failures: 2 }),
      null,
    )!;
    expect(loaded.last_success_at).toBeNull();
    const freshness = explain(loaded, T0 + 2 * MINUTE);
    expect(freshness.state).toBe('failing');
    expect(freshness.successUnknown).toBe(true);
    expect(freshness.lastSuccessAt).toBeNull();
    expect(freshness.lastSuccessAgo).toBeNull();
    expect(freshness.lastSuccessAbsolute).toBeNull();
    expect(freshness.lastAttempt?.consecutiveFailures).toBe(2);
    // Without a success there is nothing to measure the interval against.
    expect(freshness.dueAt).toBeNull();
    expect(freshness.overdueByMs).toBeNull();
  });

  it('counts live failures once per run and ignores malformed frames', () => {
    expect(applyRefreshStatusEvent(success, { status: 'error', last_run_at: T0 + MINUTE })!.consecutive_failures).toBe(1);
    expect(failed.consecutive_failures).toBe(1);
    // The same frame delivered twice is a no-op (not a second failure, not a re-render) ...
    expect(applyRefreshStatusEvent(failed, { status: 'error', last_run_at: T0 + MINUTE, error: failed.last_error })).toBe(failed);
    // ... while a corrected error text for the same run is applied without counting another failure.
    const corrected = applyRefreshStatusEvent(failed, { status: 'error', last_run_at: T0 + MINUTE, error: 'upstream 503' })!;
    expect(corrected.last_error).toBe('upstream 503');
    expect(corrected.consecutive_failures).toBe(1);
    expect(applyRefreshStatusEvent(failed, { status: 'rebooting', last_run_at: T0 + MINUTE })).toBe(failed);
    expect(applyRefreshStatusEvent(failed, {})).toBe(failed);
    expect(applyRefreshStatusEvent(null, { status: 'ok', last_run_at: T0 })).toBeNull();
  });
});

describe('refresh freshness: never run, switched off, and unknown', () => {
  it('distinguishes a scheduled dashboard that has never refreshed from an on-demand one', () => {
    const scheduled = explain(schedule(), T0);
    expect(scheduled.state).toBe('never_run');
    expect(scheduled.label).toBe('NOT REFRESHED YET');
    expect(scheduled.tone).toBe('warning');
    expect(scheduled.cadenceLabel).toBe('every 1m');
    expect(scheduled.lastAttempt).toBeNull();
    expect(scheduled.lastSuccessAt).toBeNull();
    expect(scheduled.successUnknown).toBe(false);
    expect(scheduled.dueAt).toBeNull();

    const onDemand = explain(schedule({ interval_seconds: 0 }), T0);
    expect(onDemand.state).toBe('never_run');
    expect(onDemand.label).toBe('NOT REFRESHED YET');
    expect(onDemand.tone).toBe('neutral');
    expect(onDemand.cadenceLabel).toBe('on demand');
  });

  it('reports a schedule an owner switched off without implying anything is late', () => {
    const off = schedule({ last_run_at: T0, last_status: 'ok', enabled: false });
    const freshness = explain(off, T0 + DAY);
    expect(freshness.state).toBe('disabled');
    expect(freshness.label).toBe('REFRESH OFF');
    expect(freshness.tone).toBe('neutral');
    expect(freshness.lastSuccessAt).toBe(T0);
    expect(freshness.lastSuccessAgo).toBe('1 day ago');
    expect(freshness.dueAt).toBeNull();
    expect(freshness.overdueByMs).toBeNull();

    expect(explain(schedule({ enabled: false }), T0).label).toBe('REFRESH OFF');
  });

  it('says so when the recorded status is not understood', () => {
    const queued = explain(schedule({ last_run_at: T0, last_status: 'queued' }), T0);
    expect(queued.state).toBe('unknown');
    expect(queued.label).toBe('REFRESH STATUS UNKNOWN');
    expect(queued.lastAttempt).toBeNull();
    const inconsistent = explain(schedule({ last_run_at: null, last_status: 'ok' }), T0);
    expect(inconsistent.state).toBe('unknown');
    expect(inconsistent.successUnknown).toBe(false);
  });

  it('exposes the pill on its own for callers that only need the chip', () => {
    expect(refreshPill(schedule({ last_run_at: T0, last_status: 'error' }), T0)).toEqual({
      label: 'REFRESH FAILED',
      tone: 'danger',
    });
  });
});

describe('RefreshFreshness component (visible status)', () => {
  const render = (overrides: Partial<RefreshFreshnessProps> = {}): string =>
    renderToStaticMarkup(
      createElement(RefreshFreshness, {
        schedule: schedule({ last_run_at: T0, last_status: 'ok' }),
        now: T0,
        canRefresh: true,
        refreshing: false,
        onRefreshNow: () => undefined,
        ...overrides,
      }),
    );

  it('shows the pill, cadence, absolute and relative last success, last attempt, and next run', () => {
    const html = render({ now: T0 + 30_000 });
    expect(html).toContain('data-testid="refresh-pill"');
    expect(html).toContain('REFRESHED 30S AGO');
    expect(html).toContain('prometheus/get_service_metrics → metrics · Refreshes every 1m');
    expect(html).toMatch(/Last successful refresh <time dateTime="2026-12-08T10:15:00\.000Z">[^<]+<\/time>/);
    expect(html).toContain('(30 seconds ago)');
    expect(html).toContain('Last attempt: succeeded');
    expect(html).toMatch(/Next refresh expected <time dateTime="2026-12-08T10:16:00\.000Z">/);
    expect(html).toContain('data-testid="refresh-now"');
    expect(html).not.toContain('Overdue');
    expect(html).not.toContain('REFRESH OVERDUE');
  });

  it('keeps the previous successful refresh on screen after a failed attempt', () => {
    const failed = applyRefreshStatusEvent(
      reconcileRefreshSchedule(schedule({ last_run_at: T0, last_status: 'ok' }), null),
      { status: 'error', last_run_at: T0 + MINUTE, error: 'Connector "prometheus" reported an error for "get_service_metrics".' },
    )!;
    const html = render({ schedule: failed, now: T0 + MINUTE + 5_000 });
    expect(html).toContain('REFRESH FAILED');
    expect(html).toMatch(/Last successful refresh <time dateTime="2026-12-08T10:15:00\.000Z">/);
    expect(html).toContain('(1 minute ago)');
    expect(html).toContain('Last attempt: failed just now');
    expect(html).toContain('The previous successful data is still shown.');
    expect(html).toContain('— Connector &quot;prometheus&quot; reported an error for &quot;get_service_metrics&quot;.');
    expect(html).not.toContain('Next refresh expected');
    expect(html).not.toContain('unknown');
  });

  it('explains a paused schedule and keeps Refresh now available as the probe', () => {
    const paused = applyRefreshStatusEvent(
      schedule({ last_run_at: T0, last_status: 'error', last_error: 'upstream 503', consecutive_failures: 10, enabled: true }),
      { status: 'paused_error', last_run_at: T0 + MINUTE, error: 'upstream 503' },
    )!;
    const html = render({ schedule: paused, now: T0 + MINUTE + 5_000 });
    expect(html).toContain('REFRESH PAUSED');
    expect(html).toContain('paused the schedule');
    // Ten failures were already recorded when the schedule loaded; the pause is the eleventh.
    expect(html).toContain('(11 in a row)');
    expect(html).toContain('click Refresh now to probe and re-enable');
    expect(html).toMatch(/<button type="button"[^>]*data-testid="refresh-now"/);
    expect(html).toMatch(/<button type="button"(?![^>]*disabled="")[^>]*data-testid="refresh-now"/);
  });

  it('disables Refresh now only when an owner switched the schedule off', () => {
    const html = render({ schedule: schedule({ last_run_at: T0, last_status: 'ok', enabled: false }), now: T0 });
    expect(html).toContain('REFRESH OFF');
    expect(html).toContain('Schedule is off');
    expect(html).toMatch(/<button type="button" disabled=""[^>]*data-testid="refresh-now"/);
  });

  it('never implies an expected interval or overdue data for on-demand schedules', () => {
    const html = render({ schedule: schedule({ last_run_at: T0, last_status: 'ok', interval_seconds: 0 }), now: T0 + 3 * DAY });
    expect(html).toContain('Refreshes on demand');
    expect(html).toContain('REFRESHED 3D AGO');
    expect(html).not.toContain('Next refresh expected');
    expect(html).not.toContain('Overdue');
    expect(html).not.toContain('every ');
  });

  it('does not imply a historical bundle snapshot contains the latest refresh', () => {
    const snapshot = { viewing: 3, latest: 7 };
    const bundle = render({
      schedule: schedule({ last_run_at: T0, last_status: 'ok', target_kind: 'bundle_file', target_key: 'data.json' }),
      snapshot,
    });
    expect(bundle).toContain('data-testid="refresh-snapshot-note"');
    expect(bundle).toContain('viewing snapshot <span class="font-mono text-[var(--color-ink)]">v3</span>');
    expect(bundle).toContain('<span class="font-mono text-[var(--color-ink)]">v7</span>');
    expect(bundle).toContain('Latest successful refresh');
    // Storage-key refreshes are read live by the artifact, so a snapshot does show them.
    const storage = render({ snapshot });
    expect(storage).not.toContain('refresh-snapshot-note');
    expect(storage).toContain('Last successful refresh');
  });

  it('only fetches and renders the schedule for viewers with a role on the artifact', () => {
    const page = readFileSync(fileURLToPath(new URL('../src/pages/ArtifactPage.tsx', import.meta.url)), 'utf8');
    const loader = readFileSync(
      fileURLToPath(new URL('../src/pages/artifact/useViewerLoader.ts', import.meta.url)),
      'utf8',
    );
    expect(loader).toMatch(/if \(view\.role !== null\) \{\s*void api\s*\.refreshSchedule\(targetSlug\)/);
    expect(page).toMatch(/\{refreshSchedule && artifact\.role !== null \? \(/);
    expect(page).toContain('applyRefreshStatusEvent(current, event)');
  });
});
