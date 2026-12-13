import type { AgentProgressPhase, AgentRunLiveView } from '../../lib/api';

/**
 * Live agent progress reducer.
 *
 * The feed is ephemeral: frames can arrive out of order, a restarted run must not inherit the
 * previous attempt's steps, and the clock must never rewind. Keeping the reducer pure makes those
 * rules testable without an EventSource.
 */

/** Newest steps kept per active run; the counter still counts every accepted step. */
export const AGENT_STEP_FEED_MAX = 50;

export interface AgentProgressFrame {
  comment_id: string;
  handle: string;
  phase: AgentProgressPhase;
  detail?: string | null;
  ts?: number;
}

export type AgentProgress = Record<string, AgentRunLiveView>;

export function agentProgressKey(frame: Pick<AgentProgressFrame, 'comment_id' | 'handle'>): string {
  return `${frame.comment_id}:${frame.handle}`;
}

export function isTerminalAgentPhase(phase: AgentProgressPhase): boolean {
  return phase === 'done' || phase === 'cancelled' || phase === 'error';
}

export function removeAgentRun(progress: AgentProgress, key: string): AgentProgress {
  if (!(key in progress)) return progress;
  const next = { ...progress };
  delete next[key];
  return next;
}

/**
 * Apply one non-terminal frame. A run starts from scratch when the daemon reopens it with
 * `thinking` / "starting"; later `thinking` frames are per-turn notices and keep the feed. Only
 * `working` frames with a detail become steps, repeated identical steps are collapsed, and the
 * visible list is capped at `AGENT_STEP_FEED_MAX` while `step_count` keeps rising.
 */
export function applyAgentProgressFrame(
  current: AgentProgress,
  frame: AgentProgressFrame,
  now: number = Date.now(),
): AgentProgress {
  const key = agentProgressKey(frame);
  const detail = typeof frame.detail === 'string' ? frame.detail.trim() : '';
  const frameTs = typeof frame.ts === 'number' ? frame.ts : now;
  // The daemon opens every run with `thinking` / "starting"; later `thinking` frames are
  // per-turn notices. A new run starts from scratch so a restarted run (no terminal frame
  // for the previous attempt inside the 120s window) inherits neither its steps nor its
  // start time.
  const continuesRun =
    current[key] !== undefined && !(frame.phase === 'thinking' && detail === 'starting');
  const previous = continuesRun ? current[key] : undefined;
  // Only tool calls (`working` frames with a detail) become steps; phase notices like
  // "starting" stay in the header line. Repeated identical steps are collapsed.
  const steps = previous ? [...previous.steps] : [];
  // The feed keeps the newest AGENT_STEP_FEED_MAX lines, but the counter shows every step
  // the run accepted, so it keeps rising after the visible list stops growing.
  let step_count = previous?.step_count ?? steps.length;
  if (frame.phase === 'working' && detail && steps[steps.length - 1] !== detail) {
    steps.push(detail);
    step_count += 1;
    if (steps.length > AGENT_STEP_FEED_MAX) steps.splice(0, steps.length - AGENT_STEP_FEED_MAX);
  }
  const entry: AgentRunLiveView = {
    comment_id: frame.comment_id,
    handle: frame.handle,
    phase: frame.phase,
    steps,
    step_count,
    started_at: previous?.started_at ?? frameTs,
    // Frames can arrive out of order; the run clock must never rewind (it would restart
    // the elapsed anchor and misreport how long the run has been going).
    ts: Math.max(previous?.ts ?? frameTs, frameTs),
  };
  return { ...current, [key]: entry };
}
