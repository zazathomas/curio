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
import { DEFAULT_MAX_WARM_WORKERS, DEFAULT_WORKER_IDLE_TTL_MS } from './config.js';
import { collectBlockedTools, stepDetail } from './run-events.js';
import { CLIENT_VERSION } from '../version.js';
import {
  extractTextFromContent, textOnlyImageNotice, TEXT_ONLY_VISUAL_NOTICE,
} from '../inspection-content.js';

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
  /** Idle `pi --mode rpc` workers kept warm per fingerprint (default 2; 0 disables the warm pool). */
  maxWarmWorkers?: number | undefined;
  /** How long an idle warm worker survives before eviction (default 300000 ms). */
  workerIdleTtlMs?: number | undefined;
}

/** Token usage a runner reported for one run (absent when the CLI exposes no usage data). */
export interface RunnerTokenUsage {
  model?: string | undefined;
  inputTokens?: number | undefined;
  outputTokens?: number | undefined;
  cacheReadTokens?: number | undefined;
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
  /** Token telemetry reported by the runner CLI, when available. */
  usage?: RunnerTokenUsage | undefined;
  /** Tool names the runner refused for lack of host permission (names only, never arguments). */
  blockedTools?: string[] | undefined;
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
  private bytes = 0;
  overflowed = false;

  // A terminal event can aggregate several MCP results. Overflow is fatal to the
  // entire stream: neither a truncated image tail nor a later reply is usable.
  constructor(private readonly maxLineBytes = 12 * 1024 * 1024) {}

  push(chunk: string | Buffer): string[] {
    if (this.overflowed) return [];
    const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    const lines: string[] = [];
    let start = 0;
    while (start < text.length) {
      const end = text.indexOf('\n', start);
      const part = text.slice(start, end === -1 ? undefined : end);
      this.bytes += Buffer.byteLength(part);
      if (this.bytes > this.maxLineBytes) {
        this.overflowed = true;
        this.buffer = '';
        return [];
      }
      this.buffer += part;
      if (end === -1) break;
      lines.push(this.buffer.endsWith('\r') ? this.buffer.slice(0, -1) : this.buffer);
      this.buffer = '';
      this.bytes = 0;
      start = end + 1;
    }
    return lines;
  }

  flush(): string[] {
    if (this.buffer.length === 0) return [];
    let line = this.buffer;
    if (line.endsWith('\r')) line = line.slice(0, -1);
    this.buffer = '';
    this.bytes = 0;
    return [line];
  }
}

/** Caps accumulated text to `maxBytes` UTF-8 bytes so runaway output cannot OOM the daemon. */
class BoundedText {
  private text = '';
  private bytes = 0;

  truncated = false;

  constructor(private readonly maxBytes: number) {}

  append(chunk: string): void {
    if (!chunk) return;
    const chunkBytes = Buffer.byteLength(chunk, 'utf8');
    if (this.bytes + chunkBytes <= this.maxBytes) {
      this.text += chunk;
      this.bytes += chunkBytes;
      return;
    }
    this.truncated = true;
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

function isInspectionTool(name: unknown): boolean {
  return typeof name === 'string' && /(?:^|[.:/_-])curio_inspect$/.test(name);
}

// Text-only clients may retain just the MCP metadata/labels, not the image blocks.
const inspectionLabel = /"type"\s*:\s*"inspection_(?:image|result)"/;
const imageSyntax = /data:image\/|"type"\s*:\s*"image"|"mime(?:_?type)?"\s*:\s*"image\/|"data_base64"\s*:/i;

/** Follow protocol content, not arbitrary tool arguments. For raw JSON fallback check every field. */
function needsVisualNotice(value: unknown, raw = false, depth = 0): boolean {
  if (typeof value === 'string') return inspectionLabel.test(value) || imageSyntax.test(value);
  if (!value || typeof value !== 'object') return false;
  if (depth > 8) return raw; // Never echo a wrapper we cannot fully inspect.
  if (Array.isArray(value)) return value.some((part) => needsVisualNotice(part, raw, depth + 1));
  const block = asRecord(value);
  if (!block) return false;
  if (raw && 'data_base64' in block) return true;
  if (isInspectionTool(block.toolName ?? block.tool ?? block.name) ||
      block.type === 'inspection_image' || block.type === 'inspection_result' ||
      (block.visual_judgment === 'required' && block.status === 'ok')) return true;
  if (block.type === 'image' || asString(block.mime ?? block.mimeType ?? block.mime_type)?.startsWith('image/')) return true;
  const keys = raw ? Object.keys(block) : ['content', 'result', 'output', 'attachments', 'state', 'rawOutput', 'structuredContent', 'text'];
  return keys.some((key) => needsVisualNotice(block[key], raw, depth + 1));
}

/** Inspect the entire bounded fallback, not individual lines of pretty-printed JSON.
 * If an envelope is incomplete, even a data field before its MIME/type is unsafe. */
function wrapperReply(output: BoundedText): string {
  const text = output.value().trim();
  if (imageSyntax.test(text) || inspectionLabel.test(text)) return TEXT_ONLY_VISUAL_NOTICE;
  const start = text.search(/\{|\[/);
  const dataField = text.search(/"data"\s*:/);
  if (dataField >= 0 && (start < 0 || dataField < start)) return TEXT_ONLY_VISUAL_NOTICE;
  if (start >= 0) {
    if (output.truncated) return TEXT_ONLY_VISUAL_NOTICE;
    try {
      // Allow an ordinary JSON example after prose in an explicitly plain-text run.
      if (needsVisualNotice(JSON.parse(text.slice(start)), true)) return TEXT_ONLY_VISUAL_NOTICE;
    } catch {
      if (dataField >= 0) return TEXT_ONLY_VISUAL_NOTICE;
    }
  }
  return text;
}

/** Per-run tool-call accounting shared by the streaming adapters. */
class RunStats {
  stepCount = 0;
  failedTool: string | undefined;
  aborted = false;
  private lastDetail: string | undefined;
  private readonly toolNames = new Map<string, string>();
  private omittedImage = false;

  observeResult = (result: unknown): void => {
    this.omittedImage ||= needsVisualNotice(result);
  };

  allowWrapper(value: unknown): boolean {
    if (!needsVisualNotice(value, true)) return true;
    this.omittedImage = true;
    return false;
  }

  reply(text: string): string {
    // An omitted image makes the final prose unverified, even if an adapter
    // replaced the original message or serialized the raw MCP block as text.
    if (this.omittedImage || needsVisualNotice(text) || text.includes(TEXT_ONLY_VISUAL_NOTICE)) {
      return TEXT_ONLY_VISUAL_NOTICE;
    }
    return text.trim();
  }

  fallback(line: string, output: BoundedText): void {
    if (!line.trim()) return;
    // Inspect before discarding protocol-shaped lines. Never return the tail of
    // a fragmented image object without the header that identified it.
    if (needsVisualNotice(line) || /"(?:data|data_base64)"\s*:/.test(line)) this.omittedImage = true;
    if (!line.trimStart().startsWith('{')) output.append(line + '\n');
  }

  /** Returns false when the step duplicates the previous one (retry loops do not flood the feed). */
  start(toolCallId: unknown, toolName: unknown, detail: string | undefined): boolean {
    this.stepCount += 1;
    this.omittedImage ||= isInspectionTool(toolName);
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

/* -------------------------------------------------------------------------- */
/*  Token telemetry                                                           */
/* -------------------------------------------------------------------------- */

function tokenCount(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return undefined;
  return Math.trunc(value);
}

function firstTokenCount(usage: Record<string, unknown>, keys: string[]): number | undefined {
  for (const key of keys) {
    const count = tokenCount(usage[key]);
    if (count !== undefined) return count;
  }
  return undefined;
}

const INPUT_TOKEN_KEYS = ['input', 'input_tokens', 'inputTokens', 'prompt_tokens'];
const OUTPUT_TOKEN_KEYS = ['output', 'output_tokens', 'outputTokens', 'completion_tokens'];
const CACHE_READ_TOKEN_KEYS = [
  'cacheRead',
  'cache_read',
  'cacheReadInputTokens',
  'cache_read_input_tokens',
  'cached_input_tokens',
  'cache_read_tokens',
  'cached_tokens',
];

/**
 * Normalize a runner's usage object into `RunnerTokenUsage`. Providers name the same counts
 * differently (`input` / `input_tokens` / `prompt_tokens`, `cacheRead` / `cache_read_input_tokens` /
 * `cached_input_tokens`), so every known spelling is accepted and anything else is ignored.
 */
export function parseTokenUsage(source: unknown, modelHint?: unknown): RunnerTokenUsage | undefined {
  const usage = asRecord(source);
  if (!usage) return undefined;
  const inputTokens = firstTokenCount(usage, INPUT_TOKEN_KEYS);
  const outputTokens = firstTokenCount(usage, OUTPUT_TOKEN_KEYS);
  const cacheReadTokens = firstTokenCount(usage, CACHE_READ_TOKEN_KEYS) ?? firstTokenCount(asRecord(usage.cache) ?? {}, ['read']);
  if (inputTokens === undefined && outputTokens === undefined && cacheReadTokens === undefined) return undefined;
  const model = asString(usage.model) ?? asString(usage.model_id) ?? asString(modelHint);
  return {
    ...(model ? { model: model.slice(0, 128) } : {}),
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
  };
}

/**
 * Token usage accumulated over one run. Per-message counts are summed until a terminal total
 * (`agent_end`, `result`, `turn.completed`) replaces them, so a cumulative total is never
 * double-counted and a run made of several messages still reports a sum when no total arrives.
 */
class UsageTracker {
  private total: RunnerTokenUsage | undefined;
  private model: string | undefined;
  private messageCount = 0;
  private messageInput = 0;
  private messageOutput = 0;
  private messageCacheRead = 0;

  addMessageUsage(usage: RunnerTokenUsage | undefined): void {
    if (!usage) return;
    this.messageCount += 1;
    this.messageInput += usage.inputTokens ?? 0;
    this.messageOutput += usage.outputTokens ?? 0;
    this.messageCacheRead += usage.cacheReadTokens ?? 0;
    this.model = usage.model ?? this.model;
  }

  /** A runner-reported total for the whole run replaces the per-message sums. */
  setTotal(usage: RunnerTokenUsage | undefined): void {
    if (!usage) return;
    this.total = usage;
    this.model = usage.model ?? this.model;
  }

  resolve(): RunnerTokenUsage | undefined {
    if (this.total) {
      return this.model && !this.total.model ? { ...this.total, model: this.model } : this.total;
    }
    if (this.messageCount === 0) return undefined;
    return {
      ...(this.model ? { model: this.model } : {}),
      inputTokens: this.messageInput,
      outputTokens: this.messageOutput,
      cacheReadTokens: this.messageCacheRead,
    };
  }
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

function eventOverflow(bin: string): RunnerExitError {
  return new RunnerExitError(bin, null, null, 'Runner event exceeded the size limit; visual verification unavailable.');
}

/** One-shot streaming adapters must stop even if the lost event was the only terminal message. */
function readRunnerLines(child: ChildProcess, bin: string, handle: (line: string) => void, fail: (error: RunnerExitError) => void) {
  const splitter = new LfLineSplitter();
  child.stdout?.on('data', (chunk: Buffer) => {
    if (splitter.overflowed) return;
    for (const line of splitter.push(chunk)) handle(line);
    if (splitter.overflowed) {
      terminateChild(child);
      fail(eventOverflow(bin));
    }
  });
  return () => { for (const line of splitter.flush()) handle(line); };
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
  | { kind: 'assistant_message'; text: string; usage?: RunnerTokenUsage }
  /** An assistant message ended with `stopReason: aborted|error`; its text is not a reply. */
  | { kind: 'assistant_discarded'; aborted: boolean }
  /** `agent_end` with `willRetry: true`: Pi retries the turn; prior partial text is not the reply. */
  | { kind: 'retry' }
  | { kind: 'settled'; text?: string | undefined; aborted: boolean; usage?: RunnerTokenUsage }
  | { kind: 'error'; message: string; command?: string | undefined }
  | { kind: 'ignore' };

export function parsePiRpcLine(
  line: string,
  observeResult?: (value: unknown) => void,
  onWrapperLine?: (line: string, parsed?: unknown) => void,
): PiRpcParsedEvent {
  const trimmed = line.trim();
  if (!trimmed.startsWith('{') && !/^\[\s*\{/.test(trimmed)) {
    onWrapperLine?.(line);
    return { kind: 'ignore' };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    // Keep multiline wrappers intact for whole-output filtering. A truncated RPC
    // image event following a separate benign answer still needs a disclosure.
    if (/^\{\s*"type"\s*:\s*"tool_/.test(trimmed) && (imageSyntax.test(trimmed) || inspectionLabel.test(trimmed))) {
      observeResult?.(trimmed);
    } else onWrapperLine?.(line);
    return { kind: 'ignore' };
  }
  const obj = asRecord(parsed);
  const type = asString(obj?.type);
  // One-shot wrappers may print an ordinary JSON answer. Never copy RPC envelopes
  // or nested image blocks into the clean-exit fallback.
  if (!obj || !type || !/^(?:response$|agent_|turn_|message_|tool_|auto_|extension_)/.test(type)) {
    if (obj?.jsonrpc) observeResult?.(obj);
    else onWrapperLine?.(line, parsed);
    return { kind: 'ignore' };
  }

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
  if (type === 'tool_result') observeResult?.(obj);
  if (type === 'tool_execution_update') observeResult?.(obj.partialResult);
  if (type === 'tool_execution_end') {
    observeResult?.(obj);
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
    if (message?.role === 'toolResult' || message?.role === 'assistant') observeResult?.(message);
    if (message?.role === 'assistant') {
      const stopReason = asString(message.stopReason);
      if (stopReason === 'aborted' || stopReason === 'error') {
        return { kind: 'assistant_discarded', aborted: stopReason === 'aborted' };
      }
      const text = extractTextFromContent(message.content);
      if (text) {
        const usage = parseTokenUsage(message.usage, message.model);
        return usage ? { kind: 'assistant_message', text, usage } : { kind: 'assistant_message', text };
      }
    }
    return { kind: 'ignore' };
  }
  if (type === 'agent_end' && obj.willRetry === true) {
    return { kind: 'retry' };
  }
  if (type === 'agent_end' || type === 'agent_settled') {
    let lastAssistantText: string | undefined;
    if (Array.isArray(obj.messages)) {
      for (const entry of obj.messages) {
        const msg = asRecord(entry);
        if (msg?.role === 'assistant' || msg?.role === 'toolResult') observeResult?.(msg);
      }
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
    const usage = parseTokenUsage(obj.usage, obj.model);
    const settled: PiRpcParsedEvent = { kind: 'settled', text: lastAssistantText, aborted: obj.aborted === true };
    if (usage) settled.usage = usage;
    return settled;
  }
  return { kind: 'ignore' };
}

function isRpcUnsupportedFailure(message: string): boolean {
  return /unknown option|unrecognized option|invalid option|unknown argument|unexpected argument|--mode/i.test(message);
}

/* -------------------------------------------------------------------------- */
/*  Warm `pi --mode rpc` worker pool                                          */
/* -------------------------------------------------------------------------- */

/** Resolved warm-pool settings for one pi run. */
interface PiWarmPoolSettings {
  maxWorkers: number;
  idleTtlMs: number;
}

function piWarmPoolSettings(options: RunnerRunOptions): PiWarmPoolSettings {
  return {
    maxWorkers: Math.max(0, Math.trunc(options.maxWarmWorkers ?? DEFAULT_MAX_WARM_WORKERS)),
    idleTtlMs: Math.max(0, Math.trunc(options.workerIdleTtlMs ?? DEFAULT_WORKER_IDLE_TTL_MS)),
  };
}

/**
 * Fingerprint deciding which turns may share one warm `pi --mode rpc` process: binary, working
 * directory, session file, model, system prompt, extra args, and a hash of the child environment.
 * A worker is therefore never reused across agents, sessions, models, or worktrees.
 */
export function piWorkerKeyFor(
  options: Pick<RunnerRunOptions, 'bin' | 'cwd' | 'sessionFile' | 'sessionDir' | 'slug' | 'model' | 'system' | 'extraArgs' | 'env'>,
): string {
  const env = options.env ?? process.env;
  const envPairs = Object.keys(env)
    .sort()
    .map((key) => `${key}=${env[key] ?? ''}`);
  return createHash('sha256')
    .update(
      JSON.stringify({
        bin: options.bin ?? 'pi',
        cwd: path.resolve(options.cwd),
        sessionFile: pathForPiSession(options) ?? null,
        model: options.model?.trim() || null,
        system: options.system?.trim() || null,
        extraArgs: options.extraArgs ?? [],
        env: createHash('sha256').update(envPairs.join('\n')).digest('hex'),
      }),
    )
    .digest('hex');
}

/** A reused warm worker exited before it produced any output for the new turn (safe to resend on a fresh process). */
class PiRpcWorkerGoneError extends Error {
  constructor() {
    super('Warm pi rpc worker exited before responding to the prompt.');
    this.name = 'PiRpcWorkerGoneError';
  }
}

/**
 * Quiet period after a clean settle during which trailing notifications of the finished turn
 * are consumed and discarded. It guarantees no event of a previous turn is ever attributed to
 * the next one sent over the same warm process.
 */
const PI_RPC_SETTLE_DRAIN_MS = 30;

interface PiRpcTurn {
  readonly options: RunnerRunOptions;
  readonly resolve: (result: RunnerResult) => void;
  readonly reject: (error: Error) => void;
  readonly stats: RunStats;
  readonly deltaText: BoundedText;
  readonly rawStdout: BoundedText;
  readonly stderrBuf: BoundedText;
  readonly usage: UsageTracker;
  lastAssistantText: string;
  sawRpcOutput: boolean;
  /** Settled by `agent_end` / `agent_settled`; later lines of this turn are ignored. */
  settled: boolean;
  /** True once no further event or timer of this turn may run (resolved, rejected, or drained). */
  completed: boolean;
  rpcSettledReply: string | null;
  rpcSettledError: Error | null;
  timeoutTimer: ReturnType<typeof setTimeout> | null;
  onAbort: (() => void) | null;
}

/** Child processes and their stdio pipes all expose `ref()` / `unref()`, which the stream types omit. */
function setHandleRef(handle: unknown, ref: boolean): void {
  const target = handle as { ref?: () => unknown; unref?: () => unknown } | null | undefined;
  if (ref) target?.ref?.();
  else target?.unref?.();
}


/**
 * One `pi --mode rpc` child process. A turn borrows the process; when it ends cleanly the process
 * returns to the idle pool (keyed by `piWorkerKeyFor`) so the next turn of the same session is
 * written straight to its stdin instead of paying a fresh process start. Idle workers are evicted
 * after their TTL, on capacity pressure, on any abort/timeout/error, and on `disposeWarmWorkers()`.
 */
class PiRpcWorker {
  readonly child: ChildProcess;
  /** Agent the worker belongs to; the warm-pool capacity is applied per agent. */
  private readonly scope: string;
  private readonly settings: PiWarmPoolSettings;
  private readonly splitter = new LfLineSplitter();
  private turn: PiRpcTurn | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private settleDrainTimer: ReturnType<typeof setTimeout> | null = null;
  private lastUsedAt = Date.now();
  /** The process was taken from the idle pool for its current turn. */
  private reused = false;
  private closed = false;

  constructor(child: ChildProcess, scope: string, settings: PiWarmPoolSettings) {
    this.child = child;
    this.scope = scope;
    this.settings = settings;
    // A reused process may already have a closed stdin: swallow stream errors instead of
    // crashing on an unhandled `'error'` event (the turn is retried on a fresh process instead).
    child.stdin?.on('error', () => undefined);
    child.stdout?.on('data', (chunk: Buffer) => this.onStdout(chunk));
    child.stderr?.on('data', (chunk: Buffer) => this.turn?.stderrBuf.append(chunk.toString('utf8')));
    child.on('error', (error) => this.onError(error));
    child.on('close', (code, signal) => this.onClose(code, signal));
  }

  takeFromPool(): void {
    this.reused = true;
    this.clearIdleTimer();
    this.setHandlesRef(true);
  }

  isIdle(): boolean {
    return this.turn === null && !this.closed;
  }

  /** Agent (scope) this worker belongs to; the warm-pool capacity is applied per agent. */
  scopeKey(): string {
    return this.scope;
  }

  lastUsedAtMs(): number {
    return this.lastUsedAt;
  }

  /** Run one prompt turn on this process, resolving with the reply or rejecting on abort/timeout/exit. */
  runTurn(options: RunnerRunOptions): Promise<RunnerResult> {
    const bin = options.bin ?? 'pi';
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
    this.lastUsedAt = Date.now();

    return new Promise<RunnerResult>((resolve, reject) => {
      const turn: PiRpcTurn = {
        options,
        resolve,
        reject,
        stats: new RunStats(),
        deltaText: new BoundedText(maxOutputBytes),
        rawStdout: new BoundedText(maxOutputBytes),
        stderrBuf: new BoundedText(Math.min(maxOutputBytes, 64 * 1024)),
        usage: new UsageTracker(),
        lastAssistantText: '',
        sawRpcOutput: false,
        settled: false,
        completed: false,
        rpcSettledReply: null,
        rpcSettledError: null,
        timeoutTimer: null,
        onAbort: null,
      };
      this.turn = turn;

      turn.timeoutTimer = setTimeout(() => {
        if (turn.completed) return;
        writeJsonLine(this.child, { id: 'curio-abort', type: 'abort' });
        this.evict();
        this.rejectTurn(turn, new RunnerTimeoutError(timeoutMs));
      }, timeoutMs);
      turn.timeoutTimer.unref?.();

      turn.onAbort = () => {
        if (turn.completed) return;
        options.onProgress?.({ phase: 'cancelled' });
        writeJsonLine(this.child, { id: 'curio-abort', type: 'abort' });
        this.evict();
        this.rejectTurn(turn, new RunnerAbortError());
      };
      options.signal?.addEventListener('abort', turn.onAbort, { once: true });

      options.onProgress?.({ phase: 'thinking' });
      if (writeJsonLine(this.child, { id: 'curio-prompt', type: 'prompt', message: options.prompt })) return;
      // stdin is already closed. A reused process that cannot accept the turn is retried on a
      // fresh process; a freshly spawned one is a plain exit failure.
      const gone = this.reused && !turn.sawRpcOutput;
      this.evict();
      this.rejectTurn(
        turn,
        gone
          ? new PiRpcWorkerGoneError()
          : new RunnerExitError(bin, null, null, 'pi rpc stdin closed before the prompt was sent'),
      );
    });
  }

  /** Stop the process and make sure it never returns to the idle pool. */
  evict(): void {
    removeWarmPiWorker(this);
    this.clearIdleTimer();
    terminateChild(this.child);
  }

  /** Returns this process to the idle pool (LRU eviction of same-agent workers when at capacity). */
  releaseToPool(): void {
    if (this.closed || this.turn !== null) return;
    const ttlMs = this.settings.idleTtlMs;
    const capacity = this.settings.maxWorkers;
    if (warmPoolSuspended || capacity <= 0 || ttlMs <= 0 || warmPiWorkers.has(this.poolKey())) {
      terminateChild(this.child);
      return;
    }
    const sameScope = warmWorkerScopeKeys(this.scope);
    while (sameScope.length >= capacity) {
      const victimKey = sameScope.shift()!;
      warmPiWorkers.get(victimKey)?.evict();
    }
    warmPiWorkers.set(this.poolKey(), this);
    this.idleTimer = setTimeout(() => this.evict(), ttlMs);
    this.idleTimer.unref?.();
    // An idle worker must never keep the daemon (or a test process) alive by itself.
    this.setHandlesRef(false);
  }

  private poolKey(): string {
    return poolKeyFor(this.child);
  }

  private clearIdleTimer(): void {
    if (this.idleTimer !== null) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private clearSettleDrainTimer(): void {
    if (this.settleDrainTimer !== null) {
      clearTimeout(this.settleDrainTimer);
      this.settleDrainTimer = null;
    }
  }

  private setHandlesRef(ref: boolean): void {
    for (const handle of [this.child, this.child.stdin, this.child.stdout, this.child.stderr]) {
      setHandleRef(handle, ref);
    }
  }

  private onStdout(chunk: Buffer): void {
    const turn = this.turn;
    if (!turn || turn.completed) return; // Output between turns belongs to the previous turn and is dropped.
    if (turn.settled && turn.rpcSettledReply !== null) {
      // Trailing notifications of the finished turn: consume, never attribute to the next turn.
      if (this.settleDrainTimer !== null) {
        clearTimeout(this.settleDrainTimer);
        this.settleDrainTimer = setTimeout(() => {
          this.settleDrainTimer = null;
          this.finishSettledTurn(turn);
        }, PI_RPC_SETTLE_DRAIN_MS);
      }
      return;
    }
    for (const line of this.splitter.push(chunk)) this.handleLine(turn, line);
    if (this.splitter.overflowed) {
      this.evict();
      this.rejectTurn(turn, eventOverflow(turn.options.bin ?? 'pi'));
    }
  }

  private handleLine(turn: PiRpcTurn, line: string): void {
    if (turn.completed) return;
    const ev = parsePiRpcLine(line, turn.stats.observeResult, (raw, parsed) => {
      if (turn.stats.allowWrapper(parsed)) turn.rawStdout.append(`${raw}\n`);
    });
    if (ev.kind !== 'ignore') turn.sawRpcOutput = true;
    if (turn.settled) return;
    if (ev.kind === 'progress') {
      turn.options.onProgress?.({ phase: ev.phase, detail: ev.detail });
    } else if (ev.kind === 'tool_start') {
      if (turn.stats.start(ev.toolCallId, ev.toolName, ev.detail)) {
        turn.options.onProgress?.({ phase: 'working', detail: ev.detail });
      }
    } else if (ev.kind === 'tool_failed') {
      turn.stats.fail(ev.toolCallId, ev.toolName);
    } else if (ev.kind === 'text_delta') {
      turn.deltaText.append(ev.delta);
    } else if (ev.kind === 'assistant_message') {
      turn.lastAssistantText = ev.text;
      turn.usage.addMessageUsage(ev.usage);
    } else if (ev.kind === 'assistant_discarded') {
      if (ev.aborted) turn.stats.aborted = true;
    } else if (ev.kind === 'retry') {
      turn.lastAssistantText = '';
      turn.options.onProgress?.({ phase: 'thinking', detail: 'retrying' });
    } else if (ev.kind === 'settled') {
      if (ev.aborted) turn.stats.aborted = true;
      turn.usage.setTotal(ev.usage);
      turn.rpcSettledReply = ev.text || turn.lastAssistantText || turn.deltaText.value();
      this.settleTurn(turn);
    } else if (ev.kind === 'error') {
      turn.rpcSettledError = new Error(`pi rpc error: ${ev.message}`);
      turn.settled = true;
      turn.completed = true;
      this.evict();
      this.rejectTurn(turn, new RunnerExitError(turn.options.bin ?? 'pi', null, null, turn.rpcSettledError.message, turn.stats.failedTool));
    }
  }

  /**
   * A clean settle (reply, no error, not aborted, real RPC output) may keep the process warm:
   * after a short quiet drain the turn resolves and the process returns to the idle pool.
   * Anything else stops the process and resolves when it has closed.
   */
  private settleTurn(turn: PiRpcTurn): void {
    turn.settled = true;
    this.clearTurnTimeout(turn);
    this.detachAbort(turn);
    const poolable =
      this.settings.maxWorkers > 0 &&
      turn.sawRpcOutput &&
      !turn.stats.aborted &&
      turn.rpcSettledError === null;
    if (poolable) {
      this.settleDrainTimer = setTimeout(() => {
        this.settleDrainTimer = null;
        this.finishSettledTurn(turn);
      }, PI_RPC_SETTLE_DRAIN_MS);
      return;
    }
    turn.completed = true;
    this.evict();
    // Resolves on `close` (trailing output is flushed first), as before the warm pool existed.
    try {
      this.child.stdin?.end();
    } catch {
      // Ignore closed pipe.
    }
  }

  private finishSettledTurn(turn: PiRpcTurn): void {
    if (turn.completed) return;
    turn.completed = true;
    const reply = turn.rpcSettledReply ?? '';
    this.turn = null;
    turn.resolve(this.buildResult(turn, reply));
    this.releaseToPool();
  }

  /** The run itself is over; its wall-clock timeout and abort listener no longer apply. */
  private clearTurnTimeout(turn: PiRpcTurn): void {
    if (turn.timeoutTimer !== null) clearTimeout(turn.timeoutTimer);
    turn.timeoutTimer = null;
  }

  private detachAbort(turn: PiRpcTurn): void {
    if (turn.onAbort) turn.options.signal?.removeEventListener('abort', turn.onAbort);
    turn.onAbort = null;
  }

  private buildResult(turn: PiRpcTurn, replyText: string): RunnerResult {
    const sessionId = pathForPiSession(turn.options);
    recordSession(turn.options.state, turn.options.slug, sessionId);
    const usage = turn.usage.resolve();
    return {
      replyText: turn.stats.reply(replyText),
      sessionId,
      stepCount: turn.stats.stepCount,
      failedTool: turn.stats.failedTool,
      aborted: turn.stats.aborted,
      ...(usage ? { usage } : {}),
    };
  }

  /** Reject `turn` unless it already completed; the process is expected to have been evicted. */
  private rejectTurn(turn: PiRpcTurn, error: Error): void {
    if (turn.completed) return;
    turn.completed = true;
    turn.settled = true;
    this.clearTurnTimeout(turn);
    this.detachAbort(turn);
    this.clearSettleDrainTimer();
    this.turn = null;
    turn.reject(error);
  }

  private onError(error: Error): void {
    const turn = this.turn;
    if (!turn) {
      // An idle worker's process failed; it is simply dropped from the pool.
      removeWarmPiWorker(this);
      this.clearIdleTimer();
      return;
    }
    this.evict();
    this.rejectTurn(turn, asSpawnError(turn.options.bin ?? 'pi', error));
  }

  private onClose(code: number | null, signal: NodeJS.Signals | null): void {
    this.closed = true;
    this.clearIdleTimer();
    this.clearSettleDrainTimer();
    const turn = this.turn;
    if (!turn) {
      removeWarmPiWorker(this);
      return;
    }
    for (const line of this.splitter.flush()) this.handleLine(turn, line);
    if (turn.completed) return;
    const bin = turn.options.bin ?? 'pi';
    if (turn.rpcSettledReply !== null) {
      turn.completed = true;
      this.turn = null;
      turn.resolve(this.buildResult(turn, turn.rpcSettledReply));
      return;
    }
    if (turn.rpcSettledError) {
      this.rejectTurn(
        turn,
        new RunnerExitError(bin, code, signal, turn.rpcSettledError.message, turn.stats.failedTool),
      );
      return;
    }
    if (this.reused && !turn.sawRpcOutput) {
      // The previous turn's process exited right after settling (a one-shot binary, or it was
      // killed while idle): nothing was processed, so the caller resends on a fresh process.
      this.rejectTurn(turn, new PiRpcWorkerGoneError());
      return;
    }
    const errText = turn.stderrBuf.value().trim();
    if (code === 0) {
      // A wrapper binary that never spoke RPC but exited cleanly: treat plain stdout as the reply.
      const reply = turn.sawRpcOutput ? turn.lastAssistantText || turn.deltaText.value() : wrapperReply(turn.rawStdout);
      turn.completed = true;
      this.turn = null;
      turn.resolve(this.buildResult(turn, reply));
      return;
    }
    const err = new RunnerExitError(bin, code, signal, errText, turn.stats.failedTool) as RunnerExitError & {
      rpcFallbackEligible?: boolean;
    };
    if (!turn.sawRpcOutput && isRpcUnsupportedFailure(errText)) {
      err.rpcFallbackEligible = true;
    }
    this.rejectTurn(turn, err);
  }
}

/** Idle warm workers keyed by pool key (see `poolKeyFor`). */
const warmPiWorkers = new Map<string, PiRpcWorker>();
/**
 * False after `disposeWarmWorkers()` until the next run starts: a turn that settles while the
 * daemon is stopping must not put its process back into the pool after the pool was emptied.
 */
let warmPoolSuspended = false;

/**
 * Stable pool key of a worker: the fingerprint of its first turn (session, model, cwd, env, ...)
 * so a later turn with the same `piWorkerKeyFor` fingerprint finds exactly this process.
 */
const workerPoolKeys = new WeakMap<ChildProcess, string>();

function poolKeyFor(child: ChildProcess): string {
  return workerPoolKeys.get(child) ?? '';
}

/** Keys of the idle workers belonging to `scope`, least recently used first. */
function warmWorkerScopeKeys(scope: string): string[] {
  return [...warmPiWorkers.entries()]
    .filter(([, worker]) => worker.scopeKey() === scope)
    .sort(([, a], [, b]) => a.lastUsedAtMs() - b.lastUsedAtMs())
    .map(([key]) => key);
}

function removeWarmPiWorker(worker: PiRpcWorker): void {
  const key = poolKeyFor(worker.child);
  if (key && warmPiWorkers.get(key) === worker) warmPiWorkers.delete(key);
}

/** Take the idle worker matching `key` for a new turn, if one is pooled. */
function takeWarmPiWorker(key: string | null): PiRpcWorker | null {
  if (!key) return null;
  const worker = warmPiWorkers.get(key);
  if (!worker || !worker.isIdle()) return null;
  warmPiWorkers.delete(key);
  worker.takeFromPool();
  return worker;
}

/** Number of idle `pi --mode rpc` processes currently kept warm. */
export function warmWorkerCount(): number {
  return warmPiWorkers.size;
}

/**
 * Terminate every idle warm worker (in-flight runs are untouched: they never sit in the pool).
 * Pooling resumes with the next run that starts afterwards.
 */
export function disposeWarmWorkers(): number {
  warmPoolSuspended = true;
  const workers = [...warmPiWorkers.values()];
  warmPiWorkers.clear();
  for (const worker of workers) worker.evict();
  return workers.length;
}

// Never leave detached warm workers behind when the daemon process itself exits.
process.once('exit', () => {
  for (const worker of warmPiWorkers.values()) killProcessGroup(worker.child.pid, 'SIGTERM');
});

function spawnPiRpcWorker(options: RunnerRunOptions, key: string | null, settings: PiWarmPoolSettings): PiRpcWorker {
  const child = spawn(options.bin ?? 'pi', buildPiRpcArgs(options), {
    cwd: options.cwd,
    stdio: ['pipe', 'pipe', 'pipe'],
    env: options.env ?? process.env,
    detached: process.platform !== 'win32',
  });
  if (key) workerPoolKeys.set(child, key);
  return new PiRpcWorker(child, options.agentName ?? '', settings);
}

/**
 * Run one `pi --mode rpc` turn. With the warm pool enabled, a turn whose fingerprint matches an
 * idle worker is written to that process's stdin; a reused process that exits before responding
 * is retried exactly once on a fresh process.
 */
async function runPiRpc(options: RunnerRunOptions): Promise<RunnerResult> {
  if (options.signal?.aborted) throw new RunnerAbortError();
  warmPoolSuspended = false;
  const settings = piWarmPoolSettings(options);
  const key = settings.maxWorkers > 0 ? piWorkerKeyFor(options) : null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const worker = attempt === 0 ? takeWarmPiWorker(key) : null;
    if (worker) {
      try {
        return await worker.runTurn(options);
      } catch (error) {
        if (error instanceof PiRpcWorkerGoneError) continue;
        throw error;
      }
    }
    return await spawnPiRpcWorker(options, key, settings).runTurn(options);
  }
  throw new PiRpcWorkerGoneError();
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
        resolve({ replyText: wrapperReply(stdoutBuf), sessionId, stepCount: 0 });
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
  | { kind: 'blocked_tool'; sessionId?: string | undefined; toolNames: string[] }
  | { kind: 'assistant'; sessionId?: string | undefined; text?: string | undefined; toolName?: string | undefined; usage?: RunnerTokenUsage }
  | { kind: 'result'; sessionId?: string | undefined; text: string; isError: boolean; usage?: RunnerTokenUsage; blockedTools?: string[] }
  | { kind: 'ignore' };

/** Defensively extract tool names from Claude permission_denied payloads (never arguments). */
function claudeBlockedToolNames(source: unknown): string[] {
  const candidates: unknown[] = [];
  const addEntry = (entry: unknown): void => {
    if (typeof entry === 'string') {
      candidates.push(entry);
      return;
    }
    const rec = asRecord(entry);
    if (!rec) return;
    candidates.push(rec.tool_name, rec.toolName, rec.name);
    if (typeof rec.tool === 'string') candidates.push(rec.tool);
    const toolObj = asRecord(rec.tool);
    candidates.push(toolObj?.name, toolObj?.tool_name, toolObj?.toolName);
  };
  if (Array.isArray(source)) {
    for (const entry of source) addEntry(entry);
  } else if (source !== undefined) {
    addEntry(source);
  }
  return collectBlockedTools(candidates);
}

export function parseClaudeStreamLine(line: string, observeResult?: (value: unknown) => void): ClaudeStreamEvent {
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

  if (type === 'user') {
    observeResult?.(obj.message);
    observeResult?.(obj.tool_use_result);
  }
  if (type === 'system') {
    if (asString(obj.subtype) === 'permission_denied') {
      const rec = asRecord(obj.tool) ?? undefined;
      const toolNames = collectBlockedTools([
        ...claudeBlockedToolNames(obj.permission_denials),
        obj.tool_name,
        obj.toolName,
        obj.name,
        typeof obj.tool === 'string' ? obj.tool : undefined,
        rec?.name,
        rec?.tool_name,
        rec?.toolName,
      ]);
      return { kind: 'blocked_tool', sessionId, toolNames };
    }
    return { kind: 'init', sessionId };
  }
  if (type === 'assistant') {
    const message = asRecord(obj.message);
    const content = message?.content;
    observeResult?.(content);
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
    const usage = parseTokenUsage(message?.usage, message?.model);
    const assistant: ClaudeStreamEvent = { kind: 'assistant', sessionId, text: text || undefined, toolName };
    if (usage) assistant.usage = usage;
    return assistant;
  }
  if (type === 'result') {
    const usage = parseTokenUsage(obj.usage, obj.model);
    const blockedTools = claudeBlockedToolNames(obj.permission_denials);
    const result: ClaudeStreamEvent = {
      kind: 'result',
      sessionId,
      text: asString(obj.result) ?? '',
      isError: obj.is_error === true,
      ...(blockedTools.length > 0 ? { blockedTools } : {}),
    };
    if (usage) result.usage = usage;
    return result;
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

        const stderrBuf = new BoundedText(Math.min(maxOutputBytes, 64 * 1024));
        const fallbackRaw = new BoundedText(maxOutputBytes);
        const stats = new RunStats();
        const usage = new UsageTracker();
        const blockedTools: string[] = [];
        const addBlockedTools = (names: readonly string[] | undefined): void => {
          if (names?.length) blockedTools.splice(0, blockedTools.length, ...collectBlockedTools([...blockedTools, ...names]));
        };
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
          const ev = parseClaudeStreamLine(line, stats.observeResult);
          if (ev.kind === 'init') {
            if (ev.sessionId) sessionId = ev.sessionId;
            options.onProgress?.({ phase: 'thinking' });
          } else if (ev.kind === 'blocked_tool') {
            if (ev.sessionId) sessionId = ev.sessionId;
            addBlockedTools(ev.toolNames);
          } else if (ev.kind === 'assistant') {
            if (ev.sessionId) sessionId = ev.sessionId;
            if (ev.toolName) {
              const detail = truncateDetail(ev.toolName);
              if (stats.start(undefined, ev.toolName, detail)) options.onProgress?.({ phase: 'working', detail });
            }
            usage.addMessageUsage(ev.usage);
            if (ev.text) assistantText = ev.text;
          } else if (ev.kind === 'result') {
            if (ev.sessionId) sessionId = ev.sessionId;
            resultText = ev.text;
            resultIsError = ev.isError;
            usage.setTotal(ev.usage);
            addBlockedTools(ev.blockedTools);
          } else {
            stats.fallback(line, fallbackRaw);
          }
        };

        options.onProgress?.({ phase: 'thinking' });
        const flush = readRunnerLines(child, bin, handleLine, (err) => {
          settled = true;
          cleanup();
          reject(err);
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
          flush();
          if (code === 0 && !resultIsError) {
            recordSession(options.state, options.slug, sessionId);
            const finalText = (resultText ?? assistantText) || wrapperReply(fallbackRaw);
            const totalUsage = usage.resolve();
            resolve({
              replyText: stats.reply(finalText),
              sessionId,
              stepCount: stats.stepCount,
              ...(blockedTools.length > 0 ? { blockedTools } : {}),
              ...(totalUsage ? { usage: totalUsage } : {}),
            });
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
  | { kind: 'blocked_tool'; toolNames: string[] }
  | { kind: 'progress'; phase: 'thinking' | 'working'; detail?: string | undefined }
  | { kind: 'message'; text: string }
  /** `turn.completed` token totals for the run. */
  | { kind: 'usage'; usage: RunnerTokenUsage }
  | { kind: 'error'; message: string }
  | { kind: 'ignore' };

/** True when a codex mcp_tool_call item failed because non-interactive permission was denied. */
function isCancelledMcpCall(item: Record<string, unknown> | null): boolean {
  if (!item) return false;
  const error = asRecord(item.error);
  const messages = [
    asString(error?.message),
    asString(item.error_message),
    asString(item.errorMessage),
    typeof item.error === 'string' ? item.error : undefined,
    asString(item.message),
  ].filter((value): value is string => typeof value === 'string' && value.length > 0);
  return messages.some((message) => /user cancelled mcp tool call|user canceled mcp tool call|interactive approval is unavailable in exec mode/i.test(message));
}

export function parseCodexJsonLine(line: string, observeResult?: (value: unknown) => void): CodexJsonEvent {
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
  if (type === 'item.completed' || type === 'item.updated') {
    const item = asRecord(obj.item);
    if (item?.type === 'mcp_tool_call' || item?.type === 'tool_call') observeResult?.(item);
    if (item?.type === 'agent_message' || (item?.type === 'message' && item.role === 'assistant')) {
      observeResult?.(item.content);
    }
  }
  if (type === 'item.completed' || type === 'item.updated') {
    const item = asRecord(obj.item);
    const itemType = asString(item?.type);
    if (itemType === 'mcp_tool_call' && isCancelledMcpCall(item)) {
      const toolNames = collectBlockedTools([
        asString(item?.tool),
        asString(item?.name),
        asString(item?.tool_name),
        asString(item?.toolName),
      ]);
      if (toolNames.length > 0) return { kind: 'blocked_tool', toolNames };
    }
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
  if (type === 'turn.completed') {
    const usage = parseTokenUsage(obj.usage);
    if (usage) return { kind: 'usage', usage };
    return { kind: 'ignore' };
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

        const stderrBuf = new BoundedText(Math.min(maxOutputBytes, 64 * 1024));
        const fallbackRaw = new BoundedText(maxOutputBytes);
        const stats = new RunStats();
        const usage = new UsageTracker();
        const blockedTools: string[] = [];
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
          const ev = parseCodexJsonLine(line, stats.observeResult);
          if (ev.kind === 'thread_started') {
            threadId = ev.threadId;
          } else if (ev.kind === 'blocked_tool') {
            blockedTools.splice(0, blockedTools.length, ...collectBlockedTools([...blockedTools, ...ev.toolNames]));
          } else if (ev.kind === 'progress') {
            if (ev.phase === 'working') {
              if (stats.start(undefined, ev.detail, ev.detail)) options.onProgress?.({ phase: ev.phase, detail: ev.detail });
            } else {
              options.onProgress?.({ phase: ev.phase, detail: ev.detail });
            }
          } else if (ev.kind === 'message') {
            lastMessage = ev.text;
          } else if (ev.kind === 'usage') {
            usage.setTotal(ev.usage);
          } else if (ev.kind === 'error') {
            jsonError = ev.message;
          } else {
            stats.fallback(line, fallbackRaw);
          }
        };

        options.onProgress?.({ phase: 'thinking' });
        const flush = readRunnerLines(child, bin, handleLine, (err) => {
          settled = true;
          cleanup();
          reject(err);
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
          flush();
          if (code === 0 && !jsonError) {
            recordSession(options.state, options.slug, threadId);
            const finalText = lastMessage || wrapperReply(fallbackRaw);
            const totalUsage = usage.resolve();
            resolve({
              replyText: stats.reply(finalText),
              sessionId: threadId,
              stepCount: stats.stepCount,
              ...(blockedTools.length > 0 ? { blockedTools } : {}),
              ...(totalUsage ? { usage: totalUsage } : {}),
            });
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

function opencodeFormat(extra: readonly string[]): string | undefined {
  const index = extra.findIndex(arg => arg === '--format' || arg.startsWith('--format='));
  return extra[index] === '--format' ? extra[index + 1] : extra[index]?.slice('--format='.length);
}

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
  if (opencodeFormat(extra) === undefined) {
    args.push('--format', 'json');
  }
  if (extra.length > 0) args.push(...extra);
  args.push(fullPrompt);
  return args;
}

export type OpencodeParsedLine =
  | { kind: 'text'; text: string; sessionId?: string | undefined; usage?: RunnerTokenUsage }
  | { kind: 'progress'; phase: 'thinking' | 'working'; detail?: string | undefined; sessionId?: string | undefined }
  | { kind: 'error'; message: string; sessionId?: string | undefined }
  | { kind: 'meta'; sessionId?: string | undefined }
  | { kind: 'raw_text'; text: string };

export function parseOpencodeLine(line: string, observeResult?: (value: unknown) => void): OpencodeParsedLine {
  const trimmed = line.trim();
  if (!trimmed) return { kind: 'meta' };
  if (!trimmed.startsWith('{') && !/^\[\s*\{/.test(trimmed)) return { kind: 'raw_text', text: line };
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    // A truncated protocol event may already contain image bytes. Never echo it.
    return { kind: 'error', message: 'Malformed OpenCode JSON event; visual verification unavailable.' };
  }
  const obj = asRecord(parsed);
  if (!obj) return { kind: 'meta' };
  const part = asRecord(obj.part);
  const sessionId = asString(obj.sessionID) ?? asString(obj.session_id) ?? asString(part?.sessionID);
  const type = asString(obj.type);

  if (type === 'image' || asString(part?.type) === 'image') {
    observeResult?.(type === 'image' ? obj : part);
    return { kind: 'text', text: textOnlyImageNotice(part ?? obj), sessionId };
  }
  if (type === 'text') {
    const text = asString(part?.text) ?? asString(obj.text) ?? '';
    // `part.tokens` is the session-cumulative usage at this message (cache: { read, write }).
    const usage = parseTokenUsage(part?.tokens ?? obj.tokens, part?.model ?? obj.model ?? obj.modelID);
    if (usage) return { kind: 'text', text, sessionId, usage };
    return { kind: 'text', text, sessionId };
  }
  if (type === 'tool_use' || type === 'tool' || type === 'tool_result') {
    observeResult?.(part);
    observeResult?.(obj);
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
      const jsonMode = (opencodeFormat(options.extraArgs ?? []) ?? 'json') === 'json';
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

        const jsonText = new BoundedText(maxOutputBytes);
        const rawText = new BoundedText(maxOutputBytes);
        const stderrBuf = new BoundedText(Math.min(maxOutputBytes, 64 * 1024));
        const stats = new RunStats();
        const usage = new UsageTracker();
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
          if (!jsonMode) {
            rawText.append(`${line}\n`);
            return;
          }
          const ev = parseOpencodeLine(line, stats.observeResult);
          if (ev.kind === 'raw_text') {
            rawText.append(`${ev.text}\n`);
            return;
          }
          if (ev.sessionId) sessionId = ev.sessionId;
          if (ev.kind === 'text') {
            sawJson = true;
            jsonText.append(ev.text);
            usage.setTotal(ev.usage);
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
        const flush = readRunnerLines(child, bin, handleLine, (err) => {
          settled = true;
          cleanup();
          reject(err);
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
          flush();
          if (code === 0 && !jsonError) {
            recordSession(options.state, options.slug, sessionId);
            const finalText = (sawJson && jsonText.value()) || wrapperReply(rawText);
            const totalUsage = usage.resolve();
            resolve({
              replyText: stats.reply(finalText),
              sessionId,
              stepCount: stats.stepCount,
              ...(totalUsage ? { usage: totalUsage } : {}),
            });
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
      clientInfo: { name: 'curio-mcp', version: CLIENT_VERSION },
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

export function parseAcpMessage(line: string, observeResult?: (value: unknown) => void): AcpParsedMessage {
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
      if (content?.type === 'image') {
        observeResult?.(content);
        return { kind: 'text_chunk', text: textOnlyImageNotice(content) };
      }
      const text = content?.type === 'text' ? asString(content.text) : undefined;
      if (text) return { kind: 'text_chunk', text };
    }
    if (updateKind === 'agent_thought_chunk') {
      return { kind: 'progress', phase: 'thinking' };
    }
    if (updateKind === 'tool_call' || updateKind === 'tool_call_update') {
      observeResult?.(update);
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
          const msg = parseAcpMessage(line, stats.observeResult);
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

        const flush = readRunnerLines(child, bin, handleLine, finishReject);
        child.stderr?.on('data', (chunk: Buffer) => stderrBuf.append(chunk.toString('utf8')));
        child.on('error', (err) => finishReject(asSpawnError(bin, err)));
        child.on('close', (code, signal) => {
          if (settled) return;
          flush();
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
            beginGracefulStop({ replyText: stats.reply(replyBuf.value()), sessionId: createdId, stepCount: stats.stepCount });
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
