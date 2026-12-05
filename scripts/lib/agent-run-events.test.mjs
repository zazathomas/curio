import { describe, expect, it } from 'vitest';
import {
  assistantText,
  clampDetail,
  createJsonlParser,
  createRunTracker,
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
});
