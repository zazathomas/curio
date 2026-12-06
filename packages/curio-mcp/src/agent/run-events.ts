/**
 * Helpers for the live step feed (`POST /api/v1/agents/progress`) and the persisted run summary
 * (`POST /api/v1/agents/run`). Everything here produces short, sanitized strings built only from
 * facts the daemon observed itself; raw stderr and transcript text never pass through.
 */

/** `agentProgressSchema.detail` is `z.string().max(160)`; the ellipsis is part of the budget. */
export const STEP_DETAIL_MAX = 160;
/** `agentRunSchema.error` is `z.string().trim().max(500)`. */
export const RUN_ERROR_MAX = 500;

const TOOL_ARG_KEYS = ['command', 'path', 'file_path', 'pattern', 'query', 'url', 'prompt'] as const;

export function clampDetail(value: unknown, max = STEP_DETAIL_MAX): string {
  const text = String(value ?? '')
    .replace(/[\r\n\t\0]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
  if (text.length <= max) return text;
  return `${text.slice(0, Math.max(0, max - 1))}…`;
}

/** Human-readable duration (`42s`, `12m 05s`). */
export function formatDuration(ms: number): string {
  const totalSeconds = Math.max(0, Math.round((Number(ms) || 0) / 1000));
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}m ${String(seconds).padStart(2, '0')}s`;
}

/**
 * One-line description of a tool call (`bash: pnpm test`). Only well-known argument keys are
 * surfaced verbatim; anything else is compact JSON, and the whole line is clamped.
 */
export function stepDetail(toolName: unknown, args: unknown, max = STEP_DETAIL_MAX): string {
  const name = String(toolName ?? 'tool').trim() || 'tool';
  let summary = '';
  if (args && typeof args === 'object' && !Array.isArray(args)) {
    const record = args as Record<string, unknown>;
    const key = TOOL_ARG_KEYS.find((candidate) => typeof record[candidate] === 'string' && (record[candidate] as string).trim());
    if (key) {
      summary = String(record[key]);
    } else {
      try {
        summary = JSON.stringify(args);
      } catch {
        summary = '';
      }
    }
  } else if (typeof args === 'string') {
    summary = args;
  }
  return clampDetail(summary ? `${name}: ${summary}` : name, max);
}

function safeToolName(value: unknown): string {
  const name = String(value ?? '').trim();
  return /^[A-Za-z0-9_.:-]{1,64}$/.test(name) ? name : '';
}

function safeSignal(value: unknown): string {
  const signal = String(value ?? '').trim();
  return /^SIG[A-Z0-9]{1,16}$/.test(signal) ? signal : '';
}

export interface SafeRunErrorInput {
  timedOut?: boolean;
  cancelled?: boolean;
  aborted?: boolean;
  interrupted?: boolean;
  rateLimited?: boolean;
  exitCode?: number | null;
  signal?: string | null;
  spawnErrorCode?: string | null;
  failedTool?: string | null;
  durationMs?: number | null;
  /** Short, already-sanitized reason (e.g. `postReplyFailed`). */
  stage?: string | null;
}

/**
 * Concise failure reason for the run summary and the `error` progress frame. Built only from
 * daemon-observed facts; at most `RUN_ERROR_MAX` characters; never empty.
 */
export function formatSafeRunError(input: SafeRunErrorInput = {}): string {
  const parts: string[] = [];
  const tool = safeToolName(input.failedTool);
  const sig = safeSignal(input.signal);
  if (input.timedOut) {
    parts.push(`Run timed out after ${formatDuration(input.durationMs ?? 0)}.`);
  } else if (input.cancelled) {
    parts.push('Run cancelled.');
  } else if (input.interrupted) {
    parts.push('Run interrupted by a daemon restart.');
  } else if (input.aborted) {
    parts.push('Agent run aborted before completing.');
  } else if (input.rateLimited) {
    parts.push('Curio rate limit reached while posting the reply.');
  } else if (input.spawnErrorCode !== undefined && input.spawnErrorCode !== null) {
    const code = String(input.spawnErrorCode).trim().slice(0, 64);
    parts.push(code ? `Failed to start runner (${code}).` : 'Failed to start runner.');
  } else if (Number.isInteger(input.exitCode) && input.exitCode !== 0) {
    parts.push(`Runner exited with code ${String(input.exitCode)}.`);
  } else if (sig) {
    parts.push(`Runner was killed by signal ${sig}.`);
  } else if (input.stage) {
    parts.push(`${clampDetail(input.stage, 120)}.`);
  }
  if (tool) parts.push(`Last failed tool: ${tool}.`);
  if (parts.length === 0) parts.push('Run failed.');
  return clampDetail(parts.join(' '), RUN_ERROR_MAX);
}
