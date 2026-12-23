/**
 * Unit & mock-process tests for the unified RunnerAdapter layer:
 * pi (RPC + print fallback), claude (stream-json), codex (exec --json / resume),
 * opencode (run --session / --attach), and ACP v1 nd-JSON stdio.
 */

import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  LfLineSplitter,
  RunnerAbortError,
  RunnerExitError,
  RunnerSpawnError,
  isClaudeSessionCollision,
  buildAcpInitializeRequest,
  buildAcpSessionCancelNotification,
  buildAcpSessionNewRequest,
  buildAcpSessionPromptRequest,
  buildClaudeArgs,
  buildCodexArgs,
  buildOpencodeArgs,
  buildPiPrintArgs,
  buildPiRpcArgs,
  getRunnerAdapter,
  isRunnerKind,
  parseAcpMessage,
  parseClaudeStreamLine,
  parseCodexJsonLine,
  parseOpencodeLine,
  parsePiRpcLine,
  sessionUuidFor,
  type RunnerProgressEvent,
  type RunnerSessionState,
} from '../src/agent/runners.js';

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

async function createMockBin(name: string, jsBody: string): Promise<{ dir: string; bin: string }> {
  const dir = await mkdtemp(path.join(tmpdir(), `curio-runner-${name}-`));
  tempDirs.push(dir);
  const bin = path.join(dir, `${name}.mjs`);
  const script = `#!${process.execPath}\n${jsBody}\n`;
  await writeFile(bin, script, 'utf8');
  await chmod(bin, 0o755);
  return { dir, bin };
}

describe('LfLineSplitter (strict LF framing)', () => {
  it('preserves U+2028/U+2029 inside JSON lines and splits strictly on LF', () => {
    const splitter = new LfLineSplitter();
    const payload = JSON.stringify({ text: 'line1\u2028line2\u2029end' });
    const first = splitter.push(`${payload.slice(0, 15)}`);
    expect(first).toEqual([]);
    const second = splitter.push(`${payload.slice(15)}\n{"ok":true}\r\npartial`);
    expect(second).toEqual([payload, '{"ok":true}']);
    expect(JSON.parse(second[0]!) as { text: string }).toEqual({ text: 'line1\u2028line2\u2029end' });
    expect(splitter.flush()).toEqual(['partial']);
  });
});

describe('runner registry & arg builders', () => {
  it('recognizes all 5 runner kinds', () => {
    for (const kind of ['pi', 'claude', 'codex', 'opencode', 'acp'] as const) {
      expect(isRunnerKind(kind)).toBe(true);
      expect(getRunnerAdapter(kind).kind).toBe(kind);
    }
    expect(isRunnerKind('unknown')).toBe(false);
  });

  it('builds pi RPC and print-fallback args', () => {
    const rpcArgs = buildPiRpcArgs({
      slug: 'design-doc',
      model: 'anthropic/claude-sonnet-4-5',
      system: 'Be concise.',
      extraArgs: ['--thinking', 'high'],
      sessionDir: '/tmp/sessions',
    });
    expect(rpcArgs).toEqual([
      '--mode',
      'rpc',
      '--session',
      path.join('/tmp/sessions', 'design-doc.jsonl'),
      '--model',
      'anthropic/claude-sonnet-4-5',
      '--append-system-prompt',
      'Be concise.',
      '--thinking',
      'high',
    ]);

    const printArgs = buildPiPrintArgs({
      slug: 'design-doc',
      prompt: 'Review this',
      sessionDir: '/tmp/sessions',
    });
    expect(printArgs).toEqual([
      '--session',
      path.join('/tmp/sessions', 'design-doc.jsonl'),
      '-p',
      'Review this',
    ]);
  });

  it('builds claude stream-json args for initial turn and follow-up resume', () => {
    const state: RunnerSessionState = { sessions: {}, startedSessions: new Set() };
    const first = buildClaudeArgs({
      slug: 'spec-1',
      prompt: 'First prompt',
      agentName: 'claude-docs',
      model: 'claude-sonnet-4-5',
      system: 'Write crisp docs.',
      extraArgs: ['--permission-mode', 'acceptEdits'],
      state,
    });
    const expectedUuid = sessionUuidFor('claude-docs', 'spec-1');
    expect(first).toEqual([
      '--session-id',
      expectedUuid,
      '--output-format',
      'stream-json',
      '--verbose',
      '--model',
      'claude-sonnet-4-5',
      '--append-system-prompt',
      'Write crisp docs.',
      '--permission-mode',
      'acceptEdits',
      '-p',
      'First prompt',
    ]);

    state.sessions!['spec-1'] = 'sess-live-99';
    const second = buildClaudeArgs({
      slug: 'spec-1',
      prompt: 'Follow-up',
      agentName: 'claude-docs',
      state,
    });
    expect(second).toEqual([
      '--resume',
      'sess-live-99',
      '--output-format',
      'stream-json',
      '--verbose',
      '-p',
      'Follow-up',
    ]);
  });

  it('builds codex exec --json args for turn 1 and exec resume on follow-up', () => {
    const state: RunnerSessionState = { sessions: {} };
    const turn1 = buildCodexArgs({
      slug: 'api-plan',
      prompt: 'Audit SQL',
      model: 'o3',
      system: 'Security focus.',
      extraArgs: ['--sandbox', 'workspace-write'],
      state,
    });
    expect(turn1).toEqual([
      'exec',
      '--json',
      '--model',
      'o3',
      '--sandbox',
      'workspace-write',
      'System instructions: Security focus.\n\nAudit SQL',
    ]);

    state.sessions!['api-plan'] = 'thr_abc123';
    const turn2 = buildCodexArgs({
      slug: 'api-plan',
      prompt: 'Now check indexes',
      extraArgs: ['--sandbox', 'workspace-write'],
      state,
    });
    expect(turn2).toEqual([
      'exec',
      'resume',
      'thr_abc123',
      '--json',
      '--sandbox',
      'workspace-write',
      'Now check indexes',
    ]);
  });

  it('builds opencode run args with --session and optional --attach', () => {
    const args = buildOpencodeArgs({
      slug: 'ui-board',
      prompt: 'Fix button focus',
      model: 'anthropic/claude-sonnet-4-5',
      attachUrl: 'http://127.0.0.1:4096',
      state: { sessions: { 'ui-board': 'ses_ui_42' } },
    });
    expect(args).toEqual([
      'run',
      '--session',
      'ses_ui_42',
      '--attach',
      'http://127.0.0.1:4096',
      '--model',
      'anthropic/claude-sonnet-4-5',
      '--format',
      'json',
      'Fix button focus',
    ]);
  });

  it('builds ACP v1 JSON-RPC request and cancel notification envelopes', () => {
    expect(buildAcpInitializeRequest(1)).toMatchObject({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: 1 },
    });
    expect(buildAcpSessionNewRequest(2, '/repo')).toEqual({
      jsonrpc: '2.0',
      id: 2,
      method: 'session/new',
      params: { cwd: '/repo', mcpServers: [] },
    });
    expect(buildAcpSessionPromptRequest(3, 'acp-sess-1', 'hello')).toEqual({
      jsonrpc: '2.0',
      id: 3,
      method: 'session/prompt',
      params: { sessionId: 'acp-sess-1', prompt: [{ type: 'text', text: 'hello' }] },
    });
    expect(buildAcpSessionCancelNotification('acp-sess-1')).toEqual({
      jsonrpc: '2.0',
      method: 'session/cancel',
      params: { sessionId: 'acp-sess-1' },
    });
  });
});

describe('JSONL & protocol line parsers', () => {
  it('parses pi RPC events', () => {
    expect(parsePiRpcLine('{"type":"agent_start"}')).toEqual({ kind: 'progress', phase: 'thinking', detail: 'starting' });
    expect(parsePiRpcLine('{"type":"turn_start"}')).toEqual({ kind: 'progress', phase: 'thinking' });
    expect(
      parsePiRpcLine('{"type":"tool_execution_start","toolCallId":"tc1","toolName":"curio_patch","args":{"slug":"doc"}}'),
    ).toEqual({ kind: 'tool_start', toolCallId: 'tc1', toolName: 'curio_patch', detail: 'curio_patch: {"slug":"doc"}' });
    expect(parsePiRpcLine('{"type":"tool_execution_start","toolName":"bash","args":{"command":"pnpm test"}}')).toEqual({
      kind: 'tool_start',
      toolCallId: undefined,
      toolName: 'bash',
      detail: 'bash: pnpm test',
    });
    expect(parsePiRpcLine('{"type":"tool_execution_end","toolCallId":"tc1","isError":true}')).toEqual({
      kind: 'tool_failed',
      toolCallId: 'tc1',
      toolName: undefined,
    });
    expect(parsePiRpcLine('{"type":"tool_execution_end","toolCallId":"tc1","isError":false}')).toEqual({ kind: 'ignore' });
    expect(parsePiRpcLine('{"type":"agent_end","willRetry":true}')).toEqual({ kind: 'retry' });
    expect(
      parsePiRpcLine('{"type":"message_end","message":{"role":"assistant","stopReason":"aborted","content":[{"type":"text","text":"partial"}]}}'),
    ).toEqual({ kind: 'assistant_discarded', aborted: true });
    expect(
      parsePiRpcLine('{"type":"message_update","assistantMessageEvent":{"type":"text_delta","delta":"Hello "}}'),
    ).toEqual({ kind: 'text_delta', delta: 'Hello ' });
    expect(
      parsePiRpcLine(
        JSON.stringify({
          type: 'agent_end',
          messages: [{ role: 'assistant', content: [{ type: 'text', text: 'All done.' }] }],
        }),
      ),
    ).toEqual({ kind: 'settled', text: 'All done.', aborted: false });
    expect(parsePiRpcLine('{"type":"agent_settled"}')).toEqual({ kind: 'settled', text: undefined, aborted: false });
    expect(parsePiRpcLine('{"type":"agent_settled","aborted":true}')).toEqual({ kind: 'settled', text: undefined, aborted: true });
    expect(parsePiRpcLine('{"type":"response","success":false,"error":"bad prompt"}')).toEqual({
      kind: 'error',
      message: 'bad prompt',
      command: undefined,
    });
  });

  it('parses claude stream-json events', () => {
    expect(parseClaudeStreamLine('{"type":"system","subtype":"init","session_id":"s-1"}')).toEqual({
      kind: 'init',
      sessionId: 's-1',
    });
    expect(
      parseClaudeStreamLine(
        JSON.stringify({
          type: 'assistant',
          session_id: 's-1',
          message: { content: [{ type: 'tool_use', name: 'curio_get' }, { type: 'text', text: 'Working' }] },
        }),
      ),
    ).toEqual({ kind: 'assistant', sessionId: 's-1', text: 'Working', toolName: 'curio_get' });
    expect(
      parseClaudeStreamLine('{"type":"result","session_id":"s-1","result":"Fixed header.","is_error":false}'),
    ).toEqual({ kind: 'result', sessionId: 's-1', text: 'Fixed header.', isError: false });
  });

  it('parses codex --json events', () => {
    expect(parseCodexJsonLine('{"type":"thread.started","thread_id":"thr_99"}')).toEqual({
      kind: 'thread_started',
      threadId: 'thr_99',
    });
    expect(
      parseCodexJsonLine('{"type":"item.started","item":{"type":"command_execution","command":"pnpm test"}}'),
    ).toEqual({ kind: 'progress', phase: 'working', detail: 'pnpm test' });
    expect(
      parseCodexJsonLine('{"type":"item.completed","item":{"type":"agent_message","text":"Patched SQL."}}'),
    ).toEqual({ kind: 'message', text: 'Patched SQL.' });
    expect(parseCodexJsonLine('{"type":"turn.failed","error":{"message":"rate limit"}}')).toEqual({
      kind: 'error',
      message: 'rate limit',
    });
  });

  it('parses opencode JSON lines and plain-text fallback', () => {
    expect(
      parseOpencodeLine('{"type":"text","sessionID":"ses_7","part":{"text":"Updated CSS."}}'),
    ).toEqual({ kind: 'text', text: 'Updated CSS.', sessionId: 'ses_7' });
    expect(
      parseOpencodeLine('{"type":"tool_use","sessionID":"ses_7","part":{"tool":"edit"}}'),
    ).toEqual({ kind: 'progress', phase: 'working', detail: 'edit', sessionId: 'ses_7' });
    expect(parseOpencodeLine('Plain text response')).toEqual({
      kind: 'raw_text',
      text: 'Plain text response',
    });
  });

  it('parses ACP JSON-RPC responses and session/update notifications', () => {
    expect(parseAcpMessage('{"jsonrpc":"2.0","id":2,"result":{"sessionId":"acp_1"}}')).toEqual({
      kind: 'response',
      id: 2,
      result: { sessionId: 'acp_1' },
    });
    expect(
      parseAcpMessage(
        JSON.stringify({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: 'acp_1',
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Hi!' } },
          },
        }),
      ),
    ).toEqual({ kind: 'text_chunk', text: 'Hi!' });
    expect(
      parseAcpMessage(
        JSON.stringify({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: 'acp_1',
            update: { sessionUpdate: 'tool_call', title: 'Read artifact' },
          },
        }),
      ),
    ).toEqual({ kind: 'progress', phase: 'working', detail: 'Read artifact' });
  });
});

describe('live mock-process adapter execution', () => {
  it('runs pi --mode rpc with strict LF framing, progress, abort, and print fallback', async () => {
    // 1. Happy path RPC mock with U+2028 inside JSON string.
    const rpcMock = await createMockBin(
      'pi-rpc',
      `
      let buf = '';
      process.stdin.setEncoding('utf8');
      process.stdin.on('data', (chunk) => {
        buf += chunk;
        let idx;
        while ((idx = buf.indexOf('\\n')) !== -1) {
          const line = buf.slice(0, idx);
          buf = buf.slice(idx + 1);
          const msg = JSON.parse(line);
          if (msg.type === 'prompt') {
            process.stdout.write(JSON.stringify({ type: 'tool_execution_start', toolName: 'curio_get' }) + '\\n');
            process.stdout.write(JSON.stringify({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'Part1\\u2028' } }) + '\\n');
            process.stdout.write(JSON.stringify({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'Part2' } }) + '\\n');
            process.stdout.write(JSON.stringify({ type: 'agent_settled' }) + '\\n');
          }
        }
      });
      `,
    );

    const progress: RunnerProgressEvent[] = [];
    const pi = getRunnerAdapter('pi');
    const result = await pi.run({
      slug: 'doc-rpc',
      prompt: 'Check it',
      cwd: rpcMock.dir,
      bin: rpcMock.bin,
      sessionDir: rpcMock.dir,
      onProgress: (ev) => progress.push(ev),
    });
    expect(result.replyText).toBe('Part1\u2028Part2');
    expect(result.sessionId).toBe(path.join(rpcMock.dir, 'doc-rpc.jsonl'));
    expect(progress).toContainEqual({ phase: 'working', detail: 'curio_get' });

    // 2. Abort path sends {"type":"abort"} over stdin.
    const abortMock = await createMockBin(
      'pi-abort',
      `
      import { writeFileSync } from 'node:fs';
      let buf = '';
      process.stdin.setEncoding('utf8');
      process.stdin.on('data', (chunk) => {
        buf += chunk;
        let idx;
        while ((idx = buf.indexOf('\\n')) !== -1) {
          const line = buf.slice(0, idx);
          buf = buf.slice(idx + 1);
          const msg = JSON.parse(line);
          if (msg.type === 'prompt') {
            process.stdout.write(JSON.stringify({ type: 'turn_start' }) + '\\n');
          } else if (msg.type === 'abort') {
            writeFileSync(${JSON.stringify(path.join(rpcMock.dir, 'abort-seen.txt'))}, 'aborted');
            process.exit(0);
          }
        }
      });
      `,
    );
    const ac = new AbortController();
    const abortPromise = pi.run({
      slug: 'doc-abort',
      prompt: 'Long run',
      cwd: abortMock.dir,
      bin: abortMock.bin,
      signal: ac.signal,
      onProgress: (ev) => {
        if (ev.phase === 'thinking') setTimeout(() => ac.abort(), 30);
      },
    });
    await expect(abortPromise).rejects.toBeInstanceOf(RunnerAbortError);

    // 3. Fallback to `--session <slug>.jsonl -p` when `--mode rpc` is rejected.
    const fallbackMock = await createMockBin(
      'pi-fallback',
      `
      if (process.argv.includes('--mode')) {
        process.stderr.write("error: unknown option '--mode'\\n");
        process.exit(2);
      }
      const pIdx = process.argv.indexOf('-p');
      process.stdout.write('Fallback reply: ' + process.argv[pIdx + 1]);
      `,
    );
    const fallbackRes = await pi.run({
      slug: 'doc-fb',
      prompt: 'Legacy pi',
      cwd: fallbackMock.dir,
      bin: fallbackMock.bin,
      sessionDir: fallbackMock.dir,
    });
    expect(fallbackRes.replyText).toBe('Fallback reply: Legacy pi');
  });

  it('runs claude, codex, opencode, and acp adapters end-to-end with session persistence', async () => {
    // Claude stream-json mock.
    const claudeMock = await createMockBin(
      'claude',
      `
      const resumed = process.argv.includes('--resume');
      process.stdout.write(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'cl-sess-1' }) + '\\n');
      process.stdout.write(JSON.stringify({ type: 'assistant', session_id: 'cl-sess-1', message: { content: [{ type: 'tool_use', name: 'curio_patch' }] } }) + '\\n');
      process.stdout.write(JSON.stringify({ type: 'result', session_id: 'cl-sess-1', result: resumed ? 'Resumed ok' : 'First ok', is_error: false }) + '\\n');
      `,
    );
    const claudeState: RunnerSessionState = { sessions: {}, startedSessions: new Set() };
    const claude = getRunnerAdapter('claude');
    const c1 = await claude.run({ slug: 'art-1', prompt: 'hi', cwd: claudeMock.dir, bin: claudeMock.bin, state: claudeState });
    expect(c1).toEqual({ replyText: 'First ok', sessionId: 'cl-sess-1', stepCount: 1 });
    const c2 = await claude.run({ slug: 'art-1', prompt: 'again', cwd: claudeMock.dir, bin: claudeMock.bin, state: claudeState });
    expect(c2).toEqual({ replyText: 'Resumed ok', sessionId: 'cl-sess-1', stepCount: 1 });

    // Codex exec --json / exec resume mock.
    const codexMock = await createMockBin(
      'codex',
      `
      const isResume = process.argv[2] === 'exec' && process.argv[3] === 'resume';
      const tid = isResume ? process.argv[4] : 'thr_live_42';
      process.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: tid }) + '\\n');
      process.stdout.write(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: isResume ? 'Resumed ' + tid : 'Started ' + tid } }) + '\\n');
      `,
    );
    const codexState: RunnerSessionState = { sessions: {} };
    const codex = getRunnerAdapter('codex');
    const x1 = await codex.run({ slug: 'art-2', prompt: 't1', cwd: codexMock.dir, bin: codexMock.bin, state: codexState });
    expect(x1).toMatchObject({ replyText: 'Started thr_live_42', sessionId: 'thr_live_42' });
    const x2 = await codex.run({ slug: 'art-2', prompt: 't2', cwd: codexMock.dir, bin: codexMock.bin, state: codexState });
    expect(x2).toMatchObject({ replyText: 'Resumed thr_live_42', sessionId: 'thr_live_42' });

    // opencode mock.
    const opencodeMock = await createMockBin(
      'opencode',
      `
      const sIdx = process.argv.indexOf('--session');
      const sid = sIdx >= 0 ? process.argv[sIdx + 1] : 'ses_oc_9';
      process.stdout.write(JSON.stringify({ type: 'text', sessionID: sid, part: { text: 'OC:' + sid } }) + '\\n');
      `,
    );
    const ocState: RunnerSessionState = { sessions: {} };
    const opencode = getRunnerAdapter('opencode');
    const o1 = await opencode.run({ slug: 'art-3', prompt: 'go', cwd: opencodeMock.dir, bin: opencodeMock.bin, state: ocState });
    expect(o1).toMatchObject({ replyText: 'OC:ses_oc_9', sessionId: 'ses_oc_9' });
    expect(ocState.sessions?.['art-3']).toBe('ses_oc_9');

    // ACP v1 handshake + cancel mock.
    const acpMock = await createMockBin(
      'acp',
      `
      let buf = '';
      process.stdin.setEncoding('utf8');
      process.stdin.on('data', (chunk) => {
        buf += chunk;
        let idx;
        while ((idx = buf.indexOf('\\n')) !== -1) {
          const line = buf.slice(0, idx);
          buf = buf.slice(idx + 1);
          const msg = JSON.parse(line);
          if (msg.method === 'initialize') {
            process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } }) + '\\n');
          } else if (msg.method === 'session/new') {
            process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'acp_sess_7' } }) + '\\n');
          } else if (msg.method === 'session/prompt') {
            const text = msg.params.prompt[0].text;
            if (text === 'WAIT_FOREVER') {
              process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp_sess_7', update: { sessionUpdate: 'tool_call', title: 'Slow op' } } }) + '\\n');
              return;
            }
            process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp_sess_7', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Hello ' } } } }) + '\\n');
            process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp_sess_7', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'from ACP' } } } }) + '\\n');
            process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } }) + '\\n');
          } else if (msg.method === 'session/cancel') {
            process.exit(0);
          }
        }
      });
      `,
    );
    const acpState: RunnerSessionState = { sessions: {} };
    const acp = getRunnerAdapter('acp');
    const a1 = await acp.run({ slug: 'art-4', prompt: 'hello', cwd: acpMock.dir, bin: acpMock.bin, state: acpState });
    expect(a1).toMatchObject({ replyText: 'Hello from ACP', sessionId: 'acp_sess_7' });

    const acpAc = new AbortController();
    const aCancel = acp.run({
      slug: 'art-4',
      prompt: 'WAIT_FOREVER',
      cwd: acpMock.dir,
      bin: acpMock.bin,
      signal: acpAc.signal,
      onProgress: (ev) => {
        if (ev.phase === 'working') acpAc.abort();
      },
    });
    await expect(aCancel).rejects.toBeInstanceOf(RunnerAbortError);
  });

  it('retries claude with --resume when a fresh --session-id collides, and surfaces structured exit/spawn errors', async () => {
    expect(isClaudeSessionCollision('Error: Session ID abc is already in use')).toBe(true);
    expect(isClaudeSessionCollision('session id already exists')).toBe(true);
    expect(isClaudeSessionCollision('rate limited')).toBe(false);

    const claudeMock = await createMockBin(
      'claude-collide',
      `
      if (process.argv.includes('--session-id')) {
        process.stderr.write('Error: Session ID ' + process.argv[3] + ' is already in use\\n');
        process.exit(1);
      }
      process.stdout.write(JSON.stringify({ type: 'system', subtype: 'init', session_id: process.argv[3] }) + '\\n');
      process.stdout.write(JSON.stringify({ type: 'result', session_id: process.argv[3], result: 'Resumed after collision', is_error: false }) + '\\n');
      `,
    );
    const state: RunnerSessionState = { sessions: {}, startedSessions: new Set() };
    const claude = getRunnerAdapter('claude');
    const res = await claude.run({ slug: 'art-c', agentName: 'claude-docs', prompt: 'hi', cwd: claudeMock.dir, bin: claudeMock.bin, state });
    expect(res.replyText).toBe('Resumed after collision');
    expect(res.sessionId).toBe(sessionUuidFor('claude-docs', 'art-c'));
    expect(state.sessions?.['art-c']).toBe(res.sessionId);
    // A rotated generation derives a different deterministic UUID.
    expect(sessionUuidFor('claude-docs', 'art-c', 'g1')).not.toBe(sessionUuidFor('claude-docs', 'art-c'));

    // A genuine failure is a RunnerExitError with the exit code preserved (no retry loop).
    const failing = await createMockBin('claude-fail', `process.stderr.write('boom\\n'); process.exit(3);`);
    await expect(claude.run({ slug: 'art-f', prompt: 'hi', cwd: failing.dir, bin: failing.bin })).rejects.toMatchObject({
      name: 'ClaudeRunFailure',
      exitCode: 3,
      detail: 'boom',
    });
    await expect(claude.run({ slug: 'art-f', prompt: 'hi', cwd: failing.dir, bin: failing.bin })).rejects.toBeInstanceOf(RunnerExitError);

    // A missing binary is a RunnerSpawnError carrying the errno code.
    await expect(
      getRunnerAdapter('codex').run({ slug: 'x', prompt: 'hi', cwd: failing.dir, bin: path.join(failing.dir, 'missing-bin') }),
    ).rejects.toMatchObject({ name: 'RunnerSpawnError', code: 'ENOENT' });
    await expect(
      getRunnerAdapter('codex').run({ slug: 'x', prompt: 'hi', cwd: failing.dir, bin: path.join(failing.dir, 'missing-bin') }),
    ).rejects.toBeInstanceOf(RunnerSpawnError);
  });

  it('terminates detached process groups on timeout and drains trailing stdout before close', async () => {
    const { dir, bin: flushBin } = await createMockBin(
      'flush-before-exit',
      `
      // Write a partial chunk, then flush final JSON line immediately before exit.
      process.stdout.write(JSON.stringify({ type: 'text', sessionID: 'ses_flush', part: { text: 'Hello ' } }) + '\\n');
      setTimeout(() => {
        process.stdout.write(JSON.stringify({ type: 'text', sessionID: 'ses_flush', part: { text: 'World' } }) + '\\n');
        process.exit(0);
      }, 20);
      `,
    );
    const opencode = getRunnerAdapter('opencode');
    const res = await opencode.run({ slug: 'flush-test', prompt: 'hi', cwd: dir, bin: flushBin });
    expect(res.replyText).toBe('Hello World');

    const gcPidFile = path.join(dir, 'gc.pid');
    const { bin: groupBin } = await createMockBin(
      'group-timeout',
      `
      import { spawn } from 'node:child_process';
      import { writeFileSync } from 'node:fs';
      const gc = spawn('/bin/sh', ['-c', 'trap "" TERM; sleep 30'], { stdio: 'ignore' });
      writeFileSync(${JSON.stringify(gcPidFile)}, String(gc.pid));
      process.on('SIGTERM', () => {});
      setTimeout(() => {}, 30000);
      `,
    );
    await expect(
      opencode.run({ slug: 'timeout-test', prompt: 'hang', cwd: dir, bin: groupBin, timeoutMs: 700 }),
    ).rejects.toThrow(/timed out/i);

    const { readFile } = await import('node:fs/promises');
    const gcPid = Number((await readFile(gcPidFile, 'utf8')).trim());
    expect(gcPid).toBeGreaterThan(0);
    await new Promise((resolve) => setTimeout(resolve, 650));
    expect(() => process.kill(gcPid, 0)).toThrow();
  });
});

describe('blocked tool parsing (claude and codex)', () => {
  it('parses permission_denied system messages and result permission_denials defensively', async () => {
    const event = parseClaudeStreamLine(
      JSON.stringify({
        type: 'system',
        subtype: 'permission_denied',
        session_id: 's-1',
        tool_name: 'mcp__curio__curio_patch',
        input: { secret: 'never-return-arguments' },
      }),
    );
    expect(event).toEqual({
      kind: 'blocked_tool',
      sessionId: 's-1',
      toolNames: ['mcp__curio__curio_patch'],
    });

    const claudeMock = await createMockBin(
      'claude-blocked',
      `
      process.stdout.write(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'cl-s1' }) + '\\n');
      process.stdout.write(JSON.stringify({ type: 'system', subtype: 'permission_denied', session_id: 'cl-s1', tool_name: 'mcp__curio__curio_patch', input: { body: 'secret args' } }) + '\\n');
      process.stdout.write(JSON.stringify({
        type: 'result',
        session_id: 'cl-s1',
        result: '',
        is_error: false,
        permission_denials: [
          { tool_name: 'mcp__curio__curio_patch', tool_use_id: 't1', input: { body: 'secret args' } },
          { tool_name: 'mcp__curio__curio_propose' },
          { tool_name: 'hostile name with spaces' },
          { tool_name: 'x'.repeat(101) },
          ...Array.from({ length: 12 }, (_, i) => ({ tool_name: 'blocked_tool_' + i })),
        ],
      }) + '\\n');
      `,
    );
    const claude = getRunnerAdapter('claude');
    const res = await claude.run({ slug: 'art-blocked', prompt: 'hi', cwd: claudeMock.dir, bin: claudeMock.bin });
    expect(res.replyText).toBe('');
    expect(res.blockedTools).toHaveLength(10);
    expect(res.blockedTools?.slice(0, 2)).toEqual(['mcp__curio__curio_patch', 'mcp__curio__curio_propose']);
    expect(res.blockedTools).not.toContain('hostile name with spaces');
    expect(res.blockedTools?.every((name) => /^[A-Za-z0-9_.:-]{1,100}$/.test(name))).toBe(true);
  });

  it('parses cancelled and approval-unavailable codex mcp_tool_call items only', async () => {
    expect(
      parseCodexJsonLine(
        JSON.stringify({
          type: 'item.completed',
          item: {
            type: 'mcp_tool_call',
            tool: 'curio.curio_patch',
            status: 'failed',
            arguments: { secret: 'never-return' },
            error: { message: 'user cancelled MCP tool call' },
          },
        }),
      ),
    ).toEqual({ kind: 'blocked_tool', toolNames: ['curio.curio_patch'] });
    expect(
      parseCodexJsonLine(
        JSON.stringify({
          type: 'item.completed',
          item: {
            type: 'mcp_tool_call',
            name: 'curio_propose',
            error: { message: 'interactive approval is unavailable in exec mode' },
          },
        }),
      ),
    ).toEqual({ kind: 'blocked_tool', toolNames: ['curio_propose'] });
    // A non-permission failure is not reported as blocked.
    expect(
      parseCodexJsonLine(
        JSON.stringify({
          type: 'item.completed',
          item: { type: 'mcp_tool_call', tool: 'curio_patch', error: { message: 'artifact not found' } },
        }),
      ),
    ).toEqual({ kind: 'ignore' });

    const codexMock = await createMockBin(
      'codex-blocked',
      `
      process.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: 'thr-b1' }) + '\\n');
      process.stdout.write(JSON.stringify({ type: 'item.completed', item: { type: 'mcp_tool_call', tool: 'mcp__curio__curio_patch', error: { message: 'user cancelled MCP tool call' } } }) + '\\n');
      process.stdout.write(JSON.stringify({ type: 'item.completed', item: { type: 'mcp_tool_call', tool: 'curio_get', error: { message: 'interactive approval is unavailable in exec mode' } } }) + '\\n');
      process.stdout.write(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'Could not edit.' } }) + '\\n');
      `,
    );
    const codex = getRunnerAdapter('codex');
    const res = await codex.run({ slug: 'art-codex-blocked', prompt: 'hi', cwd: codexMock.dir, bin: codexMock.bin });
    expect(res.replyText).toBe('Could not edit.');
    expect(res.blockedTools).toEqual(['mcp__curio__curio_patch', 'curio_get']);
  });
});
