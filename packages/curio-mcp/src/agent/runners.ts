/**
 * Unified RunnerAdapter layer for Curio's always-on agent daemon.
 *
 * Supports five local agent CLIs behind a single streaming, abortable contract:
 *   - `pi`: `pi --mode rpc` (strict LF `\n` framing, `abort` on signal) with `--session <slug>.jsonl -p` fallback
 *   - `claude`: `claude --output-format stream-json --verbose` + `--session-id` / `--resume`
 *   - `codex`: `codex exec --json` + `codex exec resume <thread_id> --json`
 *   - `opencode`: `opencode run [--session <id>] [--attach <url>]`
 *   - `acp`: Agent Client Protocol v1 nd-JSON stdio (`initialize` -> `session/new` -> `session/prompt`, `session/cancel`)
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { stepDetail } from './run-events.js';

export const RUNNER_KINDS = ['pi', 'claude', 'codex', 'opencode', 'acp'] as const;
export type RunnerKind = (typeof RUNNER_KINDS)[number];

export type RunnerProgressPhase = 'thinking' | 'working' | 'done' | 'cancelled' | 'error';

export interface RunnerProgressEvent {
  phase: RunnerProgressPhase;
  detail?: string | undefined;
}

export interface RunnerSessionState {
  /** Per-slug persisted session/thread ids (e.g. claude session_id, codex thread_id, opencode/acp session id). */
  sessions?: Record<string, string> | undefined;
  /** Backwards-compatible tracker for slugs that have already started a session. */
  startedSessions?: Set<string> | string[] | undefined;
}

export interface RunnerRunOptions {
  slug: string;
  prompt: string;
  cwd: string;
  /** Optional binary override (defaults to the adapter's CLI name). */
  bin?: string | undefined;
  /** Optional agent handle (used for deterministic per-artifact session UUIDs). */
  agentName?: string | undefined;
  model?: string | undefined;
  system?: string | undefined;
  extraArgs?: string[] | undefined;
  /** Directory storing per-artifact session files (used by `pi`). */
  sessionDir?: string | undefined;
  /** Explicit session file for `pi` (overrides `sessionDir/<slug>.jsonl`; lets the supervisor rotate sessions). */
  sessionFile?: string | undefined;
  /** Seed appended to the deterministic Claude session UUID so a rotated session gets a fresh id. */
  sessionSeed?: string | undefined;
  /** Optional server URL for `opencode run --attach <url>`. */
  attachUrl?: string | undefined;
  /** Mutable session state map read/updated across turns. */
  state?: RunnerSessionState | undefined;
  /** AbortSignal for cancelling an in-flight run (e.g. 🚫 reaction). */
  signal?: AbortSignal | undefined;
  /** Hard execution timeout in milliseconds (default: 600_000). */
  timeoutMs?: number | undefined;
  /** Max UTF-8 bytes buffered for stdout/stderr (default: 2 MiB). */
  maxOutputBytes?: number | undefined;
  /** Optional environment overrides merged over `process.env`. */
  env?: NodeJS.ProcessEnv | undefined;
  /** Optional ephemeral progress callback (`thinking` / `working`). */
  onProgress?: ((event: RunnerProgressEvent) => void) | undefined;
}

export interface RunnerResult {
  replyText: string;
  sessionId?: string | undefined;
  /** Tool calls observed during the run (0 when the runner exposes no event stream). */
  stepCount: number;
  /** Name of the last tool that reported an error, when the runner exposes one. */
  failedTool?: string | undefined;
  /** True when the runner reported its own agent loop as aborted even though it exited 0. */
  aborted?: boolean | undefined;
}

export interface RunnerAdapter {
  readonly kind: RunnerKind;
  readonly defaultBin: string;
  run(options: RunnerRunOptions): Promise<RunnerResult>;
}

const DEFAULT_TIMEOUT_MS = 600_000;
const DEFAULT_MAX_OUTPUT_BYTES = 2 * 1024 * 1024;
const KILL_GRACE_MS = 500;

export class RunnerAbortError extends Error {
  readonly code = 'ABORT_ERR';
  constructor(message = 'Agent run was cancelled.') {
    super(message);
    this.name = 'RunnerAbortError';
  }
}

export class RunnerTimeoutError extends Error {
  readonly code = 'ETIMEDOUT';
  constructor(timeoutMs: number) {
    super(`Agent run timed out after ${timeoutMs}ms.`);
    this.name = 'RunnerTimeoutError';
  }
}

/** The runner process ended without a usable reply (non-zero exit, signal, or protocol error). */
export class RunnerExitError extends Error {
  constructor(
    bin: string,
    readonly exitCode: number | null,
    readonly signal: NodeJS.Signals | null,
    /** Short diagnostic (stderr / protocol error), for logs only — never persisted. */
    readonly detail: string,
    readonly failedTool?: string | undefined,
  ) {
    super(
      `${bin} exited with ${signal ? `signal ${signal}` : `code ${String(exitCode)}`}${detail ? `: ${detail.slice(0, 400)}` : ''}`,
    );
    this.name = 'RunnerExitError';
  }
}

/** The runner binary could not be started (ENOENT, EACCES, ...). */
export class RunnerSpawnError extends Error {
  constructor(
    bin: string,
    readonly code: string | undefined,
    cause: Error,
  ) {
    super(`Failed to spawn ${bin}${code ? ` (${code})` : ''}: ${cause.message}`);
    this.name = 'RunnerSpawnError';
  }
}

function asSpawnError(bin: string, err: Error): RunnerSpawnError {
  const code = (err as NodeJS.ErrnoException).code;
  return new RunnerSpawnError(bin, typeof code === 'string' ? code : undefined, err);
}

/**
 * Strict LF (`\n`) line splitter.
 *
 * Intentionally avoids Node's `readline`, which also splits on Unicode U+2028/U+2029
 * separators that can legitimately appear inside JSON string literals.
 */
export class LfLineSplitter {
  private buffer = '';
  private readonly maxLineBytes: number;

  constructor(maxLineBytes = 4 * 1024 * 1024) {
    this.maxLineBytes = maxLineBytes;
  }

  push(chunk: string | Buffer): string[] {
    const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    this.buffer += text;
    const lines: string[] = [];
    let newlineIndex = this.buffer.indexOf('\n');
    while (newlineIndex !== -1) {
      let line = this.buffer.slice(0, newlineIndex);
      if (line.endsWith('\r')) line = line.slice(0, -1);
      lines.push(line);
      this.buffer = this.buffer.slice(newlineIndex + 1);
      newlineIndex = this.buffer.indexOf('\n');
    }
    if (Buffer.byteLength(this.buffer, 'utf8') > this.maxLineBytes) {
      // Bound memory if a misbehaving process streams megabytes without LF.
      this.buffer = this.buffer.slice(-Math.floor(this.maxLineBytes / 2));
    }
    return lines;
  }

  flush(): string[] {
    if (this.buffer.length === 0) return [];
    let line = this.buffer;
    if (line.endsWith('\r')) line = line.slice(0, -1);
    this.buffer = '';
    return [line];
  }
}

/** Caps accumulated text to `maxBytes` UTF-8 bytes so runaway output cannot OOM the daemon. */
class BoundedText {
  private text = '';
  private bytes = 0;

  constructor(private readonly maxBytes: number) {}

  append(chunk: string): void {
    if (!chunk || this.bytes >= this.maxBytes) return;
    const chunkBytes = Buffer.byteLength(chunk, 'utf8');
    if (this.bytes + chunkBytes <= this.maxBytes) {
      this.text += chunk;
      this.bytes += chunkBytes;
      return;
    }
    const remaining = this.maxBytes - this.bytes;
    if (remaining <= 0) return;
    const sliced = Buffer.from(chunk, 'utf8').subarray(0, remaining).toString('utf8');
    this.text += sliced;
    this.bytes = this.maxBytes;
  }

  value(): string {
    return this.text;
  }
}

/** Deterministic RFC 4122 v4-formatted UUID for per-artifact sessions. */
export function sessionUuidFor(agentName: string, slug: string, seed?: string): string {
  const material = seed ? `curio-daemon:${agentName}:${slug}#${seed}` : `curio-daemon:${agentName}:${slug}`;
  const hex = createHash('sha256').update(material).digest('hex');
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    `4${hex.slice(13, 16)}`,
    `8${hex.slice(17, 20)}`,
    hex.slice(20, 32),
  ].join('-');
}

function getSessionId(state: RunnerSessionState | undefined, slug: string): string | undefined {
  const val = state?.sessions?.[slug];
  return typeof val === 'string' && val.trim().length > 0 ? val.trim() : undefined;
}

function hasStartedSession(state: RunnerSessionState | undefined, slug: string): boolean {
  if (!state?.startedSessions) return false;
  if (state.startedSessions instanceof Set) return state.startedSessions.has(slug);
  return state.startedSessions.includes(slug);
}

function recordSession(state: RunnerSessionState | undefined, slug: string, sessionId?: string): void {
  if (!state) return;
  if (sessionId) {
    if (!state.sessions) state.sessions = {};
    state.sessions[slug] = sessionId;
  }
  if (state.startedSessions instanceof Set) {
    state.startedSessions.add(slug);
  } else if (Array.isArray(state.startedSessions) && !state.startedSessions.includes(slug)) {
    state.startedSessions.push(slug);
  }
}

function prependSystem(system: string | undefined, prompt: string): string {
  const trimmed = system?.trim();
  return trimmed ? `System instructions: ${trimmed}\n\n${prompt}` : prompt;
}

function truncateDetail(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return trimmed.length > 120 ? `${trimmed.slice(0, 117)}...` : trimmed;
}

/** Tool names come from the runner's registry (incl. `server__tool` MCP names); anything else is dropped. */
function safeToolName(value: unknown): string | undefined {
  const name = String(value ?? '').trim();
  return /^[A-Za-z0-9_.:-]{1,64}$/.test(name) ? name : undefined;
}

/** Per-run tool-call accounting shared by the streaming adapters. */
class RunStats {
  stepCount = 0;
  failedTool: string | undefined;
  aborted = false;
  private lastDetail: string | undefined;
  private readonly toolNames = new Map<string, string>();

  /** Returns false when the step duplicates the previous one (retry loops do not flood the feed). */
  start(toolCallId: unknown, toolName: unknown, detail: string | undefined): boolean {
    this.stepCount += 1;
    if (typeof toolCallId === 'string' && typeof toolName === 'string') this.toolNames.set(toolCallId, toolName);
    if (detail !== undefined && detail === this.lastDetail) return false;
    this.lastDetail = detail;
    return true;
  }

  fail(toolCallId: unknown, toolName: unknown): void {
    const resolved = safeToolName(toolName) ?? (typeof toolCallId === 'string' ? safeToolName(this.toolNames.get(toolCallId)) : undefined);
    this.failedTool = resolved ?? 'tool';
  }
}

function pathForPiSession(options: Pick<RunnerRunOptions, 'slug' | 'sessionDir' | 'sessionFile'>): string | undefined {
  if (options.sessionFile) return options.sessionFile;
  if (options.sessionDir) return path.join(options.sessionDir, `${options.slug}.jsonl`);
  return undefined;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function extractTextFromContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const item of content) {
    const rec = asRecord(item);
    if (!rec) continue;
    if (rec.type === 'text' && typeof rec.text === 'string') {
      parts.push(rec.text);
    }
  }
  return parts.join('');
}

function killProcessGroup(pid: number | undefined, signal: NodeJS.Signals): void {
  if (!pid || pid <= 0) return;
  if (process.platform !== 'win32') {
    try {
      process.kill(-pid, signal);
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') return;
    }
  }
  try {
    process.kill(pid, signal);
  } catch {
    // Process already exited.
  }
}

function isProcessGroupAlive(pid: number | undefined): boolean {
  if (!pid || pid <= 0) return false;
  if (process.platform !== 'win32') {
    try {
      process.kill(-pid, 0);
      return true;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'EPERM';
    }
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function terminateChild(child: ChildProcess, graceMs = KILL_GRACE_MS): void {
  const pid = child.pid;
  if (!pid) return;
  if (child.exitCode !== null || child.signalCode !== null) {
    if (isProcessGroupAlive(pid)) {
      killProcessGroup(pid, 'SIGKILL');
    }
    return;
  }
  killProcessGroup(pid, 'SIGTERM');
  const timer = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null || isProcessGroupAlive(pid)) {
      killProcessGroup(pid, 'SIGKILL');
    }
  }, graceMs);
  timer.unref?.();
}

function writeJsonLine(child: ChildProcess, payload: unknown): boolean {
  if (!child.stdin || child.stdin.destroyed || !child.stdin.writable) return false;
  try {
    child.stdin.write(`${JSON.stringify(payload)}\n`);
    return true;
  } catch {
    return false;
  }
}

/* ============================================================================
 * 1. Pi runner (`pi --mode rpc` with `--session <slug>.jsonl -p` fallback)
 * ========================================================================== */

export function buildPiRpcArgs(
  options: Pick<RunnerRunOptions, 'slug' | 'model' | 'system' | 'extraArgs' | 'sessionDir' | 'sessionFile'>,
): string[] {
  const args = ['--mode', 'rpc'];
  const sessionFile = pathForPiSession(options);
  if (sessionFile) args.push('--session', sessionFile);
  if (options.model?.trim()) args.push('--model', options.model.trim());
  if (options.system?.trim()) args.push('--append-system-prompt', options.system.trim());
  if (options.extraArgs?.length) args.push(...options.extraArgs);
  return args;
}

export function buildPiPrintArgs(
  options: Pick<RunnerRunOptions, 'slug' | 'prompt' | 'model' | 'system' | 'extraArgs' | 'sessionDir' | 'sessionFile'>,
): string[] {
  const args: string[] = [];
  const sessionFile = pathForPiSession(options);
  if (sessionFile) args.push('--session', sessionFile);
  if (options.model?.trim()) args.push('--model', options.model.trim());
  if (options.system?.trim()) args.push('--append-system-prompt', options.system.trim());
  if (options.extraArgs?.length) args.push(...options.extraArgs);
  args.push('-p', options.prompt);
  return args;
}

export type PiRpcParsedEvent =
  | { kind: 'progress'; phase: 'thinking' | 'working'; detail?: string | undefined }
  | { kind: 'tool_start'; toolCallId?: string | undefined; toolName?: string | undefined; detail: string }
  | { kind: 'tool_failed'; toolCallId?: string | undefined; toolName?: string | undefined }
  | { kind: 'text_delta'; delta: string }
  | { kind: 'assistant_message'; text: string }
  /** An assistant message ended with `stopReason: aborted|error`; its text is not a reply. */
  | { kind: 'assistant_discarded'; aborted: boolean }
  /** `agent_end` with `willRetry: true`: Pi retries the turn; prior partial text is not the reply. */
  | { kind: 'retry' }
  | { kind: 'settled'; text?: string | undefined; aborted: boolean }
  | { kind: 'error'; message: string; command?: string | undefined }
  | { kind: 'ignore' };

export function parsePiRpcLine(line: string): PiRpcParsedEvent {
  const trimmed = line.trim();
  if (!trimmed || !trimmed.startsWith('{')) return { kind: 'ignore' };
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { kind: 'ignore' };
  }
  const obj = asRecord(parsed);
  if (!obj) return { kind: 'ignore' };
  const type = asString(obj.type);

  if (type === 'response' && obj.success === false) {
    return {
      kind: 'error',
      message: asString(obj.error) ?? 'Pi RPC command failed.',
      command: asString(obj.command),
    };
  }
  if (type === 'agent_start') {
    return { kind: 'progress', phase: 'thinking', detail: 'starting' };
  }
  if (type === 'turn_start') {
    return { kind: 'progress', phase: 'thinking' };
  }
  if (type === 'tool_execution_start') {
    const toolName = asString(obj.toolName) ?? asString(obj.name);
    return {
      kind: 'tool_start',
      toolCallId: asString(obj.toolCallId),
      toolName,
      detail: stepDetail(toolName, obj.args),
    };
  }
  if (type === 'tool_execution_end') {
    if (obj.isError !== true) return { kind: 'ignore' };
    return { kind: 'tool_failed', toolCallId: asString(obj.toolCallId), toolName: asString(obj.toolName) };
  }
  if (type === 'message_update') {
    const inner = asRecord(obj.assistantMessageEvent);
    if (inner?.type === 'text_delta' && typeof inner.delta === 'string') {
      return { kind: 'text_delta', delta: inner.delta };
    }
    return { kind: 'ignore' };
  }
  if (type === 'message_end') {
    const message = asRecord(obj.message);
    if (message?.role === 'assistant') {
      const stopReason = asString(message.stopReason);
      if (stopReason === 'aborted' || stopReason === 'error') {
        return { kind: 'assistant_discarded', aborted: stopReason === 'aborted' };
      }
      const text = extractTextFromContent(message.content);
      if (text) return { kind: 'assistant_message', text };
    }
    return { kind: 'ignore' };
  }
  if (type === 'agent_end' && obj.willRetry === true) {
    return { kind: 'retry' };
  }
  if (type === 'agent_end' || type === 'agent_settled') {
    let lastAssistantText: string | undefined;
    if (Array.isArray(obj.messages)) {
      for (let i = obj.messages.length - 1; i >= 0; i -= 1) {
        const msg = asRecord(obj.messages[i]);
        if (msg?.role === 'assistant') {
          const text = extractTextFromContent(msg.content);
          if (text) {
            lastAssistantText = text;
            break;
          }
        }
      }
    }
    return { kind: 'settled', text: lastAssistantText, aborted: obj.aborted === true };
  }
  return { kind: 'ignore' };
}

function isRpcUnsupportedFailure(message: string): boolean {
  return /unknown option|unrecognized option|invalid option|unknown argument|unexpected argument|--mode/i.test(message);
}

async function runPiRpc(options: RunnerRunOptions): Promise<RunnerResult> {
  const bin = options.bin ?? 'pi';
  const args = buildPiRpcArgs(options);
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
  const sessionId = pathForPiSession(options);

  return new Promise<RunnerResult>((resolve, reject) => {
    if (options.signal?.aborted) {
      reject(new RunnerAbortError());
      return;
    }

    const child = spawn(bin, args, {
      cwd: options.cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: options.env ?? process.env,
      detached: process.platform !== 'win32',
    });

    const splitter = new LfLineSplitter();
    const deltaText = new BoundedText(maxOutputBytes);
    const rawStdout = new BoundedText(maxOutputBytes);
    const stderrBuf = new BoundedText(Math.min(maxOutputBytes, 64 * 1024));
    const stats = new RunStats();
    let lastAssistantText = '';
    let settled = false;
    let sawRpcOutput = false;
    let rpcSettledReply: string | null = null;
    let rpcSettledError: Error | null = null;

    const cleanup = (): void => {
      clearTimeout(timeoutTimer);
      options.signal?.removeEventListener('abort', onAbort);
    };

    const finishResolve = (replyText: string): void => {
      if (settled) return;
      settled = true;
      cleanup();
      recordSession(options.state, options.slug, sessionId);
      resolve({
        replyText: replyText.trim(),
        sessionId,
        stepCount: stats.stepCount,
        failedTool: stats.failedTool,
        aborted: stats.aborted,
      });
    };

    const finishReject = (err: Error): void => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const beginGracefulStop = (): void => {
      try {
        child.stdin?.end();
      } catch {
        // Ignore closed pipe.
      }
      terminateChild(child, 250);
    };

    const onAbort = (): void => {
      if (settled) return;
      options.onProgress?.({ phase: 'cancelled' });
      writeJsonLine(child, { id: 'curio-abort', type: 'abort' });
      terminateChild(child, KILL_GRACE_MS);
      finishReject(new RunnerAbortError());
    };

    const timeoutTimer = setTimeout(() => {
      if (settled) return;
      writeJsonLine(child, { id: 'curio-abort', type: 'abort' });
      terminateChild(child, KILL_GRACE_MS);
      finishReject(new RunnerTimeoutError(timeoutMs));
    }, timeoutMs);
    timeoutTimer.unref?.();

    options.signal?.addEventListener('abort', onAbort, { once: true });

    const handleLine = (line: string): void => {
      if (settled || rpcSettledReply !== null || rpcSettledError !== null) return;
      const ev = parsePiRpcLine(line);
      if (ev.kind !== 'ignore') sawRpcOutput = true;
      if (ev.kind === 'progress') {
        options.onProgress?.({ phase: ev.phase, detail: ev.detail });
      } else if (ev.kind === 'tool_start') {
        if (stats.start(ev.toolCallId, ev.toolName, ev.detail)) {
          options.onProgress?.({ phase: 'working', detail: ev.detail });
        }
      } else if (ev.kind === 'tool_failed') {
        stats.fail(ev.toolCallId, ev.toolName);
      } else if (ev.kind === 'text_delta') {
        deltaText.append(ev.delta);
      } else if (ev.kind === 'assistant_message') {
        lastAssistantText = ev.text;
      } else if (ev.kind === 'assistant_discarded') {
        if (ev.aborted) stats.aborted = true;
      } else if (ev.kind === 'retry') {
        lastAssistantText = '';
        options.onProgress?.({ phase: 'thinking', detail: 'retrying' });
      } else if (ev.kind === 'settled') {
        if (ev.aborted) stats.aborted = true;
        rpcSettledReply = ev.text || lastAssistantText || deltaText.value();
        beginGracefulStop();
      } else if (ev.kind === 'error') {
        rpcSettledError = new Error(`pi rpc error: ${ev.message}`);
        beginGracefulStop();
      }
    };

    child.stdout?.on('data', (chunk: Buffer) => {
      rawStdout.append(chunk.toString('utf8'));
      for (const line of splitter.push(chunk)) {
        handleLine(line);
      }
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      stderrBuf.append(chunk.toString('utf8'));
    });

    child.on('error', (err) => {
      finishReject(asSpawnError(bin, err));
    });

    child.on('close', (code, signal) => {
      if (settled) return;
      for (const line of splitter.flush()) {
        handleLine(line);
      }
      if (settled) return;
      if (rpcSettledError) {
        finishReject(new RunnerExitError(bin, code, signal, rpcSettledError.message, stats.failedTool));
        return;
      }
      if (rpcSettledReply !== null) {
        finishResolve(rpcSettledReply);
        return;
      }
      const errText = stderrBuf.value().trim();
      if (code === 0) {
        // A wrapper binary that never spoke RPC but exited cleanly: treat plain stdout as the reply.
        const reply = sawRpcOutput ? lastAssistantText || deltaText.value() : rawStdout.value();
        finishResolve(reply);
      } else {
        const err = new RunnerExitError(bin, code, signal, errText, stats.failedTool) as RunnerExitError & {
          rpcFallbackEligible?: boolean;
        };
        if (!sawRpcOutput && isRpcUnsupportedFailure(errText)) {
          err.rpcFallbackEligible = true;
        }
        finishReject(err);
      }
    });

    options.onProgress?.({ phase: 'thinking' });
    writeJsonLine(child, { id: 'curio-prompt', type: 'prompt', message: options.prompt });
  });
}

async function runPiPrintFallback(options: RunnerRunOptions): Promise<RunnerResult> {
  const bin = options.bin ?? 'pi';
  const args = buildPiPrintArgs(options);
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
  const sessionId = pathForPiSession(options);

  return new Promise<RunnerResult>((resolve, reject) => {
    if (options.signal?.aborted) {
      reject(new RunnerAbortError());
      return;
    }
    const child = spawn(bin, args, {
      cwd: options.cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: options.env ?? process.env,
      detached: process.platform !== 'win32',
    });
    const stdoutBuf = new BoundedText(maxOutputBytes);
    const stderrBuf = new BoundedText(Math.min(maxOutputBytes, 64 * 1024));
    let settled = false;

    const cleanup = (): void => {
      clearTimeout(timeoutTimer);
      options.signal?.removeEventListener('abort', onAbort);
    };
    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      cleanup();
      options.onProgress?.({ phase: 'cancelled' });
      terminateChild(child, KILL_GRACE_MS);
      reject(new RunnerAbortError());
    };
    const timeoutTimer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      terminateChild(child, KILL_GRACE_MS);
      reject(new RunnerTimeoutError(timeoutMs));
    }, timeoutMs);
    timeoutTimer.unref?.();
    options.signal?.addEventListener('abort', onAbort, { once: true });

    child.stdout?.on('data', (chunk: Buffer) => stdoutBuf.append(chunk.toString('utf8')));
    child.stderr?.on('data', (chunk: Buffer) => stderrBuf.append(chunk.toString('utf8')));
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(asSpawnError(bin, err));
    });
    child.on('close', (code, signal) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (code === 0) {
        recordSession(options.state, options.slug, sessionId);
        resolve({ replyText: stdoutBuf.value().trim(), sessionId, stepCount: 0 });
      } else {
        reject(new RunnerExitError(bin, code, signal, stderrBuf.value().trim()));
      }
    });
  });
}

export function createPiRunner(): RunnerAdapter {
  return {
    kind: 'pi',
    defaultBin: 'pi',
    async run(options: RunnerRunOptions): Promise<RunnerResult> {
      try {
        return await runPiRpc(options);
      } catch (err) {
        if ((err as { rpcFallbackEligible?: boolean } | null)?.rpcFallbackEligible === true) {
          return runPiPrintFallback(options);
        }
        throw err;
      }
    },
  };
}

/* ============================================================================
 * 2. Claude Code runner (`claude --output-format stream-json --verbose`)
 * ========================================================================== */

/** Claude refuses `--session-id` for an id it already knows; the daemon then retries with `--resume`. */
export function isClaudeSessionCollision(detail: string): boolean {
  return /session[\s_-]*id.*(already|in use|exists|taken)|already (in use|exists)/i.test(detail);
}

export function buildClaudeArgs(
  options: Pick<RunnerRunOptions, 'slug' | 'prompt' | 'agentName' | 'model' | 'system' | 'extraArgs' | 'state' | 'sessionSeed'> & {
    forceResume?: boolean | undefined;
  },
): string[] {
  const existing = getSessionId(options.state, options.slug);
  const sessionId = existing ?? sessionUuidFor(options.agentName ?? 'claude', options.slug, options.sessionSeed);
  const resume = options.forceResume === true || Boolean(existing || hasStartedSession(options.state, options.slug));
  const args: string[] = [
    resume ? '--resume' : '--session-id',
    sessionId,
    '--output-format',
    'stream-json',
    '--verbose',
  ];
  if (options.model?.trim()) args.push('--model', options.model.trim());
  if (options.system?.trim()) args.push('--append-system-prompt', options.system.trim());
  if (options.extraArgs?.length) args.push(...options.extraArgs);
  args.push('-p', options.prompt);
  return args;
}

export type ClaudeStreamEvent =
  | { kind: 'init'; sessionId?: string | undefined }
  | { kind: 'assistant'; sessionId?: string | undefined; text?: string | undefined; toolName?: string | undefined }
  | { kind: 'result'; sessionId?: string | undefined; text: string; isError: boolean }
  | { kind: 'ignore' };

export function parseClaudeStreamLine(line: string): ClaudeStreamEvent {
  const trimmed = line.trim();
  if (!trimmed || !trimmed.startsWith('{')) return { kind: 'ignore' };
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { kind: 'ignore' };
  }
  const obj = asRecord(parsed);
  if (!obj) return { kind: 'ignore' };
  const type = asString(obj.type);
  const sessionId = asString(obj.session_id);

  if (type === 'system') {
    return { kind: 'init', sessionId };
  }
  if (type === 'assistant') {
    const message = asRecord(obj.message);
    const content = message?.content;
    let toolName: string | undefined;
    if (Array.isArray(content)) {
      for (const block of content) {
        const rec = asRecord(block);
        if (rec?.type === 'tool_use' && typeof rec.name === 'string') {
          toolName = rec.name;
        }
      }
    }
    const text = extractTextFromContent(content);
    return { kind: 'assistant', sessionId, text: text || undefined, toolName };
  }
  if (type === 'result') {
    return {
      kind: 'result',
      sessionId,
      text: asString(obj.result) ?? '',
      isError: obj.is_error === true,
    };
  }
  return { kind: 'ignore' };
}

class ClaudeRunFailure extends RunnerExitError {
  constructor(
    bin: string,
    exitCode: number | null,
    signal: NodeJS.Signals | null,
    detail: string,
    readonly resumed: boolean,
  ) {
    super(bin, exitCode, signal, detail);
    this.name = 'ClaudeRunFailure';
  }
}

function runClaudeOnce(options: RunnerRunOptions, forceResume: boolean): Promise<RunnerResult> {
      const bin = options.bin ?? 'claude';
      const args = buildClaudeArgs({ ...options, forceResume });
      const resumed = forceResume || Boolean(getSessionId(options.state, options.slug) || hasStartedSession(options.state, options.slug));
      const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
      const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;

      return new Promise<RunnerResult>((resolve, reject) => {
        if (options.signal?.aborted) {
          reject(new RunnerAbortError());
          return;
        }
        const child = spawn(bin, args, {
          cwd: options.cwd,
          stdio: ['ignore', 'pipe', 'pipe'],
          env: options.env ?? process.env,
          detached: process.platform !== 'win32',
        });

        const splitter = new LfLineSplitter();
        const stderrBuf = new BoundedText(Math.min(maxOutputBytes, 64 * 1024));
        const fallbackRaw = new BoundedText(maxOutputBytes);
        const stats = new RunStats();
        let sessionId =
          getSessionId(options.state, options.slug) ??
          sessionUuidFor(options.agentName ?? 'claude', options.slug, options.sessionSeed);
        let assistantText = '';
        let resultText: string | undefined;
        let resultIsError = false;
        let settled = false;

        const cleanup = (): void => {
          clearTimeout(timeoutTimer);
          options.signal?.removeEventListener('abort', onAbort);
        };
        const onAbort = (): void => {
          if (settled) return;
          settled = true;
          cleanup();
          options.onProgress?.({ phase: 'cancelled' });
          terminateChild(child, KILL_GRACE_MS);
          reject(new RunnerAbortError());
        };
        const timeoutTimer = setTimeout(() => {
          if (settled) return;
          settled = true;
          cleanup();
          terminateChild(child, KILL_GRACE_MS);
          reject(new RunnerTimeoutError(timeoutMs));
        }, timeoutMs);
        timeoutTimer.unref?.();
        options.signal?.addEventListener('abort', onAbort, { once: true });

        const handleLine = (line: string): void => {
          const ev = parseClaudeStreamLine(line);
          if (ev.kind === 'init') {
            if (ev.sessionId) sessionId = ev.sessionId;
            options.onProgress?.({ phase: 'thinking' });
          } else if (ev.kind === 'assistant') {
            if (ev.sessionId) sessionId = ev.sessionId;
            if (ev.toolName) {
              const detail = truncateDetail(ev.toolName);
              if (stats.start(undefined, ev.toolName, detail)) options.onProgress?.({ phase: 'working', detail });
            }
            if (ev.text) assistantText = ev.text;
          } else if (ev.kind === 'result') {
            if (ev.sessionId) sessionId = ev.sessionId;
            resultText = ev.text;
            resultIsError = ev.isError;
          } else if (line.trim() && !line.trim().startsWith('{')) {
            fallbackRaw.append(`${line}\n`);
          }
        };

        options.onProgress?.({ phase: 'thinking' });
        child.stdout?.on('data', (chunk: Buffer) => {
          for (const line of splitter.push(chunk)) handleLine(line);
        });
        child.stderr?.on('data', (chunk: Buffer) => stderrBuf.append(chunk.toString('utf8')));
        child.on('error', (err) => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(asSpawnError(bin, err));
        });
        child.on('close', (code, signal) => {
          if (settled) return;
          settled = true;
          cleanup();
          for (const line of splitter.flush()) handleLine(line);
          if (code === 0 && !resultIsError) {
            recordSession(options.state, options.slug, sessionId);
            const finalText = (resultText ?? assistantText) || fallbackRaw.value();
            resolve({ replyText: finalText.trim(), sessionId, stepCount: stats.stepCount });
          } else {
            const detail = (resultIsError && resultText ? resultText : stderrBuf.value()).trim();
            reject(new ClaudeRunFailure(bin, code, signal, detail, resumed));
          }
        });
      });
}

export function createClaudeRunner(): RunnerAdapter {
  return {
    kind: 'claude',
    defaultBin: 'claude',
    async run(options: RunnerRunOptions): Promise<RunnerResult> {
      try {
        return await runClaudeOnce(options, false);
      } catch (err) {
        // A fresh `--session-id` that Claude already knows (state file lost or trimmed): resume it.
        if (err instanceof ClaudeRunFailure && !err.resumed && isClaudeSessionCollision(err.detail) && !options.signal?.aborted) {
          return runClaudeOnce(options, true);
        }
        throw err;
      }
    },
  };
}

/* ============================================================================
 * 3. Codex runner (`codex exec --json` / `codex exec resume <thread_id> --json`)
 * ========================================================================== */

export function buildCodexArgs(
  options: Pick<RunnerRunOptions, 'slug' | 'prompt' | 'model' | 'system' | 'extraArgs' | 'state'>,
): string[] {
  const threadId = getSessionId(options.state, options.slug);
  const fullPrompt = prependSystem(options.system, options.prompt);
  const args = threadId ? ['exec', 'resume', threadId, '--json'] : ['exec', '--json'];
  if (options.model?.trim()) args.push('--model', options.model.trim());
  if (options.extraArgs?.length) args.push(...options.extraArgs);
  args.push(fullPrompt);
  return args;
}

export type CodexJsonEvent =
  | { kind: 'thread_started'; threadId: string }
  | { kind: 'progress'; phase: 'thinking' | 'working'; detail?: string | undefined }
  | { kind: 'message'; text: string }
  | { kind: 'error'; message: string }
  | { kind: 'ignore' };

export function parseCodexJsonLine(line: string): CodexJsonEvent {
  const trimmed = line.trim();
  if (!trimmed || !trimmed.startsWith('{')) return { kind: 'ignore' };
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { kind: 'ignore' };
  }
  const obj = asRecord(parsed);
  if (!obj) return { kind: 'ignore' };
  const type = asString(obj.type);

  if (type === 'thread.started') {
    const threadId = asString(obj.thread_id);
    if (threadId) return { kind: 'thread_started', threadId };
  }
  if (type === 'turn.started') {
    return { kind: 'progress', phase: 'thinking' };
  }
  if (type === 'item.started' || type === 'item.updated') {
    const item = asRecord(obj.item);
    const itemType = asString(item?.type);
    if (
      itemType === 'command_execution' ||
      itemType === 'mcp_tool_call' ||
      itemType === 'tool_call' ||
      itemType === 'web_search' ||
      itemType === 'file_change'
    ) {
      const detail =
        asString(item?.tool) ??
        asString(item?.name) ??
        asString(item?.command) ??
        itemType;
      return { kind: 'progress', phase: 'working', detail: truncateDetail(detail) };
    }
  }
  if (type === 'item.completed') {
    const item = asRecord(obj.item);
    const itemType = asString(item?.type);
    if (itemType === 'agent_message' || (itemType === 'message' && item?.role === 'assistant')) {
      const text = asString(item?.text) ?? extractTextFromContent(item?.content);
      if (text) return { kind: 'message', text };
    }
  }
  if (type === 'turn.failed' || type === 'error') {
    const errObj = asRecord(obj.error);
    const message = asString(errObj?.message) ?? asString(obj.message) ?? 'Codex turn failed.';
    return { kind: 'error', message };
  }
  return { kind: 'ignore' };
}

export function createCodexRunner(): RunnerAdapter {
  return {
    kind: 'codex',
    defaultBin: 'codex',
    run(options: RunnerRunOptions): Promise<RunnerResult> {
      const bin = options.bin ?? 'codex';
      const args = buildCodexArgs(options);
      const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
      const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;

      return new Promise<RunnerResult>((resolve, reject) => {
        if (options.signal?.aborted) {
          reject(new RunnerAbortError());
          return;
        }
        const child = spawn(bin, args, {
          cwd: options.cwd,
          stdio: ['ignore', 'pipe', 'pipe'],
          env: options.env ?? process.env,
          detached: process.platform !== 'win32',
        });

        const splitter = new LfLineSplitter();
        const stderrBuf = new BoundedText(Math.min(maxOutputBytes, 64 * 1024));
        const fallbackRaw = new BoundedText(maxOutputBytes);
        const stats = new RunStats();
        let threadId = getSessionId(options.state, options.slug);
        let lastMessage = '';
        let jsonError: string | undefined;
        let settled = false;

        const cleanup = (): void => {
          clearTimeout(timeoutTimer);
          options.signal?.removeEventListener('abort', onAbort);
        };
        const onAbort = (): void => {
          if (settled) return;
          settled = true;
          cleanup();
          options.onProgress?.({ phase: 'cancelled' });
          terminateChild(child, KILL_GRACE_MS);
          reject(new RunnerAbortError());
        };
        const timeoutTimer = setTimeout(() => {
          if (settled) return;
          settled = true;
          cleanup();
          terminateChild(child, KILL_GRACE_MS);
          reject(new RunnerTimeoutError(timeoutMs));
        }, timeoutMs);
        timeoutTimer.unref?.();
        options.signal?.addEventListener('abort', onAbort, { once: true });

        const handleLine = (line: string): void => {
          const ev = parseCodexJsonLine(line);
          if (ev.kind === 'thread_started') {
            threadId = ev.threadId;
          } else if (ev.kind === 'progress') {
            if (ev.phase === 'working') {
              if (stats.start(undefined, ev.detail, ev.detail)) options.onProgress?.({ phase: ev.phase, detail: ev.detail });
            } else {
              options.onProgress?.({ phase: ev.phase, detail: ev.detail });
            }
          } else if (ev.kind === 'message') {
            lastMessage = ev.text;
          } else if (ev.kind === 'error') {
            jsonError = ev.message;
          } else if (line.trim() && !line.trim().startsWith('{')) {
            fallbackRaw.append(`${line}\n`);
          }
        };

        options.onProgress?.({ phase: 'thinking' });
        child.stdout?.on('data', (chunk: Buffer) => {
          for (const line of splitter.push(chunk)) handleLine(line);
        });
        child.stderr?.on('data', (chunk: Buffer) => stderrBuf.append(chunk.toString('utf8')));
        child.on('error', (err) => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(asSpawnError(bin, err));
        });
        child.on('close', (code, signal) => {
          if (settled) return;
          settled = true;
          cleanup();
          for (const line of splitter.flush()) handleLine(line);
          if (code === 0 && !jsonError) {
            recordSession(options.state, options.slug, threadId);
            const finalText = lastMessage || fallbackRaw.value();
            resolve({ replyText: finalText.trim(), sessionId: threadId, stepCount: stats.stepCount });
          } else {
            const detail = (jsonError ?? stderrBuf.value()).trim();
            reject(new RunnerExitError(bin, code, signal, detail));
          }
        });
      });
    },
  };
}

/* ============================================================================
 * 4. opencode runner (`opencode run [--session <id>] [--attach <url>]`)
 * ========================================================================== */

export function buildOpencodeArgs(
  options: Pick<RunnerRunOptions, 'slug' | 'prompt' | 'model' | 'system' | 'extraArgs' | 'attachUrl' | 'state'>,
): string[] {
  const sessionId = getSessionId(options.state, options.slug);
  const fullPrompt = prependSystem(options.system, options.prompt);
  const args = ['run'];
  if (sessionId) args.push('--session', sessionId);
  if (options.attachUrl?.trim()) args.push('--attach', options.attachUrl.trim());
  if (options.model?.trim()) args.push('--model', options.model.trim());
  const extra = options.extraArgs ?? [];
  if (!extra.includes('--format')) {
    args.push('--format', 'json');
  }
  if (extra.length > 0) args.push(...extra);
  args.push(fullPrompt);
  return args;
}

export type OpencodeParsedLine =
  | { kind: 'text'; text: string; sessionId?: string | undefined }
  | { kind: 'progress'; phase: 'thinking' | 'working'; detail?: string | undefined; sessionId?: string | undefined }
  | { kind: 'error'; message: string; sessionId?: string | undefined }
  | { kind: 'meta'; sessionId?: string | undefined }
  | { kind: 'raw_text'; text: string };

export function parseOpencodeLine(line: string): OpencodeParsedLine {
  const trimmed = line.trim();
  if (!trimmed) return { kind: 'meta' };
  if (!trimmed.startsWith('{')) return { kind: 'raw_text', text: line };
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { kind: 'raw_text', text: line };
  }
  const obj = asRecord(parsed);
  if (!obj) return { kind: 'meta' };
  const part = asRecord(obj.part);
  const sessionId = asString(obj.sessionID) ?? asString(obj.session_id) ?? asString(part?.sessionID);
  const type = asString(obj.type);

  if (type === 'text') {
    const text = asString(part?.text) ?? asString(obj.text) ?? '';
    return { kind: 'text', text, sessionId };
  }
  if (type === 'tool_use' || type === 'tool') {
    const detail = asString(part?.tool) ?? asString(obj.tool) ?? asString(obj.name);
    return { kind: 'progress', phase: 'working', detail: truncateDetail(detail), sessionId };
  }
  if (type === 'step_start') {
    return { kind: 'progress', phase: 'thinking', sessionId };
  }
  if (type === 'error') {
    const errObj = asRecord(obj.error);
    const message = asString(errObj?.message) ?? asString(obj.message) ?? 'opencode run failed.';
    return { kind: 'error', message, sessionId };
  }
  return { kind: 'meta', sessionId };
}

export function createOpencodeRunner(): RunnerAdapter {
  return {
    kind: 'opencode',
    defaultBin: 'opencode',
    run(options: RunnerRunOptions): Promise<RunnerResult> {
      const bin = options.bin ?? 'opencode';
      const args = buildOpencodeArgs(options);
      const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
      const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;

      return new Promise<RunnerResult>((resolve, reject) => {
        if (options.signal?.aborted) {
          reject(new RunnerAbortError());
          return;
        }
        const child = spawn(bin, args, {
          cwd: options.cwd,
          stdio: ['ignore', 'pipe', 'pipe'],
          env: options.env ?? process.env,
          detached: process.platform !== 'win32',
        });

        const splitter = new LfLineSplitter();
        const jsonText = new BoundedText(maxOutputBytes);
        const rawText = new BoundedText(maxOutputBytes);
        const stderrBuf = new BoundedText(Math.min(maxOutputBytes, 64 * 1024));
        const stats = new RunStats();
        let sessionId = getSessionId(options.state, options.slug);
        let jsonError: string | undefined;
        let sawJson = false;
        let settled = false;

        const cleanup = (): void => {
          clearTimeout(timeoutTimer);
          options.signal?.removeEventListener('abort', onAbort);
        };
        const onAbort = (): void => {
          if (settled) return;
          settled = true;
          cleanup();
          options.onProgress?.({ phase: 'cancelled' });
          terminateChild(child, KILL_GRACE_MS);
          reject(new RunnerAbortError());
        };
        const timeoutTimer = setTimeout(() => {
          if (settled) return;
          settled = true;
          cleanup();
          terminateChild(child, KILL_GRACE_MS);
          reject(new RunnerTimeoutError(timeoutMs));
        }, timeoutMs);
        timeoutTimer.unref?.();
        options.signal?.addEventListener('abort', onAbort, { once: true });

        const handleLine = (line: string): void => {
          const ev = parseOpencodeLine(line);
          if (ev.kind === 'raw_text') {
            rawText.append(`${ev.text}\n`);
            return;
          }
          if (ev.sessionId) sessionId = ev.sessionId;
          if (ev.kind === 'text') {
            sawJson = true;
            jsonText.append(ev.text);
          } else if (ev.kind === 'progress') {
            sawJson = true;
            if (ev.phase === 'working') {
              if (stats.start(undefined, ev.detail, ev.detail)) options.onProgress?.({ phase: ev.phase, detail: ev.detail });
            } else {
              options.onProgress?.({ phase: ev.phase, detail: ev.detail });
            }
          } else if (ev.kind === 'error') {
            sawJson = true;
            jsonError = ev.message;
          }
        };

        options.onProgress?.({ phase: 'thinking' });
        child.stdout?.on('data', (chunk: Buffer) => {
          for (const line of splitter.push(chunk)) handleLine(line);
        });
        child.stderr?.on('data', (chunk: Buffer) => stderrBuf.append(chunk.toString('utf8')));
        child.on('error', (err) => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(asSpawnError(bin, err));
        });
        child.on('close', (code, signal) => {
          if (settled) return;
          settled = true;
          cleanup();
          for (const line of splitter.flush()) handleLine(line);
          if (code === 0 && !jsonError) {
            recordSession(options.state, options.slug, sessionId);
            const finalText = sawJson ? jsonText.value() || rawText.value() : rawText.value();
            resolve({ replyText: finalText.trim(), sessionId, stepCount: stats.stepCount });
          } else {
            const detail = (jsonError ?? stderrBuf.value()).trim();
            reject(new RunnerExitError(bin, code, signal, detail));
          }
        });
      });
    },
  };
}

/* ============================================================================
 * 5. ACP runner (Agent Client Protocol v1 nd-JSON stdio)
 *    Handshake: initialize -> session/new -> session/prompt (session/cancel)
 * ========================================================================== */

export interface AcpJsonRpcRequest {
  jsonrpc: '2.0';
  id: number;
  method: string;
  params: Record<string, unknown>;
}

export interface AcpJsonRpcNotification {
  jsonrpc: '2.0';
  method: string;
  params: Record<string, unknown>;
}

export function buildAcpInitializeRequest(id: number): AcpJsonRpcRequest {
  return {
    jsonrpc: '2.0',
    id,
    method: 'initialize',
    params: {
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: { name: 'curio-mcp', version: '1.0.0' },
    },
  };
}

export function buildAcpSessionNewRequest(id: number, cwd: string): AcpJsonRpcRequest {
  return {
    jsonrpc: '2.0',
    id,
    method: 'session/new',
    params: {
      cwd,
      mcpServers: [],
    },
  };
}

export function buildAcpSessionPromptRequest(id: number, sessionId: string, prompt: string): AcpJsonRpcRequest {
  return {
    jsonrpc: '2.0',
    id,
    method: 'session/prompt',
    params: {
      sessionId,
      prompt: [{ type: 'text', text: prompt }],
    },
  };
}

export function buildAcpSessionCancelNotification(sessionId: string): AcpJsonRpcNotification {
  return {
    jsonrpc: '2.0',
    method: 'session/cancel',
    params: { sessionId },
  };
}

export type AcpParsedMessage =
  | { kind: 'response'; id: number | string; result?: Record<string, unknown> | undefined; error?: { code?: number; message: string } | undefined }
  | { kind: 'text_chunk'; text: string }
  | { kind: 'progress'; phase: 'thinking' | 'working'; detail?: string | undefined }
  | { kind: 'server_request'; id: number | string; method: string }
  | { kind: 'ignore' };

export function parseAcpMessage(line: string): AcpParsedMessage {
  const trimmed = line.trim();
  if (!trimmed || !trimmed.startsWith('{')) return { kind: 'ignore' };
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { kind: 'ignore' };
  }
  const obj = asRecord(parsed);
  if (!obj) return { kind: 'ignore' };

  const hasId = typeof obj.id === 'number' || typeof obj.id === 'string';
  const method = asString(obj.method);

  // Incoming server-to-client request (has both id and method).
  if (hasId && method) {
    return { kind: 'server_request', id: obj.id as number | string, method };
  }

  // Response to a client request.
  if (hasId && !method) {
    const errObj = asRecord(obj.error);
    if (errObj) {
      return {
        kind: 'response',
        id: obj.id as number | string,
        error: {
          code: typeof errObj.code === 'number' ? errObj.code : undefined,
          message: asString(errObj.message) ?? 'ACP request failed.',
        },
      };
    }
    return {
      kind: 'response',
      id: obj.id as number | string,
      result: asRecord(obj.result) ?? {},
    };
  }

  // Notification from agent (`session/update`).
  if (method === 'session/update') {
    const params = asRecord(obj.params);
    const update = asRecord(params?.update);
    const updateKind = asString(update?.sessionUpdate);
    if (updateKind === 'agent_message_chunk') {
      const content = asRecord(update?.content);
      const text = content?.type === 'text' ? asString(content.text) : undefined;
      if (text) return { kind: 'text_chunk', text };
    }
    if (updateKind === 'agent_thought_chunk') {
      return { kind: 'progress', phase: 'thinking' };
    }
    if (updateKind === 'tool_call' || updateKind === 'tool_call_update') {
      const detail = asString(update?.title) ?? asString(update?.toolCallId);
      return { kind: 'progress', phase: 'working', detail: truncateDetail(detail) };
    }
  }

  return { kind: 'ignore' };
}

export function createAcpRunner(): RunnerAdapter {
  return {
    kind: 'acp',
    defaultBin: 'acp',
    run(options: RunnerRunOptions): Promise<RunnerResult> {
      const bin = options.bin ?? 'acp';
      const args = [...(options.extraArgs ?? [])];
      const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
      const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
      const fullPrompt = prependSystem(options.system, options.prompt);

      return new Promise<RunnerResult>((resolve, reject) => {
        if (options.signal?.aborted) {
          reject(new RunnerAbortError());
          return;
        }
        const child = spawn(bin, args, {
          cwd: options.cwd,
          stdio: ['pipe', 'pipe', 'pipe'],
          env: options.env ?? process.env,
          detached: process.platform !== 'win32',
        });

        const splitter = new LfLineSplitter();
        const replyBuf = new BoundedText(maxOutputBytes);
        const stats = new RunStats();
        const stderrBuf = new BoundedText(Math.min(maxOutputBytes, 64 * 1024));
        let settled = false;
        let sessionId: string | undefined;
        let acpSettledResult: RunnerResult | null = null;
        let nextId = 1;
        const pending = new Map<
          number,
          { resolve: (result: Record<string, unknown>) => void; reject: (err: Error) => void }
        >();

        const cleanup = (): void => {
          clearTimeout(timeoutTimer);
          options.signal?.removeEventListener('abort', onAbort);
        };

        const rejectAllPending = (err: Error): void => {
          for (const waiter of pending.values()) waiter.reject(err);
          pending.clear();
        };

        const finishResolve = (result: RunnerResult): void => {
          if (settled) return;
          settled = true;
          cleanup();
          recordSession(options.state, options.slug, result.sessionId);
          resolve(result);
        };

        const beginGracefulStop = (result: RunnerResult): void => {
          acpSettledResult = result;
          try {
            child.stdin?.end();
          } catch {
            // Ignore closed pipe.
          }
          terminateChild(child, 250);
        };

        const finishReject = (err: Error): void => {
          if (settled) return;
          settled = true;
          cleanup();
          rejectAllPending(err);
          terminateChild(child, KILL_GRACE_MS);
          reject(err);
        };

        const sendRequest = (build: (id: number) => AcpJsonRpcRequest): Promise<Record<string, unknown>> => {
          const id = nextId;
          nextId += 1;
          const req = build(id);
          return new Promise<Record<string, unknown>>((res, rej) => {
            pending.set(id, { resolve: res, reject: rej });
            if (!writeJsonLine(child, req)) {
              pending.delete(id);
              rej(new Error(`Failed to write ACP ${req.method} request to stdin.`));
            }
          });
        };

        const onAbort = (): void => {
          if (settled) return;
          options.onProgress?.({ phase: 'cancelled' });
          if (sessionId) {
            writeJsonLine(child, buildAcpSessionCancelNotification(sessionId));
          }
          finishReject(new RunnerAbortError());
        };

        const timeoutTimer = setTimeout(() => {
          if (settled) return;
          if (sessionId) {
            writeJsonLine(child, buildAcpSessionCancelNotification(sessionId));
          }
          finishReject(new RunnerTimeoutError(timeoutMs));
        }, timeoutMs);
        timeoutTimer.unref?.();
        options.signal?.addEventListener('abort', onAbort, { once: true });

        const handleLine = (line: string): void => {
          const msg = parseAcpMessage(line);
          if (msg.kind === 'response' && typeof msg.id === 'number') {
            const waiter = pending.get(msg.id);
            if (!waiter) return;
            pending.delete(msg.id);
            if (msg.error) {
              waiter.reject(new Error(`ACP error: ${msg.error.message}`));
            } else {
              waiter.resolve(msg.result ?? {});
            }
          } else if (msg.kind === 'text_chunk') {
            replyBuf.append(msg.text);
          } else if (msg.kind === 'progress') {
            if (msg.phase === 'working') {
              if (stats.start(undefined, msg.detail, msg.detail)) options.onProgress?.({ phase: msg.phase, detail: msg.detail });
            } else {
              options.onProgress?.({ phase: msg.phase, detail: msg.detail });
            }
          } else if (msg.kind === 'server_request') {
            // Never let the agent hang waiting for an unsupported client callback.
            writeJsonLine(child, {
              jsonrpc: '2.0',
              id: msg.id,
              error: { code: -32601, message: `Method not supported by Curio ACP runner: ${msg.method}` },
            });
          }
        };

        child.stdout?.on('data', (chunk: Buffer) => {
          for (const line of splitter.push(chunk)) handleLine(line);
        });
        child.stderr?.on('data', (chunk: Buffer) => stderrBuf.append(chunk.toString('utf8')));
        child.on('error', (err) => finishReject(asSpawnError(bin, err)));
        child.on('close', (code, signal) => {
          if (settled) return;
          for (const line of splitter.flush()) handleLine(line);
          if (settled) return;
          if (acpSettledResult) {
            finishResolve(acpSettledResult);
            return;
          }
          const detail = stderrBuf.value().trim();
          finishReject(new RunnerExitError(bin, code, signal, detail || 'ACP process exited before the prompt settled'));
        });

        void (async () => {
          try {
            options.onProgress?.({ phase: 'thinking' });
            await sendRequest((id) => buildAcpInitializeRequest(id));
            const created = await sendRequest((id) => buildAcpSessionNewRequest(id, options.cwd));
            const createdId = asString(created.sessionId);
            if (!createdId) {
              throw new Error('ACP session/new response did not include sessionId.');
            }
            sessionId = createdId;
            const promptResult = await sendRequest((id) =>
              buildAcpSessionPromptRequest(id, createdId, fullPrompt),
            );
            const stopReason = asString(promptResult.stopReason);
            if (stopReason === 'cancelled') {
              finishReject(new RunnerAbortError());
              return;
            }
            beginGracefulStop({ replyText: replyBuf.value().trim(), sessionId: createdId, stepCount: stats.stepCount });
          } catch (err) {
            finishReject(err instanceof Error ? err : new Error(String(err)));
          }
        })();
      });
    },
  };
}

/* ============================================================================
 * Runner registry
 * ========================================================================== */

const ADAPTERS: Record<RunnerKind, RunnerAdapter> = {
  pi: createPiRunner(),
  claude: createClaudeRunner(),
  codex: createCodexRunner(),
  opencode: createOpencodeRunner(),
  acp: createAcpRunner(),
};

export function isRunnerKind(value: string): value is RunnerKind {
  return (RUNNER_KINDS as readonly string[]).includes(value);
}

export function getRunnerAdapter(kind: RunnerKind): RunnerAdapter {
  return ADAPTERS[kind];
}
