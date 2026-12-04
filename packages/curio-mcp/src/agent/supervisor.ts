/**
 * Single-process multi-agent supervisor for Curio always-on agents.
 *
 * Connects ONE user-scoped SSE stream (`GET /api/v1/agents/events?since=...`) with
 * exponential-backoff reconnect and a 60 s reconciliation fallback, holds ONE OS
 * keep-awake inhibitor, serializes runs per artifact, enforces per-agent `timeout_ms`
 * and `max_output_bytes` with `detached: true` process-group `SIGTERM -> 5s -> SIGKILL`
 * cleanup, and cancels in-flight runs immediately on `🚫` reactions.
 */

import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { credentialsDir } from '../credentials.js';
import {
  DEFAULT_MAX_OUTPUT_BYTES,
  DEFAULT_RECONCILE_MS,
  DEFAULT_TIMEOUT_MS,
  type AgentEntryConfig,
  type AgentsConfig,
} from './config.js';
import { getRunnerAdapter, RunnerAbortError, RunnerTimeoutError } from './runners.js';
import { buildChildEnv, buildSafeCommentPrompt, buildSafeEditRequestPrompt } from './security.js';
import { authorizedFetch, type FetchLike, type TokenProvider } from './token-provider.js';

export interface AgentInboxEvent {
  type: 'agent_inbox';
  event_id: string;
  kind: 'comment_created' | 'pending_edit_created' | 'reaction_added';
  artifact_slug: string;
  artifact_id: string;
  comment_id?: string;
  request_id?: string;
  emoji?: string;
  author_email?: string | null;
  author_via?: string;
  parent_id?: string | null;
  sent_to_agent?: boolean;
  ts: number;
}

export interface ArtifactSummary {
  id: string;
  slug: string;
  title: string;
  type: string;
  current_version: number;
  public: boolean;
}

export interface CommentRecord {
  id: string;
  author_email: string | null;
  author_via: string;
  body: string;
  parent_id: string | null;
  sent_to_agent: boolean;
  created_at: number;
  anchor?: { kind?: string; cardId?: string; cardTitle?: string; [key: string]: unknown } | null;
  reactions?: { emoji: string; count?: number }[];
}

export interface PendingEditRecord {
  id: string;
  excerpt: string;
  instruction: string;
  created_by_email: string | null;
  status: string;
  created_at: number;
}

export interface SupervisorLogEntry {
  ts: string;
  level: 'info' | 'warn' | 'error';
  msg: string;
  agent?: string;
  slug?: string;
  commentId?: string;
  requestId?: string;
  [key: string]: unknown;
}

export type AgentRunAbortReason = 'timeout' | 'cancelled';

export class AgentRunError extends Error {
  constructor(
    readonly reason: AgentRunAbortReason | 'exit_nonzero' | 'spawn_error',
    message: string,
    readonly exitCode?: number | null,
    readonly stdout?: string,
    readonly stderr?: string,
  ) {
    super(message);
    this.name = 'AgentRunError';
  }
}

export interface RunProcessOptions {
  bin: string;
  args: string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs: number;
  maxOutputBytes: number;
  killGraceMs?: number;
  signal?: AbortSignal;
}

export interface RunProcessResult {
  stdout: string;
  stderr: string;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const GENERIC_MENTION = /(^|[\s(])@(agent|pi)(?=$|[^a-zA-Z0-9._@-])/i;
const ANY_MENTION = /(?:^|[\s(])@([a-zA-Z0-9._-]+(?:@[a-zA-Z0-9._-]+)?)/g;
const AGENT_PREFIX = /^\[@([a-zA-Z0-9._-]+)\]/;

function extractMentions(body: string): string[] {
  const handles: string[] = [];
  for (const match of body.matchAll(ANY_MENTION)) {
    if (match[1]) handles.push(match[1].toLowerCase());
  }
  return handles;
}

/** Deterministic RFC 4122 v4-formatted UUID for Claude Code per-artifact sessions. */
function sessionUuidFor(agentName: string, slug: string): string {
  const hex = createHash('sha256').update(`curio-daemon:${agentName}:${slug}`).digest('hex');
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    `4${hex.slice(13, 16)}`,
    `8${hex.slice(17, 20)}`,
    hex.slice(20, 32),
  ].join('-');
}

/** Send a signal to an entire detached process group on POSIX (falling back to single PID). */
export function killProcessGroup(pid: number | undefined, signal: NodeJS.Signals): void {
  if (!pid || pid <= 0) return;
  if (process.platform !== 'win32') {
    try {
      process.kill(-pid, signal);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ESRCH') return;
    }
  }
  try {
    process.kill(pid, signal);
  } catch {
    // Process already exited.
  }
}

function isProcessGroupAlive(pid: number | undefined): boolean {
  if (!pid || pid <= 0 || process.platform === 'win32') return false;
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Spawn an agent CLI in its own process group (`detached: true` on POSIX) with
 * hard `timeoutMs`, bounded `maxOutputBytes`, and `SIGTERM -> killGraceMs -> SIGKILL`
 * group teardown on timeout or external cancellation.
 */
export function runProcessWithControls(options: RunProcessOptions): Promise<RunProcessResult> {
  const killGraceMs = options.killGraceMs ?? 5_000;
  const maxBytes = Math.max(256, options.maxOutputBytes);

  return new Promise<RunProcessResult>((resolve, reject) => {
    const child = spawn(options.bin, options.args, {
      cwd: options.cwd,
      env: options.env ?? process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let stdoutTruncated = false;
    let stderrTruncated = false;
    let settled = false;
    let terminationReason: AgentRunAbortReason | null = null;
    let sigkillTimer: ReturnType<typeof setTimeout> | null = null;
    let timeoutTimer: ReturnType<typeof setTimeout> | null = null;

    const cleanupTimers = (clearSigkill: boolean): void => {
      if (timeoutTimer !== null) {
        clearTimeout(timeoutTimer);
        timeoutTimer = null;
      }
      if (clearSigkill && sigkillTimer !== null) {
        clearTimeout(sigkillTimer);
        sigkillTimer = null;
      }
    };

    const terminate = (reason: AgentRunAbortReason): void => {
      if (terminationReason !== null) return;
      terminationReason = reason;
      if (timeoutTimer !== null) {
        clearTimeout(timeoutTimer);
        timeoutTimer = null;
      }
      killProcessGroup(child.pid, 'SIGTERM');
      sigkillTimer = setTimeout(() => {
        sigkillTimer = null;
        killProcessGroup(child.pid, 'SIGKILL');
      }, killGraceMs);
      sigkillTimer.unref?.();
    };

    const onAbort = (): void => terminate('cancelled');
    if (options.signal) {
      if (options.signal.aborted) {
        terminate('cancelled');
      } else {
        options.signal.addEventListener('abort', onAbort, { once: true });
      }
    }

    timeoutTimer = setTimeout(() => {
      timeoutTimer = null;
      terminate('timeout');
    }, options.timeoutMs);
    timeoutTimer.unref?.();

    const appendBounded = (
      chunk: Buffer | string,
      target: Buffer[],
      currentBytes: number,
    ): { bytes: number; truncated: boolean } => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
      if (currentBytes >= maxBytes) {
        return { bytes: currentBytes, truncated: true };
      }
      const remaining = maxBytes - currentBytes;
      if (buf.length > remaining) {
        target.push(buf.subarray(0, remaining));
        return { bytes: maxBytes, truncated: true };
      }
      target.push(buf);
      return { bytes: currentBytes + buf.length, truncated: false };
    };

    child.stdout?.on('data', (chunk: Buffer | string) => {
      const next = appendBounded(chunk, stdoutChunks, stdoutBytes);
      stdoutBytes = next.bytes;
      if (next.truncated) stdoutTruncated = true;
    });
    child.stderr?.on('data', (chunk: Buffer | string) => {
      const next = appendBounded(chunk, stderrChunks, stderrBytes);
      stderrBytes = next.bytes;
      if (next.truncated) stderrTruncated = true;
    });

    const detachAbort = (): void => {
      options.signal?.removeEventListener('abort', onAbort);
    };

    child.on('error', (error) => {
      if (settled) return;
      settled = true;
      detachAbort();
      cleanupTimers(true);
      reject(new AgentRunError('spawn_error', `Failed to spawn ${options.bin}: ${error.message}`));
    });

    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      detachAbort();
      // Keep the SIGKILL grace timer alive only if a detached grandchild is still alive after termination.
      const keepSigkill = terminationReason !== null && isProcessGroupAlive(child.pid);
      cleanupTimers(!keepSigkill);

      const stdout = Buffer.concat(stdoutChunks).toString('utf8').trim();
      const stderr = Buffer.concat(stderrChunks).toString('utf8').trim();

      if (terminationReason === 'timeout') {
        reject(
          new AgentRunError(
            'timeout',
            `${options.bin} timed out after ${options.timeoutMs}ms`,
            code,
            stdout,
            stderr,
          ),
        );
        return;
      }
      if (terminationReason === 'cancelled') {
        reject(new AgentRunError('cancelled', `${options.bin} run was cancelled`, code, stdout, stderr));
        return;
      }
      if (code === 0) {
        resolve({ stdout, stderr, stdoutTruncated, stderrTruncated });
      } else {
        reject(
          new AgentRunError(
            'exit_nonzero',
            `${options.bin} exited with code ${String(code)}: ${stderr.slice(0, 400)}`,
            code,
            stdout,
            stderr,
          ),
        );
      }
    });
  });
}

export function shouldAgentHandleComment(
  agent: AgentEntryConfig,
  comment: CommentRecord,
  commentsById: Map<string, CommentRecord>,
): boolean {
  const body = comment.body ?? '';
  const directMention = new RegExp(`(^|[\\s(])@${escapeRegex(agent.name)}(?=$|[^a-zA-Z0-9._@-])`, 'i');
  if (directMention.test(body)) return true;

  const catchAll = agent.catch_all === true;
  const mentions = extractMentions(body);
  const selfLower = agent.name.toLowerCase();
  const hasOtherSpecificMention = mentions.some((mention) => {
    if (mention === selfLower) return false;
    if (catchAll && (mention === 'agent' || mention === 'pi')) return false;
    return true;
  });
  if (hasOtherSpecificMention) return false;

  if (comment.parent_id) {
    const parent = commentsById.get(comment.parent_id);
    if (parent && parent.author_via === 'agent') {
      const prefixMatch = AGENT_PREFIX.exec((parent.body ?? '').trim());
      if (prefixMatch?.[1]) {
        return prefixMatch[1].toLowerCase() === selfLower;
      }
      if (catchAll) return true;
    }
  }

  if (!catchAll) return false;
  return comment.sent_to_agent === true || GENERIC_MENTION.test(body);
}

interface PersistedSupervisorState {
  initialized: boolean;
  lastCursor: number;
  lastEventId: string | null;
  seenComments: Set<string>;
  seenRequests: Set<string>;
  startedSessions: Set<string>;
}

interface ActiveRunHandle {
  agentName: string;
  slug: string;
  controller: AbortController;
}

export interface AgentSupervisorOptions {
  config: AgentsConfig;
  tokenProvider: TokenProvider;
  fetchFn?: FetchLike | undefined;
  stateDir?: string | undefined;
  reconcileMs?: number | undefined;
  heartbeatMs?: number | undefined;
  killGraceMs?: number | undefined;
  reconnectBaseMs?: number | undefined;
  reconnectMaxMs?: number | undefined;
  keepAwake?: boolean | undefined;
  replayExisting?: boolean | undefined;
  onLog?: ((entry: SupervisorLogEntry) => void) | undefined;
}

export class AgentSupervisor {
  private readonly config: AgentsConfig;
  private readonly tokenProvider: TokenProvider;
  private readonly fetchFn: FetchLike;
  private readonly stateDir: string;
  private readonly stateFile: string;
  private readonly reconcileMs: number;
  private readonly heartbeatMs: number;
  private readonly killGraceMs: number;
  private readonly reconnectBaseMs: number;
  private readonly reconnectMaxMs: number;
  private readonly keepAwakeEnabled: boolean;
  private readonly replayExisting: boolean;
  private readonly onLog: (entry: SupervisorLogEntry) => void;

  private readonly instanceIds = new Map<string, string>();
  private readonly artifactQueues = new Map<string, Promise<void>>();
  private readonly activeRunsByComment = new Map<string, Set<ActiveRunHandle>>();
  private readonly allActiveRuns = new Set<ActiveRunHandle>();
  private readonly cancelledComments = new Set<string>();

  private state: PersistedSupervisorState = {
    initialized: false,
    lastCursor: Date.now(),
    lastEventId: null,
    seenComments: new Set(),
    seenRequests: new Set(),
    startedSessions: new Set(),
  };

  private ownerEmail = '';
  private baseUrl = '';
  private stopped = false;
  private started = false;
  private sseAbort: AbortController | null = null;
  private backoffAbort: (() => void) | null = null;
  private stateSaveQueue: Promise<void> = Promise.resolve();
  private sseLoopPromise: Promise<void> | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private reconcileTimer: ReturnType<typeof setInterval> | null = null;
  private stopKeepAwake: () => void = () => undefined;

  constructor(options: AgentSupervisorOptions) {
    this.config = options.config;
    this.tokenProvider = options.tokenProvider;
    this.fetchFn = options.fetchFn ?? fetch;
    this.stateDir = path.resolve(
      options.stateDir ?? options.config.state_dir ?? path.join(credentialsDir(), 'agent-state'),
    );
    this.stateFile = path.join(this.stateDir, 'supervisor-state.json');
    this.reconcileMs = options.reconcileMs ?? options.config.poll_ms ?? DEFAULT_RECONCILE_MS;
    this.heartbeatMs = options.heartbeatMs ?? 45_000;
    this.killGraceMs = options.killGraceMs ?? 5_000;
    this.reconnectBaseMs = options.reconnectBaseMs ?? 1_000;
    this.reconnectMaxMs = options.reconnectMaxMs ?? 30_000;
    this.keepAwakeEnabled = options.keepAwake ?? options.config.keep_awake ?? true;
    this.replayExisting = options.replayExisting ?? process.env.CURIO_DAEMON_REPLAY === '1';
    this.onLog =
      options.onLog ??
      ((entry) => {
        const line = `${JSON.stringify(entry)}\n`;
        if (entry.level === 'error') process.stderr.write(line);
        else process.stdout.write(line);
      });

    for (const agent of this.config.agents) {
      this.instanceIds.set(agent.name, randomUUID());
    }
  }

  private log(level: 'info' | 'warn' | 'error', msg: string, extra: Record<string, unknown> = {}): void {
    this.onLog({ ts: new Date().toISOString(), level, msg, ...extra });
  }

  private async apiJson<T>(
    reqPath: string,
    init: RequestInit = {},
    clientName?: string,
  ): Promise<T> {
    const headers = new Headers(init.headers ?? {});
    headers.set('accept', 'application/json');
    if (clientName) headers.set('x-curio-client', clientName);
    if (init.body && !headers.has('content-type')) headers.set('content-type', 'application/json');
    const res = await authorizedFetch(this.tokenProvider, reqPath, { ...init, headers }, this.fetchFn);
    const text = await res.text();
    let json: unknown = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    if (!res.ok) {
      throw new Error(`${init.method ?? 'GET'} ${reqPath} failed (${res.status}): ${text.slice(0, 200)}`);
    }
    return json as T;
  }

  private async loadState(): Promise<void> {
    try {
      const raw = await readFile(this.stateFile, 'utf8');
      const parsed = JSON.parse(raw) as Partial<{
        initialized: boolean;
        lastCursor: number;
        lastEventId: string | null;
        seenComments: string[];
        seenRequests: string[];
        startedSessions: string[];
      }>;
      this.state = {
        initialized: Boolean(parsed.initialized),
        lastCursor: typeof parsed.lastCursor === 'number' && Number.isFinite(parsed.lastCursor) ? parsed.lastCursor : Date.now(),
        lastEventId: typeof parsed.lastEventId === 'string' ? parsed.lastEventId : null,
        seenComments: new Set(Array.isArray(parsed.seenComments) ? parsed.seenComments : []),
        seenRequests: new Set(Array.isArray(parsed.seenRequests) ? parsed.seenRequests : []),
        startedSessions: new Set(Array.isArray(parsed.startedSessions) ? parsed.startedSessions : []),
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        this.log('warn', 'state_load_failed', {
          file: this.stateFile,
          message: error instanceof Error ? error.message : String(error),
        });
      }
      this.state = {
        initialized: false,
        lastCursor: Date.now(),
        lastEventId: null,
        seenComments: new Set(),
        seenRequests: new Set(),
        startedSessions: new Set(),
      };
    }
  }

  private async saveState(): Promise<void> {
    const payload = `${JSON.stringify(
      {
        initialized: this.state.initialized,
        lastCursor: this.state.lastCursor,
        lastEventId: this.state.lastEventId,
        seenComments: [...this.state.seenComments].slice(-5_000),
        seenRequests: [...this.state.seenRequests].slice(-2_000),
        startedSessions: [...this.state.startedSessions].slice(-1_000),
      },
      null,
      2,
    )}\n`;
    this.stateSaveQueue = this.stateSaveQueue
      .catch(() => undefined)
      .then(async () => {
        await mkdir(this.stateDir, { recursive: true, mode: 0o700 });
        const tmpFile = `${this.stateFile}.${process.pid}.${randomUUID()}.tmp`;
        await writeFile(tmpFile, payload, { encoding: 'utf8', mode: 0o600 });
        await chmod(tmpFile, 0o600);
        await rename(tmpFile, this.stateFile);
      });
    return this.stateSaveQueue;
  }

  private sessionsDirFor(agent: AgentEntryConfig): string {
    return path.join(this.stateDir, agent.name, 'sessions');
  }

  private allowedAuthorsFor(agent: AgentEntryConfig): Set<string> {
    if (agent.allowed_authors && agent.allowed_authors.length > 0) {
      return new Set(agent.allowed_authors.map((entry) => entry.trim().toLowerCase()).filter(Boolean));
    }
    return new Set(this.ownerEmail ? [this.ownerEmail] : []);
  }

  private async sendHeartbeats(fatalOnConflict: boolean): Promise<void> {
    for (const agent of this.config.agents) {
      const instanceId = this.instanceIds.get(agent.name) ?? randomUUID();
      try {
        await this.apiJson(
          '/api/v1/agents/heartbeat',
          {
            method: 'POST',
            body: JSON.stringify({
              name: agent.name,
              runner: agent.runner,
              ...(agent.system ? { description: agent.system.slice(0, 160) } : {}),
              catch_all: agent.catch_all === true,
              instance_id: instanceId,
            }),
          },
          agent.name,
        );
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (fatalOnConflict && message.includes('(409)')) {
          throw new Error(
            `Agent handle "@${agent.name}" is already online from another running daemon. Stop the existing daemon or use a different name.`,
          );
        }
        this.log('warn', 'heartbeat_failed', { agent: agent.name, message });
      }
    }
  }

  private async releaseHeartbeats(): Promise<void> {
    await Promise.all(
      this.config.agents.map((agent) => {
        const instanceId = this.instanceIds.get(agent.name) ?? '';
        return this.apiJson(
          `/api/v1/agents/${encodeURIComponent(agent.name)}?instance_id=${encodeURIComponent(instanceId)}`,
          { method: 'DELETE' },
          agent.name,
        ).catch(() => undefined);
      }),
    );
  }

  private startKeepAwake(): () => void {
    if (!this.keepAwakeEnabled) return () => undefined;
    const platform = process.platform;
    let cmd: string | null = null;
    let args: string[] = [];
    if (platform === 'darwin') {
      cmd = 'caffeinate';
      args = ['-i', '-s', '-w', String(process.pid)];
    } else if (platform === 'linux') {
      cmd = 'systemd-inhibit';
      args = [
        '--what=idle:sleep',
        '--who=curio-mcp agent supervisor',
        '--why=Keeping Curio always-on agents connected',
        '--mode=block',
        'sleep',
        'infinity',
      ];
    } else {
      this.log('warn', 'keep_awake_unsupported_platform', { platform });
      return () => undefined;
    }

    let child: ReturnType<typeof spawn> | null = null;
    try {
      child = spawn(cmd, args, { stdio: 'ignore' });
      child.unref?.();
      child.on('error', (error) => {
        this.log('warn', 'keep_awake_unavailable', { cmd, message: error.message });
        child = null;
      });
      this.log('info', 'keep_awake_enabled', { platform, cmd });
    } catch (error) {
      this.log('warn', 'keep_awake_failed', {
        cmd,
        message: error instanceof Error ? error.message : String(error),
      });
      return () => undefined;
    }

    const stop = (): void => {
      if (child && !child.killed) {
        try {
          child.kill('SIGTERM');
        } catch {
          // Already exited.
        }
        child = null;
      }
    };
    process.once('exit', stop);
    return stop;
  }

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    this.stopped = false;

    this.baseUrl = await this.tokenProvider.getBaseUrl();
    const me = await this.apiJson<{ authenticated?: boolean; user?: { email?: string } }>('/api/v1/me');
    if (!me?.authenticated || !me.user?.email) {
      throw new Error('Authentication failed: token or OAuth session is invalid or expired.');
    }
    this.ownerEmail = me.user.email.trim().toLowerCase();

    await mkdir(this.stateDir, { recursive: true });
    for (const agent of this.config.agents) {
      await mkdir(this.sessionsDirFor(agent), { recursive: true });
    }
    await this.loadState();
    await this.sendHeartbeats(true);

    // Seed existing comments/requests on first run unless CURIO_DAEMON_REPLAY=1.
    if (!this.state.initialized && !this.replayExisting) {
      await this.reconcileOnce({ seedOnly: true });
      this.state.initialized = true;
      this.state.lastCursor = Date.now();
      await this.saveState();
    } else {
      this.state.initialized = true;
    }

    this.stopKeepAwake = this.startKeepAwake();

    this.heartbeatTimer = setInterval(() => {
      void this.sendHeartbeats(false);
    }, this.heartbeatMs);
    this.heartbeatTimer.unref?.();

    this.reconcileTimer = setInterval(() => {
      void this.reconcileOnce({ seedOnly: false }).catch((error: unknown) => {
        this.log('error', 'reconcile_failed', {
          message: error instanceof Error ? error.message : String(error),
        });
      });
    }, this.reconcileMs);
    this.reconcileTimer.unref?.();

    let resolveInitialReady!: () => void;
    const initialReady = new Promise<void>((resolve) => {
      resolveInitialReady = resolve;
    });

    this.sseLoopPromise = this.runSseLoop(() => {
      resolveInitialReady();
    });

    // Wait briefly for the first SSE `ready` frame so callers/tests know the stream is live.
    await Promise.race([
      initialReady,
      new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 2_000);
        timer.unref?.();
      }),
    ]);

    this.log('info', 'supervisor_started', {
      url: this.baseUrl,
      user: this.ownerEmail,
      authMode: this.tokenProvider.mode,
      agents: this.config.agents.map((a) => ({
        name: a.name,
        runner: a.runner,
        catch_all: a.catch_all === true,
        timeout_ms: a.timeout_ms ?? DEFAULT_TIMEOUT_MS,
        max_output_bytes: a.max_output_bytes ?? DEFAULT_MAX_OUTPUT_BYTES,
      })),
      reconcileMs: this.reconcileMs,
    });
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    if (this.heartbeatTimer !== null) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.reconcileTimer !== null) {
      clearInterval(this.reconcileTimer);
      this.reconcileTimer = null;
    }
    this.sseAbort?.abort();
    this.sseAbort = null;
    this.backoffAbort?.();
    this.backoffAbort = null;
    this.stopKeepAwake();

    for (const run of [...this.allActiveRuns]) {
      run.controller.abort('supervisor_stopping');
    }

    await this.releaseHeartbeats();
    await this.sseLoopPromise?.catch(() => undefined);
    await Promise.allSettled([...this.artifactQueues.values()]);
    this.log('info', 'supervisor_stopped', {});
  }

  /** Cancel any queued or in-flight runs for a comment (triggered by `🚫` reaction). */
  cancelComment(commentId: string): number {
    this.cancelledComments.add(commentId);
    const active = this.activeRunsByComment.get(commentId);
    if (!active || active.size === 0) return 0;
    let cancelled = 0;
    for (const run of [...active]) {
      run.controller.abort('cancelled_by_reaction');
      cancelled += 1;
    }
    this.log('info', 'comment_runs_cancelled', { commentId, cancelled });
    return cancelled;
  }

  private enqueueForArtifact(slug: string, task: () => Promise<void>): Promise<void> {
    const previous = this.artifactQueues.get(slug) ?? Promise.resolve();
    const next = previous
      .catch(() => undefined)
      .then(task)
      .finally(() => {
        if (this.artifactQueues.get(slug) === next) {
          this.artifactQueues.delete(slug);
        }
      });
    this.artifactQueues.set(slug, next);
    return next;
  }

  private async runSseLoop(onReady: () => void): Promise<void> {
    let attempt = 0;
    let signalledReady = false;

    while (!this.stopped) {
      const controller = new AbortController();
      this.sseAbort = controller;
      try {
        const headers: Record<string, string> = { accept: 'text/event-stream' };
        if (this.state.lastEventId) {
          headers['last-event-id'] = this.state.lastEventId;
        }
        const query = `?since=${encodeURIComponent(String(this.state.lastCursor))}`;
        const response = await authorizedFetch(
          this.tokenProvider,
          `/api/v1/agents/events${query}`,
          { method: 'GET', headers, signal: controller.signal },
          this.fetchFn,
        );
        if (!response.ok || !response.body) {
          throw new Error(`SSE connect failed with HTTP ${response.status}`);
        }

        attempt = 0;
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        let eventName = 'message';
        let eventId: string | null = null;
        let dataLines: string[] = [];

        const flushFrame = (): void => {
          if (dataLines.length === 0) {
            eventName = 'message';
            eventId = null;
            return;
          }
          const payload = dataLines.join('\n');
          const currentEvent = eventName;
          const currentId = eventId;
          eventName = 'message';
          eventId = null;
          dataLines = [];

          if (currentEvent === 'ready') {
            if (!signalledReady) {
              signalledReady = true;
              onReady();
            }
            return;
          }
          if (currentEvent === 'agent_inbox') {
            try {
              const parsed = JSON.parse(payload) as AgentInboxEvent;
              void this.handleInboxEvent(parsed)
                .then(async () => {
                  let advanced = false;
                  if (currentId && this.state.lastEventId !== currentId) {
                    this.state.lastEventId = currentId;
                    advanced = true;
                  }
                  if (typeof parsed.ts === 'number' && parsed.ts > this.state.lastCursor) {
                    this.state.lastCursor = parsed.ts;
                    advanced = true;
                  }
                  if (advanced) await this.saveState();
                })
                .catch((error: unknown) => {
                  this.log('error', 'inbox_event_failed', {
                    eventId: parsed.event_id,
                    message: error instanceof Error ? error.message : String(error),
                  });
                });
            } catch {
              this.log('warn', 'sse_invalid_json', { bytes: payload.length });
            }
          }
        };

        while (!this.stopped) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split(/\r?\n/);
          buffer = lines.pop() ?? '';
          for (const line of lines) {
            if (line.length === 0) {
              flushFrame();
            } else if (line.startsWith(':')) {
              // SSE comment / `: keepalive`
            } else if (line.startsWith('event:')) {
              eventName = line.slice('event:'.length).trim();
            } else if (line.startsWith('id:')) {
              eventId = line.slice('id:'.length).trim();
            } else if (line.startsWith('data:')) {
              dataLines.push(line.slice('data:'.length).trimStart());
            }
          }
        }
      } catch (error) {
        if (this.stopped) break;
        this.log('warn', 'sse_disconnected', {
          attempt,
          message: error instanceof Error ? error.message : String(error),
        });
      } finally {
        if (this.sseAbort === controller) this.sseAbort = null;
      }

      if (this.stopped) break;
      const delay = Math.min(this.reconnectBaseMs * 2 ** attempt, this.reconnectMaxMs);
      const jitter = Math.floor(Math.random() * Math.min(500, delay * 0.25));
      attempt += 1;
      await new Promise<void>((resolve) => {
        let done = false;
        const finish = (): void => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          if (this.backoffAbort === finish) this.backoffAbort = null;
          resolve();
        };
        const timer = setTimeout(finish, delay + jitter);
        timer.unref?.();
        this.backoffAbort = finish;
        if (this.stopped) finish();
      });
    }
  }

  private async handleInboxEvent(event: AgentInboxEvent): Promise<void> {
    if (event.kind === 'reaction_added') {
      if (event.emoji === '🚫' && event.comment_id) {
        this.cancelComment(event.comment_id);
      }
      return;
    }

    if (event.kind === 'comment_created') {
      if (event.author_via === 'agent' || !event.comment_id) return;
      if (this.state.seenComments.has(event.comment_id)) return;
      await this.inspectArtifactComments(event.artifact_slug, event.comment_id);
      return;
    }

    if (event.kind === 'pending_edit_created') {
      if (!event.request_id) return;
      if (this.state.seenRequests.has(event.request_id)) return;
      const catchAll = this.config.agents.find((agent) => agent.catch_all === true);
      if (!catchAll) return;
      await this.inspectArtifactPendingEdits(event.artifact_slug, catchAll, event.request_id);
    }
  }

  private async fetchArtifactSummary(slug: string): Promise<ArtifactSummary | null> {
    try {
      const data = await this.apiJson<{
        artifact?: ArtifactSummary;
        id?: string;
        slug?: string;
        title?: string;
        type?: string;
        current_version?: number;
        public?: boolean;
      }>(`/api/v1/artifacts/${encodeURIComponent(slug)}`);
      const raw = data.artifact ?? data;
      if (!raw || typeof raw.slug !== 'string' || typeof raw.title !== 'string') return null;
      return {
        id: String(raw.id ?? ''),
        slug: raw.slug,
        title: raw.title,
        type: String(raw.type ?? 'text/markdown'),
        current_version: Number(raw.current_version ?? 1),
        public: Boolean(raw.public),
      };
    } catch {
      return null;
    }
  }

  private async inspectArtifactComments(slug: string, focusCommentId?: string): Promise<void> {
    const [artifact, commentsRes] = await Promise.all([
      this.fetchArtifactSummary(slug),
      this.apiJson<{ comments?: CommentRecord[] }>(
        `/api/v1/artifacts/${encodeURIComponent(slug)}/comments`,
      ).catch(() => null),
    ]);
    if (!artifact || artifact.public) return;
    const comments = commentsRes?.comments ?? [];
    await this.processArtifactComments(artifact, comments, false, focusCommentId);
  }

  private async inspectArtifactPendingEdits(
    slug: string,
    catchAll: AgentEntryConfig,
    focusRequestId?: string,
  ): Promise<void> {
    const [artifact, editsRes] = await Promise.all([
      this.fetchArtifactSummary(slug),
      this.apiJson<{ requests?: PendingEditRecord[] }>(
        `/api/v1/artifacts/${encodeURIComponent(slug)}/pending-edits`,
      ).catch(() => null),
    ]);
    if (!artifact || artifact.public) return;
    const requests = editsRes?.requests ?? [];
    await this.processArtifactPendingEdits(artifact, requests, catchAll, false, focusRequestId);
  }

  private async fetchAllArtifacts(scope: 'mine' | 'shared'): Promise<ArtifactSummary[]> {
    const items: ArtifactSummary[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < 50; page += 1) {
      const qs = new URLSearchParams({ scope, limit: '100' });
      if (cursor) qs.set('cursor', cursor);
      const res = await this.apiJson<{ artifacts?: ArtifactSummary[]; next_cursor?: string | null }>(
        `/api/v1/artifacts?${qs.toString()}`,
      );
      items.push(...(res?.artifacts ?? []));
      if (!res?.next_cursor) break;
      cursor = res.next_cursor;
    }
    return items;
  }

  async reconcileOnce(options: { seedOnly?: boolean } = {}): Promise<void> {
    const seedOnly = options.seedOnly === true;
    const [mine, shared] = await Promise.all([
      this.fetchAllArtifacts('mine'),
      this.fetchAllArtifacts('shared'),
    ]);
    const bySlug = new Map<string, ArtifactSummary>();
    for (const item of [...mine, ...shared]) {
      bySlug.set(item.slug, item);
    }
    const catchAll = this.config.agents.find((agent) => agent.catch_all === true) ?? null;

    for (const artifact of bySlug.values()) {
      if (artifact.public) continue;
      const [commentsRes, editsRes] = await Promise.all([
        this.apiJson<{ comments?: CommentRecord[] }>(
          `/api/v1/artifacts/${encodeURIComponent(artifact.slug)}/comments`,
        ).catch(() => null),
        catchAll
          ? this.apiJson<{ requests?: PendingEditRecord[] }>(
              `/api/v1/artifacts/${encodeURIComponent(artifact.slug)}/pending-edits`,
            ).catch(() => null)
          : Promise.resolve(null),
      ]);
      const comments = commentsRes?.comments ?? [];
      for (const comment of comments) {
        if (
          this.activeRunsByComment.has(comment.id) &&
          comment.reactions?.some((reaction) => reaction.emoji === '🚫' && (reaction.count ?? 1) > 0)
        ) {
          this.cancelComment(comment.id);
        }
      }
      await this.processArtifactComments(artifact, comments, seedOnly);
      if (catchAll && editsRes?.requests) {
        await this.processArtifactPendingEdits(artifact, editsRes.requests, catchAll, seedOnly);
      }
    }
  }

  private async processArtifactComments(
    artifact: ArtifactSummary,
    comments: CommentRecord[],
    seedOnly: boolean,
    focusCommentId?: string,
  ): Promise<void> {
    const commentsById = new Map(comments.map((comment) => [comment.id, comment]));
    let dirty = false;

    for (const comment of comments) {
      if (focusCommentId && comment.id !== focusCommentId) continue;
      if (this.state.seenComments.has(comment.id)) continue;
      this.state.seenComments.add(comment.id);
      dirty = true;
      if (seedOnly) continue;
      if (comment.author_via === 'agent') continue;

      const authorEmail = (comment.author_email ?? '').toLowerCase();
      const matchedAgents = this.config.agents.filter((agent) => {
        const allowed = this.allowedAuthorsFor(agent);
        if (!allowed.has(authorEmail)) return false;
        return shouldAgentHandleComment(agent, comment, commentsById);
      });
      if (matchedAgents.length === 0) continue;

      await this.saveState();
      dirty = false;

      for (const agent of matchedAgents) {
        void this.enqueueForArtifact(artifact.slug, async () => {
          if (this.stopped || this.cancelledComments.has(comment.id)) {
            this.log('info', 'comment_skipped_cancelled', {
              agent: agent.name,
              slug: artifact.slug,
              commentId: comment.id,
            });
            return;
          }
          await this.handleComment(agent, artifact, comment, comments).catch((error: unknown) => {
            this.log('error', 'comment_handler_failed', {
              agent: agent.name,
              slug: artifact.slug,
              commentId: comment.id,
              message: error instanceof Error ? error.message : String(error),
            });
          });
        });
      }
    }

    if (dirty) await this.saveState();
  }

  private async processArtifactPendingEdits(
    artifact: ArtifactSummary,
    requests: PendingEditRecord[],
    catchAll: AgentEntryConfig,
    seedOnly: boolean,
    focusRequestId?: string,
  ): Promise<void> {
    const allowed = this.allowedAuthorsFor(catchAll);
    let dirty = false;

    for (const req of requests) {
      if (focusRequestId && req.id !== focusRequestId) continue;
      if (req.status !== 'open') continue;
      if (this.state.seenRequests.has(req.id)) continue;
      this.state.seenRequests.add(req.id);
      dirty = true;
      if (seedOnly) continue;

      const email = (req.created_by_email ?? '').toLowerCase();
      if (!email || !allowed.has(email)) continue;

      await this.saveState();
      dirty = false;

      void this.enqueueForArtifact(artifact.slug, async () => {
        if (this.stopped) return;
        await this.handleEditRequest(catchAll, artifact, req).catch((error: unknown) => {
          this.log('error', 'edit_request_handler_failed', {
            agent: catchAll.name,
            slug: artifact.slug,
            requestId: req.id,
            message: error instanceof Error ? error.message : String(error),
          });
        });
      });
    }

    if (dirty) await this.saveState();
  }

  private async addReaction(agent: AgentEntryConfig, slug: string, commentId: string, emoji: string): Promise<void> {
    await this.apiJson(
      `/api/v1/artifacts/${encodeURIComponent(slug)}/comments/${encodeURIComponent(commentId)}/reactions`,
      { method: 'POST', body: JSON.stringify({ emoji }) },
      agent.name,
    ).catch((error: unknown) => {
      this.log('warn', 'reaction_add_failed', {
        agent: agent.name,
        slug,
        commentId,
        emoji,
        message: error instanceof Error ? error.message : String(error),
      });
    });
  }

  private async removeReaction(agent: AgentEntryConfig, slug: string, commentId: string, emoji: string): Promise<void> {
    await this.apiJson(
      `/api/v1/artifacts/${encodeURIComponent(slug)}/comments/${encodeURIComponent(commentId)}/reactions/${encodeURIComponent(emoji)}`,
      { method: 'DELETE' },
      agent.name,
    ).catch(() => undefined);
  }

  private buildRunnerArgs(agent: AgentEntryConfig, slug: string, prompt: string): string[] {
    const extraArgs = agent.extra_args ?? [];
    const system = agent.system?.trim() ?? '';
    const model = agent.model?.trim() ?? '';
    const fullPrompt =
      system && agent.runner !== 'pi' && agent.runner !== 'claude'
        ? `System instructions: ${system}\n\n${prompt}`
        : prompt;

    if (agent.runner === 'pi') {
      const sessionFile = path.join(this.sessionsDirFor(agent), `${slug}.jsonl`);
      const args = ['--session', sessionFile];
      if (model) args.push('--model', model);
      if (system) args.push('--append-system-prompt', system);
      args.push(...extraArgs, '-p', prompt);
      return args;
    }

    if (agent.runner === 'claude') {
      const sessionKey = `${agent.name}:${slug}`;
      const sessionId = sessionUuidFor(agent.name, slug);
      const args = this.state.startedSessions.has(sessionKey)
        ? ['--resume', sessionId]
        : ['--session-id', sessionId];
      if (model) args.push('--model', model);
      if (system) args.push('--append-system-prompt', system);
      args.push(...extraArgs, '-p', prompt);
      return args;
    }

    if (agent.runner === 'codex') {
      const args = ['exec'];
      if (model) args.push('--model', model);
      args.push(...extraArgs, fullPrompt);
      return args;
    }

    // opencode
    const args = ['run'];
    if (model) args.push('--model', model);
    args.push(...extraArgs, fullPrompt);
    return args;
  }

  private async runAgentPrompt(
    agent: AgentEntryConfig,
    slug: string,
    prompt: string,
    commentId?: string,
  ): Promise<RunProcessResult> {
    const bin = agent.bin ?? agent.runner;
    const cwd = path.resolve(agent.cwd ?? process.cwd());
    const childEnv: NodeJS.ProcessEnv = {
      ...buildChildEnv(process.env, agent.passthrough_env),
      CURIO_URL: this.baseUrl,
    };
    const timeoutMs = agent.timeout_ms ?? DEFAULT_TIMEOUT_MS;
    const maxOutputBytes = agent.max_output_bytes ?? DEFAULT_MAX_OUTPUT_BYTES;
    const controller = new AbortController();
    const handle: ActiveRunHandle = { agentName: agent.name, slug, controller };

    this.allActiveRuns.add(handle);
    if (commentId) {
      let bucket = this.activeRunsByComment.get(commentId);
      if (!bucket) {
        bucket = new Set();
        this.activeRunsByComment.set(commentId, bucket);
      }
      bucket.add(handle);
      if (this.cancelledComments.has(commentId)) {
        controller.abort('cancelled_by_reaction');
      }
    }

    try {
      if (agent.runner === 'acp') {
        try {
          const acpRes = await getRunnerAdapter('acp').run({
            slug,
            prompt,
            cwd,
            bin,
            agentName: agent.name,
            model: agent.model,
            system: agent.system,
            extraArgs: agent.extra_args,
            env: childEnv,
            timeoutMs,
            maxOutputBytes,
            signal: controller.signal,
          });
          this.state.startedSessions.add(`${agent.name}:${slug}`);
          return {
            stdout: acpRes.replyText,
            stderr: '',
            stdoutTruncated: false,
            stderrTruncated: false,
          };
        } catch (error) {
          if (error instanceof RunnerAbortError) {
            throw new AgentRunError('cancelled', error.message);
          }
          if (error instanceof RunnerTimeoutError) {
            throw new AgentRunError('timeout', error.message);
          }
          throw error;
        }
      }

      const args = this.buildRunnerArgs(agent, slug, prompt);
      const result = await runProcessWithControls({
        bin,
        args,
        cwd,
        env: childEnv,
        timeoutMs,
        maxOutputBytes,
        killGraceMs: this.killGraceMs,
        signal: controller.signal,
      });
      this.state.startedSessions.add(`${agent.name}:${slug}`);
      return result;
    } finally {
      this.allActiveRuns.delete(handle);
      if (commentId) {
        const bucket = this.activeRunsByComment.get(commentId);
        bucket?.delete(handle);
        if (bucket && bucket.size === 0) {
          this.activeRunsByComment.delete(commentId);
        }
      }
    }
  }

  private formatReply(agent: AgentEntryConfig, text: string): string {
    const trimmed = text.trim();
    const prefixed = trimmed.startsWith(`[@${agent.name}]`) ? trimmed : `[@${agent.name}] ${trimmed}`;
    return prefixed.length > 9_500 ? `${prefixed.slice(0, 9_500)}\n\n…(truncated)` : prefixed;
  }

  private async handleComment(
    agent: AgentEntryConfig,
    artifact: ArtifactSummary,
    comment: CommentRecord,
    allComments: CommentRecord[],
  ): Promise<void> {
    this.log('info', 'handling_comment', {
      agent: agent.name,
      slug: artifact.slug,
      commentId: comment.id,
      author: comment.author_email,
    });
    await this.addReaction(agent, artifact.slug, comment.id, '👀');

    try {
      const beforeAgentIds = new Set(
        allComments
          .filter((entry) => entry.author_via === 'agent' && entry.parent_id === comment.id)
          .map((entry) => entry.id),
      );
      const prompt = buildSafeCommentPrompt({
        agentName: agent.name,
        baseUrl: this.baseUrl,
        artifact,
        comment,
        thread: allComments,
        ownerEmail: this.ownerEmail,
        allowedAuthors: this.allowedAuthorsFor(agent),
      });
      const { stdout } = await this.runAgentPrompt(agent, artifact.slug, prompt, comment.id);
      await this.saveState();

      const refreshed = await this.apiJson<{ comments?: CommentRecord[] }>(
        `/api/v1/artifacts/${encodeURIComponent(artifact.slug)}/comments`,
        {},
        agent.name,
      );
      const afterComments = refreshed?.comments ?? [];
      const alreadyReplied = afterComments.some(
        (entry) =>
          entry.author_via === 'agent' && entry.parent_id === comment.id && !beforeAgentIds.has(entry.id),
      );
      if (!alreadyReplied && stdout) {
        await this.apiJson(
          `/api/v1/artifacts/${encodeURIComponent(artifact.slug)}/comments`,
          {
            method: 'POST',
            body: JSON.stringify({
              body: this.formatReply(agent, stdout),
              parent_id: comment.id,
              ...(comment.anchor ? { anchor: comment.anchor } : {}),
            }),
          },
          agent.name,
        );
        this.log('info', 'posted_fallback_reply', {
          agent: agent.name,
          slug: artifact.slug,
          parentId: comment.id,
        });
      }

      await this.addReaction(agent, artifact.slug, comment.id, '✅');
      await this.removeReaction(agent, artifact.slug, comment.id, '👀');
    } catch (error) {
      if (error instanceof AgentRunError && error.reason === 'cancelled') {
        await this.removeReaction(agent, artifact.slug, comment.id, '👀');
        this.log('info', 'run_cancelled', {
          agent: agent.name,
          slug: artifact.slug,
          commentId: comment.id,
        });
        return;
      }
      if (error instanceof AgentRunError && error.reason === 'timeout') {
        this.log('warn', 'run_timed_out', {
          agent: agent.name,
          slug: artifact.slug,
          commentId: comment.id,
          timeoutMs: agent.timeout_ms ?? DEFAULT_TIMEOUT_MS,
        });
      }
      await this.addReaction(agent, artifact.slug, comment.id, '❌');
      await this.removeReaction(agent, artifact.slug, comment.id, '👀');
      throw error;
    }
  }

  private async handleEditRequest(
    agent: AgentEntryConfig,
    artifact: ArtifactSummary,
    req: PendingEditRecord,
  ): Promise<void> {
    this.log('info', 'handling_edit_request', {
      agent: agent.name,
      slug: artifact.slug,
      requestId: req.id,
      author: req.created_by_email,
    });
    const prompt = buildSafeEditRequestPrompt({
      agentName: agent.name,
      baseUrl: this.baseUrl,
      artifact,
      req: {
        id: req.id,
        excerpt: req.excerpt,
        instruction: req.instruction,
        author_email: req.created_by_email,
      },
      ownerEmail: this.ownerEmail,
      allowedAuthors: this.allowedAuthorsFor(agent),
    });
    const { stdout } = await this.runAgentPrompt(agent, artifact.slug, prompt);
    await this.saveState();
    if (stdout) {
      await this.apiJson(
        `/api/v1/artifacts/${encodeURIComponent(artifact.slug)}/comments`,
        {
          method: 'POST',
          body: JSON.stringify({ body: this.formatReply(agent, stdout) }),
        },
        agent.name,
      );
    }
    this.log('info', 'edit_request_handled', {
      agent: agent.name,
      slug: artifact.slug,
      requestId: req.id,
    });
  }
}
