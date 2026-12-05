/**
 * Helpers for turning `pi --mode json` output into a live step feed and a run summary.
 *
 * Pi in JSON mode writes strict JSONL to stdout (one record per LF; diagnostics go to stderr)
 * while the run is in progress, so tool calls can be forwarded to Curio as they happen. Node's
 * `readline` is deliberately not used here: it also splits on Unicode line/paragraph separators,
 * which are valid inside JSON strings. See pi's docs/json.md for the event shapes.
 */

/** Detail strings are capped by the server (`agentProgressSchema`), keep a margin for the suffix. */
export const STEP_DETAIL_MAX = 160;

const TOOL_ARG_KEYS = ['command', 'path', 'file_path', 'pattern', 'query', 'url', 'prompt'];

/**
 * Incremental LF-framed JSONL parser. Feed stdout chunks to `push()`; call `flush()` at EOF.
 * Malformed lines are dropped silently (stdout is untrusted tool/agent output).
 */
export function createJsonlParser(onRecord) {
  let buffer = '';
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
  return {
    push(chunk) {
      buffer += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
      let newline = buffer.indexOf('\n');
      while (newline >= 0) {
        emit(buffer.slice(0, newline));
        buffer = buffer.slice(newline + 1);
        newline = buffer.indexOf('\n');
      }
    },
    flush() {
      const rest = buffer;
      buffer = '';
      emit(rest);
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
 * - `onPhase(phase, detail)` fires for coarse milestones (run started, each turn, run ended).
 * - Consecutive duplicate steps are collapsed so a retry loop does not flood the feed.
 */
export function createRunTracker({ onStep, onPhase } = {}) {
  let stepCount = 0;
  let lastStep = null;
  let lastAssistantText = '';
  let settled = false;
  let aborted = false;
  let failedTool = null;

  const phase = (name, detail) => {
    if (onPhase) onPhase(name, detail ?? null);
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
          const detail = stepDetail(record.toolName, record.args);
          if (detail !== lastStep) {
            lastStep = detail;
            if (onStep) onStep(detail, stepCount);
          }
          break;
        }
        case 'tool_execution_end':
          if (record.isError) failedTool = String(record.toolName ?? 'tool');
          break;
        case 'message_end': {
          const text = assistantText(record.message);
          if (text) lastAssistantText = text;
          break;
        }
        case 'agent_settled':
          settled = true;
          aborted = record.aborted === true;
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
      };
    },
  };
}
