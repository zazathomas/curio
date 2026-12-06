import { describe, expect, it } from 'vitest';
import {
  clampDetail,
  formatDuration,
  formatSafeRunError,
  RUN_ERROR_MAX,
  STEP_DETAIL_MAX,
  stepDetail,
} from '../src/agent/run-events.js';

describe('stepDetail', () => {
  it('describes common tool calls by their primary argument and caps the detail at 160 chars', () => {
    expect(stepDetail('bash', { command: 'pnpm exec playwright test e2e/…' })).toBe('bash: pnpm exec playwright test e2e/…');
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
    expect(stepDetail('tool', undefined)).toBe('tool');
    expect(stepDetail('tool', 'circular')).toBe('tool: circular');
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(stepDetail('tool', circular)).toBe('tool');
    expect(clampDetail('   ')).toBe('');
  });
});

describe('formatSafeRunError', () => {
  it('describes timeouts, cancellations, interruptions and aborts without any transcript text', () => {
    expect(formatSafeRunError({ timedOut: true, durationMs: 600_000 })).toBe('Run timed out after 10m 00s.');
    expect(formatSafeRunError({ timedOut: true, durationMs: 1_250, failedTool: 'bash' })).toBe(
      'Run timed out after 1s. Last failed tool: bash.',
    );
    expect(formatSafeRunError({ cancelled: true })).toBe('Run cancelled.');
    expect(formatSafeRunError({ interrupted: true })).toBe('Run interrupted by a daemon restart.');
    expect(formatSafeRunError({ aborted: true })).toBe('Agent run aborted before completing.');
    expect(formatSafeRunError({ rateLimited: true })).toBe('Curio rate limit reached while posting the reply.');
  });

  it('reports exit codes, signals and spawn failure codes', () => {
    expect(formatSafeRunError({ exitCode: 1, failedTool: 'bash' })).toBe('Runner exited with code 1. Last failed tool: bash.');
    expect(formatSafeRunError({ exitCode: 0 })).toBe('Run failed.');
    expect(formatSafeRunError({ exitCode: null, signal: 'SIGKILL' })).toBe('Runner was killed by signal SIGKILL.');
    expect(formatSafeRunError({ exitCode: null, signal: 'not a signal 1' })).toBe('Run failed.');
    expect(formatSafeRunError({ spawnErrorCode: 'ENOENT' })).toBe('Failed to start runner (ENOENT).');
    expect(formatSafeRunError({ spawnErrorCode: '' })).toBe('Failed to start runner.');
    expect(formatSafeRunError({ stage: 'Curio API POST /x returned 500' })).toBe('Curio API POST /x returned 500.');
  });

  it('drops anything that is not a plain tool name and never returns an empty or oversized string', () => {
    const hostile = 'bash\n stderr: token=sk-secret <script>alert(1)</script>';
    expect(formatSafeRunError({ exitCode: 1, failedTool: hostile })).toBe('Runner exited with code 1.');
    expect(formatSafeRunError({ exitCode: 1, failedTool: '' })).toBe('Runner exited with code 1.');
    expect(formatSafeRunError({ exitCode: 1, failedTool: 'a'.repeat(65) })).toBe('Runner exited with code 1.');
    expect(formatSafeRunError({ exitCode: 1, failedTool: 'curio_get' })).toBe(
      'Runner exited with code 1. Last failed tool: curio_get.',
    );
    for (const input of [undefined, {}, { exitCode: null }, { durationMs: null }]) {
      const out = formatSafeRunError(input);
      expect(out.length).toBeGreaterThan(0);
      expect(out.length).toBeLessThanOrEqual(RUN_ERROR_MAX);
    }
    expect(RUN_ERROR_MAX).toBe(500);
  });
});

describe('formatDuration', () => {
  it('formats durations for humans', () => {
    expect(formatDuration(0)).toBe('0s');
    expect(formatDuration(42_400)).toBe('42s');
    expect(formatDuration(600_000)).toBe('10m 00s');
    expect(formatDuration(-5)).toBe('0s');
    expect(formatDuration(Number.NaN)).toBe('0s');
  });
});
