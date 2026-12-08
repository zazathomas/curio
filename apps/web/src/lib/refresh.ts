/**
 * Scheduled data freshness for living dashboards (M28).
 *
 * The server records only the *latest* refresh attempt on a schedule (`last_run_at`,
 * `last_status`, `last_error`), so the viewer keeps the last successful run itself: it is seeded
 * from a loaded schedule whose latest attempt succeeded and carried across later failures, both
 * live (`refresh_status` SSE frames) and across reloads (`reconcileRefreshSchedule`).
 *
 * Every helper here is pure and takes the clock as an argument, so the visible status can be
 * tested against exact time boundaries. Imports nothing so it stays usable from any chunk.
 */

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/**
 * The scheduler adds up to 10 % jitter to an interval and only ticks every 5 s, so a scheduled
 * run is reported overdue only once the data is older than the interval plus that grace.
 */
const SCHEDULER_TICK_MS = 5_000;

/** Extra wait past `interval_seconds` before a scheduled refresh counts as overdue. */
export function refreshOverdueGraceMs(intervalSeconds: number): number {
  return Math.round(intervalSeconds * SECOND * 0.1) + SCHEDULER_TICK_MS;
}

export type RefreshTone = 'neutral' | 'warning' | 'danger';

/** Schedule fields the freshness model reads; `RefreshScheduleSummary` from `api.ts` satisfies it. */
export interface RefreshFreshnessInput {
  last_run_at: number | null;
  last_status: string | null;
  last_error?: string | null;
  enabled: boolean;
  /** `0` means on-demand only; otherwise the expected seconds between scheduled runs. */
  interval_seconds: number;
  /** Time of the last successful run, maintained by the viewer (see `reconcileRefreshSchedule`). */
  last_success_at?: number | null;
  /** Consecutive failed attempts as reported by the server (absent from SSE frames). */
  consecutive_failures?: number;
  updated_at?: number;
  connector_tool?: string;
  target_key?: string;
  target_kind?: 'bundle_file' | 'storage_key';
}

/** Metadata-only `refresh_status` SSE frame (the server never sends payload values). */
export interface RefreshStatusEvent {
  status?: string;
  last_run_at?: number;
  error?: string | null;
}

export type RefreshCadence = 'scheduled' | 'on_demand';

export type RefreshState =
  /** No attempt has been recorded yet. */
  | 'never_run'
  /** The latest attempt succeeded and the data is within its expected interval. */
  | 'fresh'
  /** The latest attempt succeeded, but the data is older than the expected interval. */
  | 'overdue'
  /** The latest attempt failed; the schedule keeps retrying (with backoff). */
  | 'failing'
  /** Circuit breaker tripped (or a permanent error): nothing runs until a manual probe succeeds. */
  | 'paused'
  /** Switched off by an owner; no refresh is expected. */
  | 'disabled'
  /** The recorded status is not one this viewer understands. */
  | 'unknown';

export interface RefreshAttempt {
  outcome: 'ok' | 'error' | 'paused_error';
  at: number;
  error: string | null;
  consecutiveFailures: number;
}

export interface RefreshFreshness {
  state: RefreshState;
  cadence: RefreshCadence;
  /** Uppercase monospace pill text and its tone. */
  label: string;
  tone: RefreshTone;
  /** Time of the last successful run, or null when none is known. */
  lastSuccessAt: number | null;
  /** A run happened, but no success is known: the viewer only saw the failing latest attempt. */
  successUnknown: boolean;
  /** `2 minutes ago` style age of the last success; null when unknown. */
  lastSuccessAgo: string | null;
  /** Locale date-time of the last success; null when unknown. */
  lastSuccessAbsolute: string | null;
  lastAttempt: RefreshAttempt | null;
  /** Age of the latest attempt; null when none was recorded. */
  lastAttemptAgo: string | null;
  /** Locale date-time of the latest attempt; null when none was recorded. */
  lastAttemptAbsolute: string | null;
  /** When the next scheduled run is expected; null for on-demand, paused, disabled, unknown, or failing. */
  dueAt: number | null;
  dueAbsolute: string | null;
  /** How far past the expected interval the data is; null unless the schedule is overdue. */
  overdueByMs: number | null;
  /** `every 5m` or `on demand`. */
  cadenceLabel: string;
}

export interface RefreshFreshnessOptions {
  /** Locale formatter for absolute times; injectable for deterministic tests. */
  formatAbsolute?: (at: number) => string;
}

/** "REFRESHED 2M AGO" style labels for living dashboards (M28). */
export function relativeAgo(at: number | null | undefined, now = Date.now()): string | null {
  if (at === null || at === undefined) return null;
  const seconds = Math.max(0, Math.floor((now - at) / 1000));
  if (seconds < 60) return `${seconds}S AGO`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}M AGO`;
  if (seconds < 86_400) return `${Math.floor(seconds / 3600)}H AGO`;
  return `${Math.floor(seconds / 86_400)}D AGO`;
}

function plural(count: number, unit: string): string {
  return `${count} ${unit}${count === 1 ? '' : 's'}`;
}

/** `45 seconds`, `2 minutes`, `3 hours`, `6 days` — the largest unit that fits, rounded down. */
export function durationWords(ms: number): string {
  const clamped = Math.max(0, ms);
  if (clamped < MINUTE) return plural(Math.floor(clamped / SECOND), 'second');
  if (clamped < HOUR) return plural(Math.floor(clamped / MINUTE), 'minute');
  if (clamped < DAY) return plural(Math.floor(clamped / HOUR), 'hour');
  return plural(Math.floor(clamped / DAY), 'day');
}

/** Sentence-case age of a past moment: `just now`, `2 minutes ago`. */
export function agoWords(at: number, now = Date.now()): string {
  if (now - at < 10 * SECOND) return 'just now';
  return `${durationWords(now - at)} ago`;
}

/** `60s` → `1m`, `300` → `5m`, `3600` → `1h`, `90` → `90s`. */
export function formatInterval(seconds: number): string {
  if (seconds % 3600 === 0) return `${seconds / 3600}h`;
  if (seconds % 60 === 0) return `${seconds / 60}m`;
  return `${seconds}s`;
}

export function formatAbsoluteTime(at: number): string {
  return new Date(at).toLocaleString();
}

const ATTEMPT_OUTCOMES: readonly string[] = ['ok', 'error', 'paused_error'];

/**
 * Explain how fresh the artifact's data is against its refresh schedule. The latest attempt
 * outcome is reported independently of the age of the last success, and the previous success
 * stays visible when a later attempt fails. On-demand schedules (`interval_seconds` 0) never get
 * an expected time or an overdue state: nothing is scheduled, so nothing is late.
 */
export function describeRefreshFreshness(
  schedule: RefreshFreshnessInput,
  now = Date.now(),
  options: RefreshFreshnessOptions = {},
): RefreshFreshness {
  const formatAbsolute = options.formatAbsolute ?? formatAbsoluteTime;
  const lastRunAt = schedule.last_run_at;
  const lastStatus = schedule.last_status;
  const intervalSeconds = Math.max(0, schedule.interval_seconds);
  const cadence: RefreshCadence = intervalSeconds > 0 ? 'scheduled' : 'on_demand';
  const cadenceLabel = cadence === 'scheduled' ? `every ${formatInterval(intervalSeconds)}` : 'on demand';

  // A successful latest attempt is the last success; otherwise the viewer's remembered one.
  const lastSuccessAt =
    lastStatus === 'ok' && lastRunAt !== null ? lastRunAt : (schedule.last_success_at ?? null);
  const successUnknown = lastRunAt !== null && lastSuccessAt === null;

  const lastAttempt: RefreshAttempt | null =
    lastRunAt !== null && lastStatus !== null && ATTEMPT_OUTCOMES.includes(lastStatus)
      ? {
          outcome: lastStatus as RefreshAttempt['outcome'],
          at: lastRunAt,
          error: schedule.last_error ?? null,
          consecutiveFailures: schedule.consecutive_failures ?? 0,
        }
      : null;

  let state: RefreshState;
  if (
    (lastStatus !== null && !ATTEMPT_OUTCOMES.includes(lastStatus)) ||
    (lastRunAt === null && lastStatus !== null)
  ) {
    state = 'unknown';
  } else if (lastRunAt === null) {
    state = 'never_run';
  } else if (lastStatus === 'paused_error') {
    state = 'paused';
  } else if (!schedule.enabled) {
    state = 'disabled';
  } else if (lastStatus === 'error') {
    state = 'failing';
  } else {
    state = 'fresh';
  }

  // Only a healthy running schedule promises a next run one interval after its success; while
  // attempts fail the server backs off, so no next run is promised (the data is just overdue).
  const expectsRuns = cadence === 'scheduled' && schedule.enabled && lastSuccessAt !== null;
  const expectedAt = expectsRuns ? lastSuccessAt + intervalSeconds * SECOND : null;
  const dueAt = state === 'fresh' ? expectedAt : null;
  const overdueByMs =
    expectedAt !== null && (state === 'fresh' || state === 'failing') && now - expectedAt > refreshOverdueGraceMs(intervalSeconds)
      ? now - expectedAt
      : null;
  if (state === 'fresh' && overdueByMs !== null) state = 'overdue';

  let label: string;
  let tone: RefreshTone;
  switch (state) {
    case 'never_run':
      if (!schedule.enabled) {
        label = 'REFRESH OFF';
        tone = 'neutral';
      } else {
        label = 'NOT REFRESHED YET';
        // A scheduled dashboard that has never refreshed is waiting on the server; an
        // on-demand one is simply waiting for someone to click Refresh now.
        tone = cadence === 'scheduled' ? 'warning' : 'neutral';
      }
      break;
    case 'paused':
      label = 'REFRESH PAUSED';
      tone = 'danger';
      break;
    case 'disabled':
      label = 'REFRESH OFF';
      tone = 'neutral';
      break;
    case 'failing':
      label = 'REFRESH FAILED';
      tone = 'danger';
      break;
    case 'overdue':
      label = 'REFRESH OVERDUE';
      tone = 'warning';
      break;
    case 'fresh':
      label = `REFRESHED ${relativeAgo(lastSuccessAt, now) ?? '0S AGO'}`;
      tone = 'neutral';
      break;
    default:
      label = 'REFRESH STATUS UNKNOWN';
      tone = 'neutral';
  }

  return {
    state,
    cadence,
    label,
    tone,
    lastSuccessAt,
    successUnknown,
    lastSuccessAgo: lastSuccessAt === null ? null : agoWords(lastSuccessAt, now),
    lastSuccessAbsolute: lastSuccessAt === null ? null : formatAbsolute(lastSuccessAt),
    lastAttempt,
    lastAttemptAgo: lastAttempt === null ? null : agoWords(lastAttempt.at, now),
    lastAttemptAbsolute: lastAttempt === null ? null : formatAbsolute(lastAttempt.at),
    dueAt,
    dueAbsolute: dueAt === null ? null : formatAbsolute(dueAt),
    overdueByMs,
    cadenceLabel,
  };
}

/** Monospace pill text plus a tone for the status chip (the at-a-glance part of the model). */
export function refreshPill(
  schedule: RefreshFreshnessInput,
  now = Date.now(),
): { label: string; tone: RefreshTone } {
  const freshness = describeRefreshFreshness(schedule, now);
  return { label: freshness.label, tone: freshness.tone };
}

/**
 * Merge a freshly fetched schedule into the viewer's state: a successful latest attempt becomes
 * the remembered success; a failing one keeps whatever success the viewer already saw, because
 * the server only stores the latest attempt.
 */
export function reconcileRefreshSchedule<T extends RefreshFreshnessInput>(
  fetched: T | null,
  current: RefreshFreshnessInput | null,
): T | null {
  if (!fetched) return null;
  if (fetched.last_status === 'ok' && fetched.last_run_at !== null) {
    return { ...fetched, last_success_at: fetched.last_run_at, consecutive_failures: 0 };
  }
  return { ...fetched, last_success_at: current?.last_success_at ?? null };
}

/**
 * Apply a `refresh_status` SSE frame to the viewer's schedule state. Malformed frames are
 * ignored; a repeated frame for the same run never counts as a second failure. A success means
 * the schedule is running again (a manual probe re-enables a paused schedule), while the circuit
 * breaker pauses it.
 */
export function applyRefreshStatusEvent<T extends RefreshFreshnessInput>(
  current: T | null,
  event: RefreshStatusEvent,
): T | null {
  if (!current || typeof event.status !== 'string' || !ATTEMPT_OUTCOMES.includes(event.status)) return current;
  const lastRunAt = typeof event.last_run_at === 'number' ? event.last_run_at : current.last_run_at;
  const ok = event.status === 'ok';
  const paused = event.status === 'paused_error';
  const sameRun = lastRunAt === current.last_run_at && event.status === current.last_status;
  if (sameRun && (event.error ?? null) === (current.last_error ?? null)) return current;
  let consecutiveFailures = current.consecutive_failures ?? 0;
  if (ok) consecutiveFailures = 0;
  else if (!sameRun) consecutiveFailures += 1;
  return {
    ...current,
    last_status: event.status,
    last_run_at: lastRunAt,
    last_error: event.error ?? null,
    enabled: ok ? true : paused ? false : current.enabled,
    updated_at: lastRunAt ?? current.updated_at,
    consecutive_failures: consecutiveFailures,
    last_success_at: ok ? lastRunAt : (current.last_success_at ?? null),
  };
}
