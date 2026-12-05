import { describe, expect, it } from 'vitest';
import {
  assistantText,
  clampDetail,
  createJsonlParser,
  createRunTracker,
  formatDuration,
  formatSafeRunError,
  isTerminalPhase,
  MAX_LINE_BYTES,
  RUN_ERROR_MAX,
  stepDetail,
  STEP_DETAIL_MAX,
} from './agent-run-events.mjs';

/**
 * Live agent step feed: `pi --mode json` events → progress frames + run summary.
 * These mirror the shapes in pi's docs/json.md.
 */

const line = (record) => `${JSON.stringify(record)}\n`;

describe('createJsonlParser', () => {
  it('emits records split across arbitrary chunk boundaries and ignores blank or malformed lines', () => {
    const seen = [];
    const parser = createJsonlParser((record) => seen.push(record));
    const payload = `${line({ type: 'agent_start' })}\n${line({ type: 'turn_start' })}not json\n{"type":"agent_end","willRetry":false}`;
    // Feed one byte at a time to prove no record is lost at a chunk boundary.
    const bytes = Buffer.from(payload, 'utf8');
    for (const byte of bytes) parser.push(Buffer.from([byte]));
    parser.flush();
    expect(seen).toEqual([
      { type: 'agent_start' },
      { type: 'turn_start' },
      { type: 'agent_end', willRetry: false },
    ]);
  });

  it('keeps Unicode line separators inside JSON strings intact', () => {
    const seen = [];
    const parser = createJsonlParser((record) => seen.push(record));
    parser.push(line({ type: 'tool_execution_start', toolName: 'bash', args: { command: 'echo a\u2028b' } }));
    expect(seen).toHaveLength(1);
    expect(seen[0].args.command).toBe('echo a\u2028b');
  });

  it('decodes multi-byte UTF-8 sequences split across chunk boundaries', () => {
    const seen = [];
    // 'é' (2 bytes), '🚀' (a surrogate pair, 4 bytes) and CJK text are all cut at every byte boundary.
    const payload = Buffer.from(
      line({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'héllo 🚀 日本語 done' }] } }) +
        line({ type: 'tool_execution_start', toolName: 'bash', args: { command: 'echo ✓' } }),
      'utf8',
    );
    for (let size = 1; size <= 7; size += 1) {
      seen.length = 0;
      const parser = createJsonlParser((record) => seen.push(record));
      for (let offset = 0; offset < payload.length; offset += size) {
        parser.push(payload.subarray(offset, offset + size));
      }
      parser.flush();
      expect(seen).toHaveLength(2);
      expect(seen[0].message.content[0].text).toBe('héllo 🚀 日本語 done');
      expect(seen[1].args.command).toBe('echo ✓');
    }
  });

  it('accepts string chunks as well as buffers', () => {
    const seen = [];
    const parser = createJsonlParser((record) => seen.push(record));
    parser.push(line({ type: 'agent_start' }).slice(0, 10));
    parser.push(line({ type: 'agent_start' }).slice(10));
    parser.flush();
    expect(seen).toEqual([{ type: 'agent_start' }]);
  });

  it('drops an oversized line and resumes at the next newline', () => {
    const seen = [];
    const parser = createJsonlParser((record) => seen.push(record), { maxLineBytes: 64 });
    const oversized = line({ type: 'tool_execution_end', result: { content: 'x'.repeat(500) } });
    expect(oversized.length).toBeGreaterThan(64);

    // Spread over many small pushes: the pending buffer is released as soon as it passes the limit.
    const bytes = Buffer.from(oversized, 'utf8');
    for (let offset = 0; offset < bytes.length; offset += 16) parser.push(bytes.subarray(offset, offset + 16));
    parser.push(line({ type: 'turn_start' }));
    expect(seen).toEqual([{ type: 'turn_start' }]);

    // Arriving whole inside one push, with a valid record on each side.
    seen.length = 0;
    parser.push(Buffer.concat([Buffer.from(line({ type: 'agent_start' })), Buffer.from(oversized), Buffer.from(line({ type: 'turn_end' }))]));
    expect(seen).toEqual([{ type: 'agent_start' }, { type: 'turn_end' }]);

    // Unterminated at EOF: the oversized tail is discarded and flush does not throw.
    seen.length = 0;
    parser.push(oversized.slice(0, -1));
    parser.push('');
    parser.flush();
    expect(seen).toEqual([]);
  });

  it('keeps a line exactly at the limit and flushes a trailing line without a newline', () => {
    const seen = [];
    const parser = createJsonlParser((record) => seen.push(record), { maxLineBytes: 32 });
    const exact = JSON.stringify({ type: 'x', pad: 'y'.repeat(10) });
    expect(exact.length).toBeLessThanOrEqual(32);
    parser.push(exact);
    parser.flush();
    expect(seen).toEqual([{ type: 'x', pad: 'y'.repeat(10) }]);
    expect(MAX_LINE_BYTES).toBe(1024 * 1024);
  });

  it('replaces invalid UTF-8 mid-stream and drops a record truncated at EOF without throwing', () => {
    const seen = [];
    const parser = createJsonlParser((record) => seen.push(record));
    // A stray lead byte that is never continued becomes U+FFFD; the surrounding JSON still parses.
    parser.push(Buffer.concat([Buffer.from('{"type":"x","text":"a '), Buffer.from([0xf0, 0x9f]), Buffer.from('b"}\n') ]));
    parser.push(line({ type: 'agent_start' }));
    // The stream ends in the middle of the next record (and of a multi-byte character).
    parser.push(Buffer.from(line({ type: 'turn_start' }).trimEnd() + '🚀', 'utf8').subarray(0, 23));
    expect(() => parser.flush()).not.toThrow();
    expect(seen).toEqual([{ type: 'x', text: 'a \uFFFDb' }, { type: 'agent_start' }]);
  });
});

describe('stepDetail', () => {
  it('describes common tool calls by their primary argument and caps the detail at 160 chars', () => {
    expect(stepDetail('bash', { command: 'pnpm exec playwright test e2e/…' })).toBe(
      'bash: pnpm exec playwright test e2e/…',
    );
    expect(stepDetail('read', { path: 'apps/web/src/App.tsx' })).toBe('read: apps/web/src/App.tsx');
    const long = stepDetail('bash', { command: 'x'.repeat(400) });
    expect(long.startsWith('bash: x')).toBe(true);
    expect(long.length).toBe(STEP_DETAIL_MAX);
    expect(long.endsWith('…')).toBe(true);
  });

  it('falls back to compact JSON, collapses whitespace, and never throws on odd input', () => {
    expect(stepDetail('grep', { pattern: 'foo', flags: 'i' })).toBe('grep: foo');
    expect(stepDetail('web', { url: 'https://example.test', method: 'GET' })).toBe('web: https://example.test');
    expect(stepDetail('bash', { env: { A: '1' } })).toBe('bash: {"env":{"A":"1"}}');
    expect(stepDetail('bash', { command: 'a\r\nb\t c\0' })).toBe('bash: a b c');
    expect(stepDetail('tool', undefined)).toBe('tool:');
    expect(stepDetail('tool', 'circular')).toBe('tool: circular');
    const circular = {};
    circular.self = circular;
    expect(stepDetail('tool', circular)).toBe('tool:');
    expect(clampDetail('   ')).toBe('');
  });
});

describe('assistantText', () => {
  it('joins only text blocks of assistant messages', () => {
    expect(
      assistantText({
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'hm' },
          { type: 'text', text: 'Done.' },
          { type: 'toolCall', name: 'bash' },
          { type: 'text', text: 'Really done.' },
        ],
      }),
    ).toBe('Done.\nReally done.');
    expect(assistantText({ role: 'user', content: [{ type: 'text', text: 'x' }] })).toBe('');
    expect(assistantText(null)).toBe('');
  });
});

describe('createRunTracker', () => {
  it('turns tool starts into steps, collapses consecutive duplicates, and counts every step', () => {
    const steps = [];
    const phases = [];
    const tracker = createRunTracker({
      onStep: (detail, index) => steps.push([index, detail]),
      onPhase: (phase, detail) => phases.push([phase, detail]),
    });
    const parser = createJsonlParser((record) => tracker.handle(record));
    parser.push(
      line({ type: 'agent_start' }) +
        line({ type: 'tool_execution_start', toolName: 'bash', args: { command: 'ls' } }) +
        line({ type: 'tool_execution_start', toolName: 'bash', args: { command: 'ls' } }) +
        line({ type: 'turn_start' }) +
        line({ type: 'tool_execution_start', toolName: 'edit', args: { path: 'a.ts' } }) +
        line({ type: 'tool_execution_end', toolName: 'edit', isError: true }) +
        line({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] } }) +
        line({ type: 'agent_settled', aborted: false }),
    );
    expect(steps).toEqual([
      [1, 'bash: ls'],
      [3, 'edit: a.ts'],
    ]);
    expect(phases[0]).toEqual(['thinking', 'starting']);
    expect(phases.some(([phase, detail]) => phase === 'thinking' && detail === 'step 3')).toBe(true);
    const summary = tracker.summary();
    expect(summary).toMatchObject({ stepCount: 3, finalText: 'ok', settled: true, aborted: false, failedTool: 'edit' });
  });

  it('records an aborted run and tolerates unknown or empty records', () => {
    const tracker = createRunTracker();
    for (const record of [null, {}, { type: 42 }, { type: 'future_event' }]) tracker.handle(record);
    tracker.handle({ type: 'agent_settled', aborted: true });
    expect(tracker.summary()).toMatchObject({ stepCount: 0, finalText: '', settled: true, aborted: true, failedTool: null });
  });

  it('does not lock in pre-retry text when agent_end announces a retry', () => {
    const phases = [];
    const tracker = createRunTracker({ onPhase: (phase, detail) => phases.push([phase, detail]) });
    const assistant = (text, extra = {}) => ({
      type: 'message_end',
      message: { role: 'assistant', stopReason: 'toolUse', content: [{ type: 'text', text }], ...extra },
    });
    tracker.handle(assistant('Let me check the files.'));
    // The attempt fails with a retryable provider error; pi retries the turn automatically.
    tracker.handle(assistant('', { stopReason: 'error', errorMessage: '529 overloaded' }));
    tracker.handle({ type: 'agent_end', messages: [], willRetry: true });
    expect(tracker.summary()).toMatchObject({ finalText: '', retryCount: 1, aborted: false });
    expect(phases.at(-1)).toEqual(['thinking', 'retrying']);

    // The retried attempt produces the real answer, which becomes the reply.
    tracker.handle({ type: 'agent_start' });
    tracker.handle(assistant('Here is the fix.', { stopReason: 'stop' }));
    tracker.handle({ type: 'agent_end', messages: [], willRetry: false });
    tracker.handle({ type: 'agent_settled', aborted: false });
    expect(tracker.summary()).toMatchObject({
      finalText: 'Here is the fix.',
      retryCount: 1,
      settled: true,
      aborted: false,
    });
  });

  it('never treats an errored or aborted assistant message as the reply', () => {
    const tracker = createRunTracker();
    tracker.handle({
      type: 'message_end',
      message: { role: 'assistant', stopReason: 'error', content: [{ type: 'text', text: 'partial' }] },
    });
    expect(tracker.summary()).toMatchObject({ finalText: '', aborted: false });
    tracker.handle({
      type: 'message_end',
      message: { role: 'assistant', stopReason: 'aborted', content: [{ type: 'text', text: 'cut short' }] },
    });
    expect(tracker.summary()).toMatchObject({ finalText: '', aborted: true });
  });

  it('keeps an aborted run aborted even if a later event reports aborted: false', () => {
    const tracker = createRunTracker();
    tracker.handle({ type: 'agent_settled', aborted: true });
    tracker.handle({ type: 'agent_settled', aborted: false });
    expect(tracker.summary().aborted).toBe(true);
  });

  it('resolves a failed tool by its toolCallId when the end event omits toolName', () => {
    const tracker = createRunTracker();
    tracker.handle({ type: 'tool_execution_start', toolCallId: 'call_1', toolName: 'bash', args: { command: 'ls' } });
    tracker.handle({ type: 'tool_execution_start', toolCallId: 'call_2', toolName: 'read', args: { path: 'a.ts' } });
    tracker.handle({ type: 'tool_execution_end', toolCallId: 'call_2', toolName: 'read', isError: false });
    expect(tracker.summary().failedTool).toBeNull();
    tracker.handle({ type: 'tool_execution_end', toolCallId: 'call_1', isError: true });
    expect(tracker.summary().failedTool).toBe('bash');
    // An unknown id with no name still yields a usable label.
    tracker.handle({ type: 'tool_execution_end', toolCallId: 'call_?', isError: true });
    expect(tracker.summary().failedTool).toBe('tool');
  });
});

describe('formatSafeRunError', () => {
  it('describes timeouts, cancellations and aborts without any transcript text', () => {
    expect(formatSafeRunError({ timedOut: true, durationMs: 600_000 })).toBe('Run timed out after 10m 00s.');
    expect(formatSafeRunError({ timedOut: true, durationMs: 1_250, failedTool: 'bash' })).toBe(
      'Run timed out after 1s. Last failed tool: bash.',
    );
    expect(formatSafeRunError({ cancelled: true })).toBe('Run cancelled.');
    expect(formatSafeRunError({ aborted: true })).toBe('Agent run aborted before completing.');
  });

  it('reports exit codes, signals and spawn failure codes', () => {
    expect(formatSafeRunError({ exitCode: 1, failedTool: 'bash' })).toBe('Runner exited with code 1. Last failed tool: bash.');
    expect(formatSafeRunError({ exitCode: 0 })).toBe('Run failed.');
    expect(formatSafeRunError({ exitCode: null, signal: 'SIGKILL' })).toBe('Runner was killed by signal SIGKILL.');
    expect(formatSafeRunError({ exitCode: null, signal: 'not a signal 1' })).toBe('Run failed.');
    const spawnError = Object.assign(new Error('spawn pi ENOENT'), { code: 'ENOENT' });
    expect(formatSafeRunError({ spawnError })).toBe('Failed to start runner (ENOENT).');
    expect(formatSafeRunError({ spawnError: new Error('no code') })).toBe('Failed to start runner.');
  });

  it('drops anything that is not a plain tool name and never returns an empty or oversized string', () => {
    const hostile = 'bash\n stderr: token=sk-secret <script>alert(1)</script>';
    expect(formatSafeRunError({ exitCode: 1, failedTool: hostile })).toBe('Runner exited with code 1.');
    expect(formatSafeRunError({ exitCode: 1, failedTool: '' })).toBe('Runner exited with code 1.');
    expect(formatSafeRunError({ exitCode: 1, failedTool: 'a'.repeat(65) })).toBe('Runner exited with code 1.');
    expect(formatSafeRunError({ exitCode: 1, failedTool: 'curio_get' })).toBe(
      'Runner exited with code 1. Last failed tool: curio_get.',
    );
    for (const input of [undefined, {}, { exitCode: '1' }, { durationMs: 'x' }]) {
      const out = formatSafeRunError(input);
      expect(out.length).toBeGreaterThan(0);
      expect(out.length).toBeLessThanOrEqual(RUN_ERROR_MAX);
    }
    expect(RUN_ERROR_MAX).toBe(500);
  });
});

describe('formatDuration and isTerminalPhase', () => {
  it('formats durations for humans and flags the phases that end a live feed', () => {
    expect(formatDuration(0)).toBe('0s');
    expect(formatDuration(42_400)).toBe('42s');
    expect(formatDuration(600_000)).toBe('10m 00s');
    expect(formatDuration(-5)).toBe('0s');
    expect(formatDuration('nope')).toBe('0s');
    expect(['done', 'cancelled', 'error'].every(isTerminalPhase)).toBe(true);
    expect(['thinking', 'working'].some(isTerminalPhase)).toBe(false);
    expect(isTerminalPhase(undefined)).toBe(false);
  });
});
