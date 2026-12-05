/**
 * Helpers for turning `pi --mode json` output into a live step feed and a run summary.
 *
 * Pi in JSON mode writes strict JSONL to stdout (one record per LF; diagnostics go to stderr)
 * while the run is in progress, so tool calls can be forwarded to Curio as they happen. Node's
 * `readline` is deliberately not used here: it also splits on Unicode line/paragraph separators,
 * which are valid inside JSON strings. See pi's docs/json.md for the event shapes.
 */

import { StringDecoder } from 'node:string_decoder';

/**
 * Detail strings are capped by the server (`agentProgressSchema.detail` is `z.string().max(160)`),
 * so the daemon clamps to exactly this width; no extra margin is needed because the ellipsis is
 * part of the budget.
 */
export const STEP_DETAIL_MAX = 160;

/** Matches `agentRunSchema.error` (`z.string().trim().max(500)`). */
export const RUN_ERROR_MAX = 500;

/**
 * Upper bound for one decoded JSONL line. Pi emits one event per line and the largest records are
 * tool results, which are far smaller; a line past this limit is treated as a corrupt stream and
 * dropped so a runaway runner cannot grow the daemon's memory without bound.
 */
export const MAX_LINE_BYTES = 1024 * 1024;

const TOOL_ARG_KEYS = ['command', 'path', 'file_path', 'pattern', 'query', 'url', 'prompt'];
const TERMINAL_PHASES = new Set(['done', 'cancelled', 'error']);

/**
 * Incremental LF-framed JSONL parser. Feed stdout chunks to `push()`; call `flush()` at EOF.
 *
 * Chunks are decoded with a `StringDecoder` so a multi-byte UTF-8 sequence split across two reads
 * (common once output exceeds one pipe buffer) arrives intact instead of as replacement characters.
 * Malformed lines are dropped silently (stdout is untrusted tool/agent output), and a line longer
 * than `maxLineBytes` is discarded as a whole: parsing resumes at the next LF.
 */
export function createJsonlParser(onRecord, { maxLineBytes = MAX_LINE_BYTES } = {}) {
  const decoder = new StringDecoder('utf8');
  let buffer = '';
  let discarding = false;

  const emit = (line) => {
    const trimmed = line.replace(/\r$/, '').trim();
    if (!trimmed) return;
    let record;
    try {
      record = JSON.parse(trimmed);
    } catch {
      return;
    }
    if (record && typeof record === 'object') onRecord(record);
  };

  const frame = () => {
    for (;;) {
      const newline = buffer.indexOf('\n');
      if (newline < 0) break;
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      if (discarding) {
        // This LF closes a line already judged too large; the next one starts fresh.
        discarding = false;
      } else if (line.length <= maxLineBytes) {
        emit(line);
      }
    }
    if (!discarding && buffer.length > maxLineBytes) {
      // No LF yet and the pending line is already oversized: release the memory now and skip
      // everything up to the next LF instead of holding the rest of the line.
      discarding = true;
      buffer = '';
    }
  };

  return {
    push(chunk) {
      buffer += typeof chunk === 'string' ? chunk : decoder.write(chunk);
      frame();
    },
    flush() {
      buffer += decoder.end();
      frame();
      if (!discarding) emit(buffer);
      buffer = '';
      discarding = false;
    },
  };
}

/** Collapse whitespace and cap a string, marking truncation with an ellipsis. */
export function clampDetail(value, max = STEP_DETAIL_MAX) {
  const text = String(value ?? '')
    .replace(/[\r\n\t\0]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
  if (text.length <= max) return text;
  return `${text.slice(0, Math.max(0, max - 1))}…`;
}

/** Human-readable duration for progress frames and run summaries (e.g. `42s`, `12m 05s`). */
export function formatDuration(ms) {
  const totalSeconds = Math.max(0, Math.round((Number(ms) || 0) / 1000));
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}m ${String(seconds).padStart(2, '0')}s`;
}

/**
 * One-line description of a tool call, e.g. `bash: pnpm exec playwright test e2e/…`.
 * Only a few well-known argument keys are surfaced; everything else is compact JSON, so no
 * step is ever longer than `max` characters and nothing is interpreted.
 */
export function stepDetail(toolName, args, max = STEP_DETAIL_MAX) {
  const name = String(toolName ?? 'tool').trim() || 'tool';
  let summary = '';
  if (args && typeof args === 'object') {
    const key = TOOL_ARG_KEYS.find((candidate) => typeof args[candidate] === 'string' && args[candidate].trim());
    if (key) {
      summary = String(args[key]);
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
  return clampDetail(`${name}: ${summary}`, max);
}

/** Concatenate the text blocks of an assistant message (thinking and tool calls are not prose). */
export function assistantText(message) {
  if (!message || message.role !== 'assistant' || !Array.isArray(message.content)) return '';
  return message.content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
    .trim();
}

/**
 * Consume session events for one run and expose a summary.
 *
 * - `onStep(detail)` fires once per tool call start (the live feed).
 * - `onPhase(phase, detail)` fires for coarse milestones (run started, each turn, retry, run ended).
 * - Consecutive duplicate steps are collapsed so a retry loop does not flood the feed.
 * - `finalText` is the last complete assistant reply. A run that ends with `willRetry: true` (a
 *   retryable provider error) or with an `error`/`aborted` stop reason never contributes its text,
 *   so a pre-retry partial message is not mistaken for the answer.
 */
export function createRunTracker({ onStep, onPhase } = {}) {
  let stepCount = 0;
  let lastStep = null;
  let lastAssistantText = '';
  let settled = false;
  let aborted = false;
  let failedTool = null;
  let retryCount = 0;
  /** `toolCallId` → tool name, so a failure reported without `toolName` still resolves. */
  const toolNames = new Map();

  const phase = (name, detail) => {
    if (onPhase) onPhase(name, detail ?? null);
  };

  const noteAssistantMessage = (message) => {
    if (!message || message.role !== 'assistant') return;
    const stopReason = typeof message.stopReason === 'string' ? message.stopReason : '';
    if (stopReason === 'aborted') aborted = true;
    // An errored or aborted message is not a reply; the daemon reports the run as failed/cancelled.
    if (stopReason === 'error' || stopReason === 'aborted') return;
    const text = assistantText(message);
    if (text) lastAssistantText = text;
  };

  return {
    handle(record) {
      if (!record || typeof record.type !== 'string') return;
      switch (record.type) {
        case 'agent_start':
          phase('thinking', 'starting');
          break;
        case 'turn_start':
          phase('thinking', `step ${stepCount + 1}`);
          break;
        case 'tool_execution_start': {
          stepCount += 1;
          if (typeof record.toolCallId === 'string') {
            toolNames.set(record.toolCallId, record.toolName);
          }
          const detail = stepDetail(record.toolName, record.args);
          if (detail !== lastStep) {
            lastStep = detail;
            if (onStep) onStep(detail, stepCount);
          }
          break;
        }
        case 'tool_execution_end': {
          if (!record.isError) break;
          const name = record.toolName ?? toolNames.get(record.toolCallId) ?? 'tool';
          failedTool = String(name);
          break;
        }
        case 'message_end':
          noteAssistantMessage(record.message);
          break;
        case 'agent_end':
          if (record.willRetry === true) {
            // Pi retries the turn automatically; anything the failed attempt said is not the reply.
            retryCount += 1;
            lastAssistantText = '';
            phase('thinking', 'retrying');
          }
          break;
        case 'agent_settled':
          settled = true;
          if (record.aborted === true) aborted = true;
          break;
        default:
          break;
      }
    },
    summary() {
      return {
        stepCount,
        finalText: lastAssistantText,
        settled,
        aborted,
        failedTool,
        retryCount,
      };
    },
  };
}

/** Tool names come from pi's tool registry (incl. `server__tool` MCP names); anything else is dropped. */
function safeToolName(value) {
  const name = String(value ?? '').trim();
  return /^[A-Za-z0-9_.:-]{1,64}$/.test(name) ? name : '';
}

function safeSignal(value) {
  const signal = String(value ?? '').trim();
  return /^SIG[A-Z0-9]{1,16}$/.test(signal) ? signal : '';
}

/**
 * Concise failure reason for `POST /api/v1/agents/run` and the `error` progress frame.
 *
 * Built only from facts the daemon itself observed (timeout, cancellation, abort, exit code,
 * signal, spawn failure code, failed tool name, duration). Raw stderr and transcript text are
 * never accepted here, so nothing a tool printed can leak into a persisted run summary.
 * At most `RUN_ERROR_MAX` characters; never empty.
 */
export function formatSafeRunError({
  timedOut = false,
  cancelled = false,
  aborted = false,
  exitCode = null,
  signal = null,
  spawnError = null,
  failedTool = null,
  durationMs = null,
} = {}) {
  const parts = [];
  const tool = safeToolName(failedTool);
  const sig = safeSignal(signal);
  if (timedOut) {
    parts.push(`Run timed out after ${formatDuration(durationMs)}.`);
  } else if (cancelled) {
    parts.push('Run cancelled.');
  } else if (aborted) {
    parts.push('Agent run aborted before completing.');
  } else if (spawnError) {
    const code = typeof spawnError?.code === 'string' ? spawnError.code.trim().slice(0, 64) : '';
    parts.push(code ? `Failed to start runner (${code}).` : 'Failed to start runner.');
  } else if (Number.isInteger(exitCode) && exitCode !== 0) {
    parts.push(`Runner exited with code ${exitCode}.`);
  } else if (sig) {
    // Killed by a signal: Node's `close` event reports `code === null` plus the signal name.
    parts.push(`Runner was killed by signal ${sig}.`);
  }
  if (tool) parts.push(`Last failed tool: ${tool}.`);
  if (parts.length === 0) parts.push('Run failed.');
  return clampDetail(parts.join(' '), RUN_ERROR_MAX);
}

/** Whether a progress phase ends the live feed (the server treats these as terminal too). */
export function isTerminalPhase(phase) {
  return TERMINAL_PHASES.has(phase);
}
