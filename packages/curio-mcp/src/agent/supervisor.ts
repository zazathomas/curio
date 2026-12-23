/**
 * Single-process multi-agent supervisor for Curio always-on agents.
 *
 * - Connects ONE user-scoped SSE stream (`GET /api/v1/agents/events?since=...`) with
 *   exponential-backoff reconnect, an idle watchdog (the server keeps alive every 25 s), and a
 *   single-request reconciliation sweep (`GET /api/v1/agents/inbox?since=...`) every 60 s.
 * - Runs every agent CLI through the shared `RunnerAdapter` layer (pi RPC, Claude stream-json,
 *   Codex `exec --json`, opencode, ACP) with per-artifact session continuity, session rotation,
 *   a live step feed (`POST /api/v1/agents/progress`) and a persisted run summary
 *   (`POST /api/v1/agents/run`).
 * - Serializes runs per artifact, caps concurrent runs globally, enforces per-agent
 *   `timeout_ms` / `max_output_bytes`, cancels on `🚫`, and records in-flight work in the state
 *   file so a restart re-drives interrupted requests instead of dropping them.
 */

import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { chmod, mkdir, open, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { hostname } from 'node:os';
import path from 'node:path';
import { credentialsDir } from '../credentials.js';
import {
  DEFAULT_MAX_AGENT_HOPS,
  DEFAULT_MAX_CONCURRENT_RUNS,
  DEFAULT_MAX_OUTPUT_BYTES,
  DEFAULT_MAX_THREAD_BYTES,
  DEFAULT_MAX_WARM_WORKERS,
  DEFAULT_RECONCILE_IDLE_MS,
  DEFAULT_RECONCILE_MS,
  DEFAULT_SESSION_MAX_AGE_MS,
  DEFAULT_SESSION_MAX_TOKENS,
  DEFAULT_SESSION_MAX_TURNS,
  DEFAULT_TIMEOUT_MS,
  DEFAULT_WORKER_IDLE_TTL_MS,
  parseAgentsConfig,
  type AgentEntryConfig,
  type AgentsConfig,
  type KeepAwakeMode,
} from './config.js';
import { PACKAGE_VERSION } from '../version.js';
import {
  appendBlockedToolsNotice,
  blockedToolsNotice,
  clampDetail,
  curioToolsFromBlocked,
  formatDuration,
  formatSafeRunError,
  STEP_DETAIL_MAX,
} from './run-events.js';
import {
  disposeWarmWorkers,
  getRunnerAdapter,
  RunnerAbortError,
  RunnerExitError,
  RunnerSpawnError,
  RunnerTimeoutError,
  type RunnerProgressEvent,
  type RunnerResult,
  type RunnerSessionState,
  type RunnerTokenUsage,
} from './runners.js';
import {
  boardCardIdOf,
  buildAgentSystemPrompt,
  buildChildEnv,
  buildSafeCommentPrompt,
  buildSafeEditRequestPrompt,
  buildThreadContext,
  prepareAgentWorktree,
} from './security.js';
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
  /** Lowercased `@handle` mentions in the comment body, letting the daemon skip unrelated artifacts. */
  mentioned_handles?: string[];
  /** A human asked to retry the failed/cancelled run on `comment_id`; the comment is re-dispatched. */
  retry?: boolean;
  ts: number;
}

export interface ArtifactSummary {
  id: string;
  slug: string;
  title: string;
  type: string;
  current_version: number;
  public: boolean;
  /** Client recorded on the current version, when the server exposes it. */
  version_client?: string | null | undefined;
  /** Creation timestamp of the current version, when the server exposes it. */
  version_created_at?: number | null | undefined;
}

export interface CommentRecord {
  id: string;
  author_email: string | null;
  author_via: string;
  agent_name?: string | null;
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
    readonly reason: AgentRunAbortReason | 'exit_nonzero' | 'spawn_error' | 'no_change',
    message: string,
    readonly exitCode?: number | null,
    readonly stdout?: string,
    readonly stderr?: string,
    /** `AbortSignal.reason` when `reason === 'cancelled'` (e.g. `supervisor_stopping`). */
    readonly abortReason?: string | undefined,
  ) {
    super(message);
    this.name = 'AgentRunError';
  }
}

/** HTTP failure from the Curio API with the status preserved for policy decisions (409, 429, ...). */
export class CurioApiError extends Error {
  constructor(
    readonly status: number,
    readonly method: string,
    readonly path: string,
    readonly bodySnippet: string,
    readonly retryAfterMs: number | null = null,
  ) {
    super(`${method} ${path} failed (${status}): ${bodySnippet}`);
    this.name = 'CurioApiError';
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

/** A plain object from untrusted JSON, or `null` for anything else. */
function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

const GENERIC_MENTION = /(^|[\s(])@(agent|pi)(?=$|[^a-zA-Z0-9._@-])/i;
const ANY_MENTION = /(?:^|[\s(])@([a-zA-Z0-9._-]+(?:@[a-zA-Z0-9._-]+)?)/g;
const AGENT_PREFIX = /^\[@([a-zA-Z0-9._-]+)\]/;
const API_TIMEOUT_MS = 15_000;
/** Fallback idle watchdog when talking to an older server that does not advertise `keepalive_ms`. */
const SSE_IDLE_TIMEOUT_MS = 80_000;
/** Default server lease TTL used to format actionable 409 conflict hints. */
const AGENT_LEASE_TTL_MS = 120_000;
/** Consecutive `409 handle_in_use` heartbeats before the supervisor gives the handle up. */
const LEASE_LOST_THRESHOLD = 3;
/** In-flight entries older than this are not re-driven after a restart. */
const INFLIGHT_RECOVERY_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const PROGRESS_BACKLOG_MAX = 25;
/** Artifact summaries are reused for this long, so a burst of events costs one artifact GET. */
const ARTIFACT_CACHE_TTL_MS = 15_000;
const ARTIFACT_CACHE_MAX_ENTRIES = 64;
/** Bursty `working` progress frames are coalesced into at most one frame per comment per window. */
const WORKING_PROGRESS_WINDOW_MS = 400;
/** Rotated session files (`*.g<N>.jsonl`, never the active generation) older than this are pruned. */
const ROTATED_SESSION_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
/** An `'active'` keep-awake inhibitor stays on this long after the last run finishes. */
const KEEP_AWAKE_IDLE_GRACE_MS = 5_000;
/** Batch heartbeat endpoint; older servers answer 400/404 and receive per-agent heartbeats instead. */
export const AGENT_HEARTBEAT_BATCH_PATH = '/api/v1/agents/heartbeat';
/** `agentHeartbeatBatchSchema` caps one batch at 64 agents. */
const AGENT_HEARTBEAT_BATCH_MAX = 64;
/** Below this, an explicit `reconcileMs` / `poll_ms` is honoured as the healthy-stream interval too (tests, fast polling). */
const EXPLICIT_RECONCILE_FAST_MS = 60_000;

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function deriveSseIdleTimeoutMs(keepaliveMs: number): number {
  return Math.min(120_000, Math.max(20_000, Math.round(keepaliveMs * 3 + 5_000)));
}

function parseLeaseRetryHint(bodySnippet: string): string {
  try {
    const parsed = JSON.parse(bodySnippet) as { last_seen_at?: unknown };
    if (typeof parsed.last_seen_at === 'number' && Number.isFinite(parsed.last_seen_at)) {
      const remainingSec = Math.ceil((parsed.last_seen_at + AGENT_LEASE_TTL_MS - Date.now()) / 1000);
      if (remainingSec > 0 && remainingSec <= 180) {
        return ` (if the prior daemon exited uncleanly, its lease expires in ~${remainingSec}s)`;
      }
    }
  } catch {
    // Non-JSON or truncated error body; omit timing hint.
  }
  return '';
}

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
 * Spawn a CLI in its own process group (`detached: true` on POSIX) with hard `timeoutMs`,
 * bounded `maxOutputBytes`, and `SIGTERM -> killGraceMs -> SIGKILL` group teardown.
 * Kept as a general-purpose primitive; agent runs go through `RunnerAdapter`s.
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

/**
 * Which agent handle authored an agent comment: an explicit `[@handle]` prefix wins, then the
 * server-recorded `agent_name` when it is a known handle (older comments carry the generic MCP
 * client name such as `pi`, which must not be mistaken for a handle).
 */
export function agentHandleOfComment(comment: CommentRecord, knownHandles: ReadonlySet<string>): string | null {
  const prefixMatch = AGENT_PREFIX.exec((comment.body ?? '').trim());
  if (prefixMatch?.[1]) return prefixMatch[1].toLowerCase();
  const recorded = comment.agent_name?.trim().toLowerCase();
  if (recorded && knownHandles.has(recorded)) return recorded;
  return null;
}

/**
 * Decide whether `agent` should answer `comment`.
 *
 * `knownHandles` is every agent handle registered for this user (lower-cased) plus the handles in
 * this config. Only a mention of one of those counts as "addressed to another agent"; mentions of
 * humans (`cc @bob`) never suppress a generic `@agent` or thread auto-reply.
 */
/** True when `body` explicitly @mentions `handle` (case-insensitive, whole handle). */
export function mentionsHandle(body: string, handle: string): boolean {
  return new RegExp(`(^|[\\s(])@${escapeRegex(handle)}(?=$|[^a-zA-Z0-9._@-])`, 'i').test(body);
}

/**
 * Work-unit key for serialization and sessions: a Task Board card gets its own lane
 * (`slug#card:<id>`) so several agents can work different cards of one board in parallel and
 * never share context across cards; everything else is keyed by artifact.
 */
export function workKeyFor(slug: string, comment?: Pick<CommentRecord, 'anchor'> | null): string {
  const cardId = comment ? boardCardIdOf(comment) : null;
  return cardId ? `${slug}#card:${cardId}` : slug;
}

/**
 * Agent-authored comments on the same card (or, off-board, in the same root thread) since the
 * most recent human comment. This is the hand-off hop count the budget applies to.
 */
export function agentHopsSinceHuman(trigger: CommentRecord, comments: CommentRecord[]): number {
  const byId = new Map(comments.map((comment) => [comment.id, comment]));
  const rootOf = (comment: CommentRecord): string => {
    let cursor = comment;
    const seen = new Set<string>([cursor.id]);
    for (let depth = 0; depth < 64 && cursor.parent_id; depth += 1) {
      const parent = byId.get(cursor.parent_id);
      if (!parent || seen.has(parent.id)) break;
      seen.add(parent.id);
      cursor = parent;
    }
    return cursor.id;
  };
  const cardId = boardCardIdOf(trigger);
  const root = cardId ? null : rootOf(trigger);
  const scope = comments
    .filter((comment) => (cardId ? boardCardIdOf(comment) === cardId : rootOf(comment) === root))
    .sort((a, b) => (a.created_at ?? 0) - (b.created_at ?? 0));
  let hops = 0;
  for (const comment of scope) {
    if ((comment.created_at ?? 0) > (trigger.created_at ?? 0)) break;
    if (comment.author_via === 'agent') hops += 1;
    else hops = 0;
  }
  return hops;
}

export function shouldAgentHandleComment(
  agent: AgentEntryConfig,
  comment: CommentRecord,
  commentsById: Map<string, CommentRecord>,
  knownHandles: ReadonlySet<string> = new Set(),
): boolean {
  const body = comment.body ?? '';
  if (comment.author_via === 'agent') {
    // Hand-off: an agent only wakes another agent by naming it, and never itself.
    const author = agentHandleOfComment(comment, knownHandles);
    if (author === agent.name.toLowerCase()) return false;
    return mentionsHandle(body, agent.name);
  }
  if (mentionsHandle(body, agent.name)) return true;

  const catchAll = agent.catch_all === true;
  const selfLower = agent.name.toLowerCase();
  const otherAgentMentioned = extractMentions(body).some((mention) => {
    if (mention === selfLower) return false;
    // `@pi` is a legacy way to reach the catch-all agent, unless an agent is really called pi.
    if (mention === 'agent' || (mention === 'pi' && !knownHandles.has('pi'))) return !catchAll;
    return knownHandles.has(mention);
  });
  if (otherAgentMentioned) return false;

  if (comment.parent_id) {
    const parent = commentsById.get(comment.parent_id);
    if (parent && parent.author_via === 'agent') {
      const parentHandle = agentHandleOfComment(parent, knownHandles);
      if (parentHandle) return parentHandle === selfLower;
      if (catchAll) return true;
    }
  }

  if (!catchAll) return false;
  return comment.sent_to_agent === true || GENERIC_MENTION.test(body);
}

export interface SessionEntry {
  /** Runner session id (pi: session file path; claude: UUID; codex: thread id; opencode: session id). */
  id: string;
  /** Bumped on rotation so pi/claude derive a fresh session file / UUID. */
  generation: number;
  turns: number;
  startedAt: number;
  /** `created_at` of the last triggering comment handled in this session (delta thread context). */
  lastHandledAt: number;
  /** Artifact version the agent was last told about, so an unchanged artifact is not re-described. */
  lastVersion?: number | undefined;
  /** Estimated tokens in the session context after its last turn (drives token-aware rotation). */
  contextTokens?: number | undefined;
}

export interface InflightEntry {
  kind: 'comment' | 'edit';
  agent: string;
  slug: string;
  id: string;
  startedAt: number;
}

interface PersistedSupervisorState {
  initialized: boolean;
  lastCursor: number;
  lastEventId: string | null;
  seenComments: Set<string>;
  seenRequests: Set<string>;
  /** Edit request ids whose failure notice was already posted (never duplicated across restarts). */
  notifiedEditFailures: Set<string>;
  inflight: Map<string, InflightEntry>;
  /** Oldest `ts` of an inbox event whose handling failed; reconcile re-reads from here. */
  retryFloor: number | null;
  /** Hostname that minted `instanceIds`; copied state dirs on another host mint fresh leases. */
  instanceHost: string | null;
  /** Per-agent `instance_id` reused across restarts on the same host + stateDir. */
  instanceIds: Record<string, string>;
  agents: Record<string, { sessions: Record<string, SessionEntry> }>;
}

interface PersistedStateFile {
  version?: number;
  initialized?: boolean;
  lastCursor?: number;
  lastEventId?: string | null;
  seenComments?: string[];
  seenRequests?: string[];
  notifiedEditFailures?: string[];
  startedSessions?: string[];
  inflight?: InflightEntry[];
  retryFloor?: number | null;
  instanceHost?: string | null;
  instanceIds?: Record<string, string>;
  agents?: Record<string, { sessions?: Record<string, Partial<SessionEntry>> }>;
}

interface ActiveRunHandle {
  agentName: string;
  slug: string;
  controller: AbortController;
}

interface RunOutcome {
  status: 'done' | 'error' | 'cancelled';
  error: string | null;
  startedAt: number;
  endedAt: number;
  durationMs: number;
  stepCount: number;
  /** Token telemetry reported by the runner for a completed run, when available. */
  usage?: RunnerTokenUsage | undefined;
}

/** Cached `GET /api/v1/artifacts/:slug` result: the summary plus the current content it was fetched with. */
interface CachedArtifact {
  summary: ArtifactSummary;
  /** Current version content (`null` when the server omitted it). */
  content: string | null;
  fetchedAt: number;
}

/** A `working` frame waiting for the end of its coalescing window (latest detail wins). */
interface PendingWorkingFrame {
  agent: AgentEntryConfig;
  slug: string;
  detail: string | null;
}

interface WorkingProgressState {
  timer: ReturnType<typeof setTimeout> | null;
  pending: PendingWorkingFrame | null;
  lastSentAt: number;
}

/** One agent's entry in a batch heartbeat response (per-agent status; `status` 409 marks a lease conflict). */
interface BatchHeartbeatAgentResult {
  name?: string;
  handle?: string;
  status?: number;
  ok?: boolean;
  error?: string | { code?: string; message?: string };
  last_seen_at?: number;
}

function inflightKey(entry: Pick<InflightEntry, 'kind' | 'agent' | 'id'>): string {
  return `${entry.kind}:${entry.agent}:${entry.id}`;
}

export interface AgentSupervisorOptions {
  config: AgentsConfig;
  tokenProvider: TokenProvider;
  fetchFn?: FetchLike | undefined;
  stateDir?: string | undefined;
  reconcileMs?: number | undefined;
  heartbeatMs?: number | undefined;
  /** Accepted for backwards compatibility; runner adapters own their SIGTERM -> SIGKILL grace. */
  killGraceMs?: number | undefined;
  reconnectBaseMs?: number | undefined;
  reconnectMaxMs?: number | undefined;
  sseIdleTimeoutMs?: number | undefined;
  apiTimeoutMs?: number | undefined;
  keepAwake?: boolean | undefined;
  replayExisting?: boolean | undefined;
  /** Override host identity used to bind persisted lease ids to this machine (tests). */
  hostId?: string | undefined;
  onLog?: ((entry: SupervisorLogEntry) => void) | undefined;
}

export class AgentSupervisor {
  /** Current configuration; replaced atomically by `reloadConfig()`. */
  private config: AgentsConfig;
  private readonly tokenProvider: TokenProvider;
  private readonly fetchFn: FetchLike;
  private readonly stateDir: string;
  private readonly stateFile: string;
  private readonly stateLockFile: string;
  private readonly hostId: string;
  private readonly lockToken: string = randomUUID();
  /** Reconcile interval while the SSE stream is down or an event failed (the legacy `poll_ms`). */
  private readonly reconcileMs: number;
  /** Reconcile interval while the SSE stream is healthy and nothing failed. */
  private readonly reconcileIdleMs: number;
  private readonly heartbeatMs: number;
  private readonly reconnectBaseMs: number;
  private readonly reconnectMaxMs: number;
  private readonly explicitSseIdleTimeout: boolean;
  private activeSseIdleTimeoutMs: number;
  private serverKeepaliveMs: number | null = null;
  private readonly apiTimeoutMs: number;
  /** `true`: inhibit sleep for the daemon lifetime; `'active'`: only while runs are in flight; `false`: never. */
  private readonly keepAwakeMode: KeepAwakeMode;
  private readonly replayExisting: boolean;
  private maxConcurrentRuns: number;
  private maxAgentHops: number;
  private readonly onLog: (entry: SupervisorLogEntry) => void;

  private readonly instanceIds = new Map<string, string>();
  private stateLockHeld = false;
  private readonly artifactQueues = new Map<string, Promise<void>>();
  private readonly activeRunsByComment = new Map<string, Set<ActiveRunHandle>>();
  private readonly allActiveRuns = new Set<ActiveRunHandle>();
  private readonly cancelledComments = new Set<string>();
  private readonly progressChains = new Map<string, { chain: Promise<void>; backlog: number }>();
  private readonly workingFrames = new Map<string, WorkingProgressState>();
  private readonly inspecting = new Map<string, Promise<void>>();
  private readonly pendingInspect = new Map<string, Set<string> | 'all'>();
  private readonly leaseConflicts = new Map<string, number>();
  /** Resolved working directory per agent (the worktree path when `worktree: true`). */
  private readonly agentCwd = new Map<string, string>();
  private readonly pausedAgents = new Set<string>();
  private readonly outstandingEvents = new Map<string, number>();
  private readonly slotWaiters: Array<() => void> = [];
  /** Handles registered on the server (lower-cased), unioned with the config's agent names. */
  private serverKnownHandles = new Set<string>();
  private knownHandles = new Set<string>();
  /** Short-lived artifact summaries (and the content they were fetched with), keyed by slug. */
  private readonly artifactCache = new Map<string, CachedArtifact>();
  private settledMax: { ts: number; id: string | null } | null = null;
  private runningSlots = 0;
  /** True once the SSE stream is connected (`ready` seen) and false again on every disconnect. */
  private sseHealthy = false;
  /** Successful SSE connections of this process; the first `ready` of a boot never triggers a reconcile. */
  private sseConnections = 0;
  /** An older server without the batch heartbeat endpoint; per-agent heartbeats are used instead. */
  private heartbeatBatchUnsupported = false;
  /** An older server whose strict heartbeat schema rejects presence metadata; it is omitted from then on. */
  private heartbeatMetadataUnsupported = false;
  private reconcileInFlight: Promise<void> | null = null;
  private reconcileRerunRequested = false;
  private keepAwakeUnsupported = false;
  private keepAwakeIdleTimer: ReturnType<typeof setTimeout> | null = null;

  private state: PersistedSupervisorState = this.freshState();

  private ownerEmail = '';
  private baseUrl = '';
  private stopped = false;
  private started = false;
  private sseAbort: AbortController | null = null;
  private backoffAbort: (() => void) | null = null;
  private stateSaveQueue: Promise<void> = Promise.resolve();
  private sseLoopPromise: Promise<void> | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private reconcileTimer: ReturnType<typeof setTimeout> | null = null;
  private stopKeepAwake: (() => void) | null = null;
  private exitResolve: ((code: number) => void) | null = null;
  private readonly exitPromise: Promise<number>;
  private fatalError: Error | null = null;

  constructor(options: AgentSupervisorOptions) {
    this.config = options.config;
    this.tokenProvider = options.tokenProvider;
    this.fetchFn = options.fetchFn ?? fetch;
    this.stateDir = path.resolve(
      options.stateDir ?? options.config.state_dir ?? path.join(credentialsDir(), 'agent-state'),
    );
    this.stateFile = path.join(this.stateDir, 'supervisor-state.json');
    this.stateLockFile = path.join(this.stateDir, 'supervisor.lock');
    this.hostId = (options.hostId ?? hostname()).trim() || 'localhost';
    this.reconcileMs = options.reconcileMs ?? options.config.poll_ms ?? DEFAULT_RECONCILE_MS;
    const explicitlyFastReconcile =
      (options.reconcileMs !== undefined || options.config.poll_ms !== undefined) &&
      this.reconcileMs < EXPLICIT_RECONCILE_FAST_MS;
    this.reconcileIdleMs = explicitlyFastReconcile
      ? this.reconcileMs
      : (options.config.reconcile_idle_ms ?? DEFAULT_RECONCILE_IDLE_MS);
    this.heartbeatMs = options.heartbeatMs ?? 45_000;
    this.reconnectBaseMs = options.reconnectBaseMs ?? 1_000;
    this.reconnectMaxMs = options.reconnectMaxMs ?? 30_000;
    this.explicitSseIdleTimeout = options.sseIdleTimeoutMs !== undefined;
    this.activeSseIdleTimeoutMs = options.sseIdleTimeoutMs ?? SSE_IDLE_TIMEOUT_MS;
    this.apiTimeoutMs = options.apiTimeoutMs ?? API_TIMEOUT_MS;
    const keepAwake = options.keepAwake !== undefined ? options.keepAwake : (options.config.keep_awake ?? true);
    this.keepAwakeMode = keepAwake === 'active' ? 'active' : keepAwake === true;
    this.replayExisting = options.replayExisting ?? process.env.CURIO_DAEMON_REPLAY === '1';
    this.maxConcurrentRuns = options.config.max_concurrent_runs ?? DEFAULT_MAX_CONCURRENT_RUNS;
    this.maxAgentHops = options.config.max_agent_hops ?? DEFAULT_MAX_AGENT_HOPS;
    this.onLog =
      options.onLog ??
      ((entry) => {
        const line = `${JSON.stringify(entry)}\n`;
        if (entry.level === 'error') process.stderr.write(line);
        else process.stdout.write(line);
      });
    this.exitPromise = new Promise<number>((resolve) => {
      this.exitResolve = resolve;
    });

    for (const agent of this.config.agents) {
      this.instanceIds.set(agent.name, randomUUID());
      this.knownHandles.add(agent.name.toLowerCase());
    }
  }

  /**
   * Apply a new `agents.json` live: retained agents keep their persisted `instance_id` (so their
   * lease is never lost), removed agents release their heartbeat, added agents are registered and
   * heartbeated, and worktrees/working directories are re-resolved. Runs in flight are never killed.
   */
  async reloadConfig(nextConfig: AgentsConfig): Promise<void> {
    const validated = parseAgentsConfig(nextConfig);
    const previous = this.config;
    const retained = (agent: AgentEntryConfig): boolean => previous.agents.some((entry) => entry.name === agent.name);
    const added = validated.agents.filter((agent) => !retained(agent));
    const removed = previous.agents.filter((agent) => !validated.agents.some((entry) => entry.name === agent.name));

    this.config = validated;
    this.maxConcurrentRuns = validated.max_concurrent_runs ?? DEFAULT_MAX_CONCURRENT_RUNS;
    this.maxAgentHops = validated.max_agent_hops ?? DEFAULT_MAX_AGENT_HOPS;
    for (const agent of added) {
      const persisted = this.state.instanceIds[agent.name] ?? this.instanceIds.get(agent.name) ?? randomUUID();
      this.instanceIds.set(agent.name, persisted);
      this.state.instanceIds[agent.name] = persisted;
    }
    // Idle warm workers belong to the previous binary/cwd configuration; in-flight runs keep theirs.
    disposeWarmWorkers();

    if (!this.started) {
      this.rebuildKnownHandles();
      return;
    }

    await Promise.all(
      removed.map((agent) => {
        const instanceId = this.instanceIds.get(agent.name) ?? '';
        this.instanceIds.delete(agent.name);
        delete this.state.instanceIds[agent.name];
        this.leaseConflicts.delete(agent.name);
        this.pausedAgents.delete(agent.name);
        this.agentCwd.delete(agent.name);
        return this.apiJson(
          `/api/v1/agents/${encodeURIComponent(agent.name)}?instance_id=${encodeURIComponent(instanceId)}`,
          { method: 'DELETE' },
          agent.name,
          { timeoutMs: 5_000 },
        ).catch(() => undefined);
      }),
    );
    this.rebuildKnownHandles();
    for (const agent of added) await mkdir(this.sessionsDirFor(agent), { recursive: true });
    await this.prepareWorktrees();
    if (this.stopped) return;
    await this.sendHeartbeats(false);
    await this.saveState();
    this.log('info', 'config_reloaded', {
      agents: validated.agents.map((agent) => agent.name),
      added: added.map((agent) => agent.name),
      removed: removed.map((agent) => agent.name),
    });
  }

  /** `knownHandles` = every configured agent name plus every handle the server last listed. */
  private rebuildKnownHandles(): void {
    const next = new Set<string>(this.config.agents.map((agent) => agent.name.toLowerCase()));
    for (const handle of this.serverKnownHandles) next.add(handle);
    this.knownHandles = next;
  }

  /** Resolves with an exit code once `stop()` completes (0) or a fatal condition stopped the supervisor (1). */
  waitForExit(): Promise<number> {
    return this.exitPromise;
  }

  private freshState(): PersistedSupervisorState {
    return {
      initialized: false,
      lastCursor: Date.now(),
      lastEventId: null,
      seenComments: new Set(),
      seenRequests: new Set(),
      notifiedEditFailures: new Set(),
      inflight: new Map(),
      retryFloor: null,
      instanceHost: null,
      instanceIds: {},
      agents: {},
    };
  }

  private log(level: 'info' | 'warn' | 'error', msg: string, extra: Record<string, unknown> = {}): void {
    this.onLog({ ts: new Date().toISOString(), level, msg, ...extra });
  }

  /* ------------------------------------------------------------------ */
  /*  HTTP helpers                                                        */
  /* ------------------------------------------------------------------ */

  private async apiRequest(
    reqPath: string,
    init: RequestInit = {},
    options: { clientName?: string | undefined; timeoutMs?: number | undefined; retries?: number | undefined } = {},
  ): Promise<{ status: number; headers: Headers; text: string }> {
    const method = (init.method ?? 'GET').toUpperCase();
    const retries = options.retries ?? (method === 'GET' ? 1 : 0);
    let attempt = 0;
    for (;;) {
      const headers = new Headers(init.headers ?? {});
      headers.set('accept', 'application/json');
      if (options.clientName) headers.set('x-curio-client', options.clientName);
      if (init.body && !headers.has('content-type')) headers.set('content-type', 'application/json');
      const timeoutMs = options.timeoutMs ?? this.apiTimeoutMs;
      const timeoutSignal = AbortSignal.timeout(timeoutMs);
      const signal = init.signal ? AbortSignal.any([init.signal, timeoutSignal]) : timeoutSignal;
      try {
        const res = await authorizedFetch(this.tokenProvider, reqPath, { ...init, headers, signal }, this.fetchFn);
        const text = await res.text();
        if (res.ok) return { status: res.status, headers: res.headers, text };
        const retryAfterHeader = res.headers.get('retry-after');
        const retryAfterMs = retryAfterHeader && Number.isFinite(Number(retryAfterHeader)) ? Number(retryAfterHeader) * 1000 : null;
        const error = new CurioApiError(res.status, method, reqPath, text.slice(0, 200), retryAfterMs);
        const retryable = res.status === 429 || res.status >= 500;
        if (!retryable || attempt >= retries || this.stopped) throw error;
        await this.sleep(Math.min(retryAfterMs ?? 1_000 * 2 ** attempt, 5_000));
      } catch (error) {
        if (error instanceof CurioApiError) throw error;
        if (init.signal?.aborted || this.stopped || attempt >= retries) throw error;
        await this.sleep(Math.min(500 * 2 ** attempt, 5_000));
      }
      attempt += 1;
    }
  }

  private async apiJson<T>(
    reqPath: string,
    init: RequestInit = {},
    clientName?: string,
    options: { retries?: number | undefined; timeoutMs?: number | undefined } = {},
  ): Promise<T> {
    const res = await this.apiRequest(reqPath, init, { clientName, ...options });
    try {
      return (res.text ? JSON.parse(res.text) : null) as T;
    } catch {
      return null as T;
    }
  }

  /** Short retry back-off; deliberately keeps the event loop alive (an unref'd timer would let the process exit mid-retry). */
  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      setTimeout(resolve, ms);
    });
  }

  /* ------------------------------------------------------------------ */
  /*  State persistence                                                   */
  /* ------------------------------------------------------------------ */

  private async loadState(): Promise<void> {
    try {
      const raw = await readFile(this.stateFile, 'utf8');
      const parsed = JSON.parse(raw) as PersistedStateFile;
      const next = this.freshState();
      next.initialized = Boolean(parsed.initialized);
      next.lastCursor =
        typeof parsed.lastCursor === 'number' && Number.isFinite(parsed.lastCursor) ? parsed.lastCursor : Date.now();
      next.lastEventId = typeof parsed.lastEventId === 'string' ? parsed.lastEventId : null;
      next.seenComments = new Set(Array.isArray(parsed.seenComments) ? parsed.seenComments : []);
      next.seenRequests = new Set(Array.isArray(parsed.seenRequests) ? parsed.seenRequests : []);
      next.notifiedEditFailures = new Set(
        Array.isArray(parsed.notifiedEditFailures)
          ? parsed.notifiedEditFailures.filter((value): value is string => typeof value === 'string')
          : [],
      );
      next.retryFloor =
        typeof parsed.retryFloor === 'number' && Number.isFinite(parsed.retryFloor) ? parsed.retryFloor : null;
      if (parsed.instanceHost === this.hostId && parsed.instanceIds && typeof parsed.instanceIds === 'object') {
        next.instanceHost = this.hostId;
        for (const [name, id] of Object.entries(parsed.instanceIds)) {
          if (typeof id === 'string' && id.trim().length > 0 && id.trim().length <= 128) {
            next.instanceIds[name] = id.trim();
          }
        }
      }
      for (const entry of Array.isArray(parsed.inflight) ? parsed.inflight : []) {
        if (
          entry &&
          (entry.kind === 'comment' || entry.kind === 'edit') &&
          typeof entry.agent === 'string' &&
          typeof entry.slug === 'string' &&
          typeof entry.id === 'string'
        ) {
          next.inflight.set(inflightKey(entry), {
            kind: entry.kind,
            agent: entry.agent,
            slug: entry.slug,
            id: entry.id,
            startedAt: typeof entry.startedAt === 'number' ? entry.startedAt : 0,
          });
        }
      }
      if (parsed.agents && typeof parsed.agents === 'object') {
        for (const [name, agentState] of Object.entries(parsed.agents)) {
          const sessions: Record<string, SessionEntry> = {};
          for (const [slug, session] of Object.entries(agentState?.sessions ?? {})) {
            if (!session || typeof session.id !== 'string') continue;
            sessions[slug] = {
              id: session.id,
              generation: typeof session.generation === 'number' ? session.generation : 0,
              turns: typeof session.turns === 'number' ? session.turns : 1,
              startedAt: typeof session.startedAt === 'number' ? session.startedAt : Date.now(),
              lastHandledAt: typeof session.lastHandledAt === 'number' ? session.lastHandledAt : 0,
              ...(typeof session.lastVersion === 'number' && Number.isFinite(session.lastVersion)
                ? { lastVersion: session.lastVersion }
                : {}),
              ...(typeof session.contextTokens === 'number' && Number.isFinite(session.contextTokens)
                ? { contextTokens: Math.max(0, Math.trunc(session.contextTokens)) }
                : {}),
            };
          }
          next.agents[name] = { sessions };
        }
      }
      // v1 migration: `startedSessions` ("agent:slug") -> per-agent session entries.
      for (const key of Array.isArray(parsed.startedSessions) ? parsed.startedSessions : []) {
        const colon = key.indexOf(':');
        if (colon <= 0) continue;
        const agentName = key.slice(0, colon);
        const slug = key.slice(colon + 1);
        const agent = this.config.agents.find((entry) => entry.name === agentName);
        if (!agent) continue;
        const bucket = (next.agents[agentName] ??= { sessions: {} });
        if (bucket.sessions[slug]) continue;
        const id =
          agent.runner === 'pi'
            ? path.join(this.sessionsDirFor(agent), `${slug}.jsonl`)
            : agent.runner === 'claude'
              ? sessionUuidFor(agentName, slug)
              : '';
        if (!id) continue;
        bucket.sessions[slug] = { id, generation: 0, turns: 1, startedAt: Date.now(), lastHandledAt: 0 };
      }
      this.state = next;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        this.log('warn', 'state_load_failed', {
          file: this.stateFile,
          message: error instanceof Error ? error.message : String(error),
        });
      }
      this.state = this.freshState();
    }
    this.state.instanceHost = this.hostId;
    for (const agent of this.config.agents) {
      const persisted = this.state.instanceIds[agent.name];
      if (persisted) {
        this.instanceIds.set(agent.name, persisted);
      } else {
        const fresh = this.instanceIds.get(agent.name) ?? randomUUID();
        this.instanceIds.set(agent.name, fresh);
        this.state.instanceIds[agent.name] = fresh;
      }
    }
  }

  /**
   * Exclusive local lock on `stateDir` so at most one live supervisor uses a state directory,
   * session files, worktrees, and persisted lease `instance_id`s at once. Stale lockfiles left
   * behind by a crashed or SIGKILLed process are reclaimed once the recorded PID is dead.
   */
  private async acquireStateLock(): Promise<void> {
    await mkdir(this.stateDir, { recursive: true, mode: 0o700 });
    const payload = `${JSON.stringify({ pid: process.pid, host: this.hostId, token: this.lockToken, startedAt: Date.now() })}\n`;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      try {
        const handle = await open(this.stateLockFile, 'wx', 0o600);
        try {
          await handle.writeFile(payload, 'utf8');
        } finally {
          await handle.close();
        }
        this.stateLockHeld = true;
        return;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        let existing: { pid?: unknown; host?: unknown } | null;
        try {
          existing = JSON.parse(await readFile(this.stateLockFile, 'utf8')) as { pid?: unknown; host?: unknown };
        } catch {
          existing = null;
        }
        const existingPid = typeof existing?.pid === 'number' ? existing.pid : null;
        const existingHost = typeof existing?.host === 'string' ? existing.host : null;
        if (existingHost === this.hostId && existingPid !== null && isPidAlive(existingPid)) {
          throw new Error(
            `Another Curio agent daemon (pid ${existingPid}) is already running for state directory "${this.stateDir}". Stop the existing daemon or configure a separate state_dir.`,
            { cause: error },
          );
        }
        if (existingHost && existingHost !== this.hostId) {
          const info = await stat(this.stateLockFile).catch(() => null);
          if (info && Date.now() - info.mtimeMs < AGENT_LEASE_TTL_MS) {
            throw new Error(
              `State directory "${this.stateDir}" is locked by host "${existingHost}". Use a separate state_dir per machine.`,
              { cause: error },
            );
          }
        }
        await rm(this.stateLockFile, { force: true }).catch(() => undefined);
      }
    }
    throw new Error(`Could not acquire state directory lock at ${this.stateLockFile}.`);
  }

  private async releaseStateLock(): Promise<void> {
    if (!this.stateLockHeld) return;
    this.stateLockHeld = false;
    try {
      const raw = await readFile(this.stateLockFile, 'utf8');
      const parsed = JSON.parse(raw) as { token?: unknown };
      if (parsed.token !== this.lockToken) return;
    } catch {
      return;
    }
    await rm(this.stateLockFile, { force: true }).catch(() => undefined);
  }

  private async saveState(): Promise<void> {
    const agents: PersistedStateFile['agents'] = {};
    for (const [name, agentState] of Object.entries(this.state.agents)) {
      agents[name] = { sessions: agentState.sessions };
    }
    const payload = `${JSON.stringify(
      {
        version: 2,
        initialized: this.state.initialized,
        lastCursor: this.state.lastCursor,
        lastEventId: this.state.lastEventId,
        seenComments: [...this.state.seenComments].slice(-5_000),
        seenRequests: [...this.state.seenRequests].slice(-2_000),
        notifiedEditFailures: [...this.state.notifiedEditFailures].slice(-2_000),
        inflight: [...this.state.inflight.values()],
        retryFloor: this.state.retryFloor,
        instanceHost: this.state.instanceHost,
        instanceIds: this.state.instanceIds,
        agents,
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

  /** Working directory an agent runs in: its own git worktree when configured, else `cwd`. */
  private cwdFor(agent: AgentEntryConfig): string {
    return this.agentCwd.get(agent.name) ?? path.resolve(agent.cwd ?? process.cwd());
  }

  /**
   * Materialize `worktree: true` agents as `git worktree`s of their `cwd` repository so agents
   * that edit code never share a working tree. Existing registered worktrees are reused.
   */
  private async prepareWorktrees(): Promise<void> {
    for (const agent of this.config.agents) {
      const repoDir = path.resolve(agent.cwd ?? process.cwd());
      if (agent.worktree !== true) {
        this.agentCwd.set(agent.name, repoDir);
        continue;
      }
      const handle = await prepareAgentWorktree({
        repoDir,
        agentName: agent.name,
        baseDir: agent.worktree_dir ?? path.join(this.stateDir, 'worktrees'),
        ref: agent.worktree_ref,
      });
      this.agentCwd.set(agent.name, handle.worktreePath);
      this.log('info', handle.created ? 'worktree_created' : 'worktree_reused', {
        agent: agent.name,
        repo: repoDir,
        worktree: handle.worktreePath,
        branch: handle.branch,
      });
    }
  }

  private sessionsDirFor(agent: AgentEntryConfig): string {
    return path.join(this.stateDir, agent.name, 'sessions');
  }

  private agentState(agent: AgentEntryConfig): { sessions: Record<string, SessionEntry> } {
    return (this.state.agents[agent.name] ??= { sessions: {} });
  }

  private allowedAuthorsFor(agent: AgentEntryConfig): Set<string> {
    if (agent.allowed_authors && agent.allowed_authors.length > 0) {
      return new Set(agent.allowed_authors.map((entry) => entry.trim().toLowerCase()).filter(Boolean));
    }
    return new Set(this.ownerEmail ? [this.ownerEmail] : []);
  }

  private anyAgentAllows(email: string | null | undefined): boolean {
    const normalized = (email ?? '').trim().toLowerCase();
    if (!normalized) return false;
    return this.config.agents.some((agent) => this.allowedAuthorsFor(agent).has(normalized));
  }

  /* ------------------------------------------------------------------ */
  /*  Heartbeats & handle registry                                        */
  /* ------------------------------------------------------------------ */

  /** Number of runs currently in flight for `agentName` (presence metadata). */
  private activeRunCount(agentName: string): number {
    let count = 0;
    for (const run of this.allActiveRuns) {
      if (run.agentName === agentName) count += 1;
    }
    return count;
  }

  /**
   * Heartbeat body for one agent. Older servers validate the heartbeat with a strict schema, so
   * the optional presence metadata (`model`, `host`, `active_runs`, `daemon_version`) is dropped
   * for the rest of the process lifetime once a server rejects it with `400`.
   */
  private heartbeatPayload(agent: AgentEntryConfig): Record<string, unknown> {
    const payload: Record<string, unknown> = {
      name: agent.name,
      runner: agent.runner,
      ...(agent.system ? { description: agent.system.slice(0, 160) } : {}),
      catch_all: agent.catch_all === true,
      instance_id: this.instanceIds.get(agent.name) ?? randomUUID(),
    };
    if (this.heartbeatMetadataUnsupported) return payload;
    return {
      ...payload,
      ...(agent.model ? { model: agent.model.slice(0, 128) } : {}),
      host: this.hostId.slice(0, 128),
      active_runs: this.activeRunCount(agent.name),
      ...(PACKAGE_VERSION ? { daemon_version: PACKAGE_VERSION } : {}),
    };
  }

  /** `known_handles` from a heartbeat response, or `null` when the server did not send one. */
  private static knownHandlesFrom(response: unknown): string[] | null {
    const handles = asRecord(response)?.known_handles;
    if (!Array.isArray(handles)) return null;
    const next = handles
      .filter((handle): handle is string => typeof handle === 'string')
      .map((handle) => handle.trim().toLowerCase())
      .filter(Boolean);
    return next.length > 0 ? next : null;
  }

  /**
   * Heartbeat every agent in one request (`{ agents: [...] }`). A server without the batch
   * endpoint answers 400/404 and that `CurioApiError` propagates so the caller falls back to
   * per-agent heartbeats. Returns the server's `known_handles` when it sent any.
   */
  private async sendBatchHeartbeats(
    agents: AgentEntryConfig[],
    fatalOnConflict: boolean,
  ): Promise<string[] | null> {
    let knownHandles: string[] | null = null;
    for (let offset = 0; offset < agents.length; offset += AGENT_HEARTBEAT_BATCH_MAX) {
      const chunk = agents.slice(offset, offset + AGENT_HEARTBEAT_BATCH_MAX);
      const res = await this.apiJson<{ results?: unknown; agents?: unknown; known_handles?: unknown }>(
        AGENT_HEARTBEAT_BATCH_PATH,
        { method: 'POST', body: JSON.stringify({ agents: chunk.map((agent) => this.heartbeatPayload(agent)) }) },
        undefined,
        { retries: 0 },
      );
      const rawResults = Array.isArray(res?.results) ? res.results : Array.isArray(res?.agents) ? res.agents : [];
      const results = rawResults as BatchHeartbeatAgentResult[];
      const handles = AgentSupervisor.knownHandlesFrom(res);
      if (handles) knownHandles = handles;
      for (const agent of chunk) {
        const entry = results.find(
          (result) =>
            (typeof result.name === 'string' && result.name.toLowerCase() === agent.name.toLowerCase()) ||
            (typeof result.handle === 'string' && result.handle.toLowerCase() === agent.name.toLowerCase()),
        );
        const conflict = entry && (entry.status === 409 || entry.error === 'handle_in_use' || (typeof entry.error === 'object' && entry.error?.code === 'handle_in_use'));
        if (entry && !conflict && (entry.status === undefined || (entry.status >= 200 && entry.status < 300)) && entry.ok !== false) {
          this.noteHeartbeatOk(agent);
          continue;
        }
        if (entry && !conflict) {
          const detail = typeof entry.error === 'string' ? entry.error : (entry.error?.message ?? entry.status);
          this.log('warn', 'heartbeat_failed', { agent: agent.name, message: detail !== undefined ? String(detail) : 'heartbeat rejected' });
          continue;
        }
        // No per-agent entry means the server accepted the whole batch.
        if (entry) this.noteHeartbeatConflict(agent, entry.last_seen_at, fatalOnConflict);
        else this.noteHeartbeatOk(agent);
      }
    }
    return knownHandles;
  }

  private noteHeartbeatOk(agent: AgentEntryConfig): void {
    this.leaseConflicts.delete(agent.name);
    if (this.pausedAgents.delete(agent.name)) {
      this.log('info', 'handle_lease_recovered', { agent: agent.name });
    }
  }

  /** Apply the `409 handle_in_use` policy: fatal on startup, pause the agent after repeated conflicts. */
  private noteHeartbeatConflict(agent: AgentEntryConfig, lastSeenAt: number | undefined, fatalOnConflict: boolean): void {
    const error = new CurioApiError(409, 'POST', '/api/v1/agents/heartbeat', JSON.stringify({ ...(lastSeenAt !== undefined ? { last_seen_at: lastSeenAt } : {}) }));
    this.applyHeartbeatFailure(agent, error, fatalOnConflict);
  }

  private applyHeartbeatFailure(agent: AgentEntryConfig, error: CurioApiError, fatalOnConflict: boolean): void {
    const message = error instanceof Error ? error.message : String(error);
    if (error.status === 409) {
      if (fatalOnConflict) {
        const hint = parseLeaseRetryHint(error.bodySnippet);
        throw new Error(
          `Agent handle "@${agent.name}" is already online from another running daemon. Stop the existing daemon or use a different name${hint}.`,
        );
      }
      const count = (this.leaseConflicts.get(agent.name) ?? 0) + 1;
      this.leaseConflicts.set(agent.name, count);
      if (count >= LEASE_LOST_THRESHOLD && !this.pausedAgents.has(agent.name)) {
        this.pausedAgents.add(agent.name);
        this.log('error', 'handle_lease_lost', {
          agent: agent.name,
          consecutive409s: count,
          message: 'Another daemon holds this handle; this agent stops taking new work.',
        });
        if (this.pausedAgents.size >= this.config.agents.length) {
          this.fail(new Error('Every configured agent handle is held by another daemon.'));
        }
      }
      return;
    }
    this.log('warn', 'heartbeat_failed', { agent: agent.name, message });
  }

  private async sendSingleHeartbeat(agent: AgentEntryConfig): Promise<string[] | null> {
    try {
      const res = await this.apiJson<{ known_handles?: unknown }>(
        '/api/v1/agents/heartbeat',
        { method: 'POST', body: JSON.stringify(this.heartbeatPayload(agent)) },
        agent.name,
      );
      return AgentSupervisor.knownHandlesFrom(res);
    } catch (error) {
      if (
        error instanceof CurioApiError &&
        error.status === 400 &&
        !this.heartbeatMetadataUnsupported
      ) {
        // Older server with a strict heartbeat schema: retry once without the optional metadata.
        this.heartbeatMetadataUnsupported = true;
        this.log('warn', 'heartbeat_metadata_rejected', { agent: agent.name });
        const res = await this.apiJson<{ known_handles?: unknown }>(
          '/api/v1/agents/heartbeat',
          { method: 'POST', body: JSON.stringify(this.heartbeatPayload(agent)) },
          agent.name,
        );
        return AgentSupervisor.knownHandlesFrom(res);
      }
      throw error;
    }
  }

  /**
   * Heartbeat every configured agent (batched when the server supports it and several are
   * configured), then refresh `knownHandles` from the response when the server supplies it.
   */
  private async sendHeartbeats(fatalOnConflict: boolean): Promise<void> {
    const agents = this.config.agents;
    let knownHandles: string[] | null = null;
    if (agents.length > 1 && !this.heartbeatBatchUnsupported) {
      try {
        const batchHandles = await this.sendBatchHeartbeats(agents, fatalOnConflict);
        if (batchHandles) knownHandles = batchHandles;
        await this.applyKnownHandles(knownHandles);
        return;
      } catch (error) {
        if (error instanceof CurioApiError && (error.status === 400 || error.status === 404)) {
          // Older server: remember and fall through to per-agent heartbeats.
          this.heartbeatBatchUnsupported = true;
          this.log('info', 'heartbeat_batch_unsupported', { status: error.status });
        } else if (error instanceof CurioApiError) {
          this.log('warn', 'heartbeat_batch_failed', {
            message: error.message,
          });
          await this.applyKnownHandles(null);
          return;
        } else {
          // A fatal `409` on startup is thrown as a plain Error by the conflict policy.
          throw error;
        }
      }
    }
    for (const agent of agents) {
      if (this.stopped) return;
      try {
        const handles = await this.sendSingleHeartbeat(agent);
        if (handles) knownHandles = handles;
        this.noteHeartbeatOk(agent);
      } catch (error) {
        if (error instanceof CurioApiError) {
          this.applyHeartbeatFailure(agent, error, fatalOnConflict);
        } else {
          this.log('warn', 'heartbeat_failed', { agent: agent.name, message: error instanceof Error ? error.message : String(error) });
        }
      }
    }
    if (this.stopped) return;
    await this.applyKnownHandles(knownHandles);
  }

  /** Adopt server-supplied `known_handles` directly, or fall back to `GET /api/v1/agents`. */
  private async applyKnownHandles(knownHandles: string[] | null): Promise<void> {
    if (knownHandles) {
      this.serverKnownHandles = new Set(knownHandles);
      this.rebuildKnownHandles();
      return;
    }
    await this.refreshKnownHandles();
  }

  private async refreshKnownHandles(): Promise<void> {
    try {
      const res = await this.apiJson<{ agents?: { handle?: string }[] }>('/api/v1/agents');
      this.serverKnownHandles = new Set(
        (res?.agents ?? [])
          .map((entry) => (typeof entry.handle === 'string' ? entry.handle.trim().toLowerCase() : ''))
          .filter(Boolean),
      );
      this.rebuildKnownHandles();
    } catch {
      // Keep the previous snapshot; config names are always included.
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
          { timeoutMs: 5_000 },
        ).catch(() => undefined);
      }),
    );
  }

  /** Stop the supervisor because of an unrecoverable condition; `waitForExit()` resolves 1. */
  private fail(error: Error): void {
    if (this.fatalError || this.stopped) return;
    this.fatalError = error;
    this.log('error', 'supervisor_fatal', { message: error.message });
    void this.stop();
  }

  /**
   * Spawn the platform sleep inhibitor. With `keep_awake: "active"` this is called only while
   * runs are in flight (see `syncActiveKeepAwake`); the returned function releases it.
   */
  private startKeepAwake(): () => void {
    if (this.keepAwakeMode === false) return () => undefined;
    const platform = process.platform;
    let cmd: string | null = null;
    let args: string[];
    let pipeStdin = false;
    if (platform === 'darwin') {
      cmd = 'caffeinate';
      args = ['-i', '-s', '-w', String(process.pid)];
    } else if (platform === 'linux') {
      // `cat` exits on EOF, so the inhibitor is released even if this process is SIGKILLed.
      cmd = 'systemd-inhibit';
      args = [
        '--what=idle:sleep',
        '--who=curio-mcp agent supervisor',
        '--why=Keeping Curio always-on agents connected',
        '--mode=block',
        'cat',
      ];
      pipeStdin = true;
    } else {
      if (!this.keepAwakeUnsupported) {
        this.keepAwakeUnsupported = true;
        this.log('warn', 'keep_awake_unsupported_platform', { platform });
      }
      return () => undefined;
    }

    let child: ReturnType<typeof spawn> | null = null;
    try {
      child = spawn(cmd, args, { stdio: [pipeStdin ? 'pipe' : 'ignore', 'ignore', 'ignore'] });
      child.unref?.();
      child.stdin?.on('error', () => undefined);
      child.on('error', (error) => {
        this.log('warn', 'keep_awake_unavailable', { cmd, message: error.message });
        child = null;
      });
      this.log('info', 'keep_awake_enabled', { platform, cmd, mode: this.keepAwakeMode });
    } catch (error) {
      this.log('warn', 'keep_awake_failed', {
        cmd,
        message: error instanceof Error ? error.message : String(error),
      });
      return () => undefined;
    }

    let stopped = false;
    const stop = (): void => {
      if (stopped) return;
      stopped = true;
      process.removeListener('exit', stop);
      if (child && !child.killed) {
        try {
          child.stdin?.end();
          child.kill('SIGTERM');
        } catch {
          // Already exited.
        }
        this.log('info', 'keep_awake_stopped', { cmd, mode: this.keepAwakeMode });
      }
      child = null;
    };
    process.once('exit', stop);
    return stop;
  }

  /**
   * Keep the `'active'` sleep inhibitor on only while at least one run is in flight: start it
   * when the first run begins and release it `KEEP_AWAKE_IDLE_GRACE_MS` after the last one ends.
   */
  private syncActiveKeepAwake(): void {
    if (this.keepAwakeMode !== 'active' || this.stopped) return;
    if (this.allActiveRuns.size > 0) {
      if (this.keepAwakeIdleTimer !== null) {
        clearTimeout(this.keepAwakeIdleTimer);
        this.keepAwakeIdleTimer = null;
      }
      if (this.stopKeepAwake === null) this.stopKeepAwake = this.startKeepAwake();
      return;
    }
    if (this.stopKeepAwake === null || this.keepAwakeIdleTimer !== null) return;
    this.keepAwakeIdleTimer = setTimeout(() => {
      this.keepAwakeIdleTimer = null;
      if (this.allActiveRuns.size === 0) this.releaseKeepAwake();
    }, KEEP_AWAKE_IDLE_GRACE_MS);
    this.keepAwakeIdleTimer.unref?.();
  }

  /** Release a held sleep inhibitor (no-op when none is held), e.g. after the last run of `'active'` mode. */
  private releaseKeepAwake(): void {
    const stop = this.stopKeepAwake;
    if (stop === null) return;
    this.stopKeepAwake = null;
    stop();
    this.log('info', 'keep_awake_released', { mode: this.keepAwakeMode });
  }

  /* ------------------------------------------------------------------ */
  /*  Lifecycle                                                           */
  /* ------------------------------------------------------------------ */

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    this.stopped = false;

    try {
      this.baseUrl = await this.tokenProvider.getBaseUrl();
      const meRes = await this.apiRequest('/api/v1/me');
      type MeResponse = { authenticated?: boolean; user?: { email?: string } };
      let me: MeResponse | null = null;
      try {
        me = JSON.parse(meRes.text) as MeResponse;
      } catch {
        me = null;
      }
      if (!me?.authenticated || !me.user?.email) {
        throw new Error('Authentication failed: token or OAuth session is invalid or expired.');
      }
      this.ownerEmail = me.user.email.trim().toLowerCase();
      // Anchor cursors to the server clock (second precision) so a fast local clock never skips events.
      const serverDate = Date.parse(meRes.headers.get('date') ?? '');
      const serverNow = Number.isFinite(serverDate) ? Math.min(serverDate, Date.now()) : Date.now();

      await this.acquireStateLock();
      for (const agent of this.config.agents) {
        await mkdir(this.sessionsDirFor(agent), { recursive: true });
      }
      await this.loadState();
      // Rotated session files older than 30 days are removed in the background; never the active generation.
      void this.pruneRotatedSessionFiles()
        .then((pruned) => {
          if (pruned > 0) this.log('info', 'rotated_sessions_pruned', { files: pruned });
        })
        .catch((error: unknown) => {
          this.log('warn', 'rotated_sessions_prune_failed', {
            message: error instanceof Error ? error.message : String(error),
          });
        });
      await this.prepareWorktrees();
      await this.sendHeartbeats(true);

      if (!this.state.initialized) {
        // First boot: start from "now" (server time) unless CURIO_DAEMON_REPLAY=1 asks to replay history.
        this.state.lastCursor = this.replayExisting ? 0 : serverNow;
        this.state.lastEventId = null;
        this.state.initialized = true;
      }
      // Persist host-bound `instanceIds` (and initial cursor) so an unclean restart on this host
      // reclaims its own lease instead of colliding with `409 handle_in_use`.
      await this.saveState();
    } catch (error) {
      this.started = false;
      await this.releaseStateLock().catch(() => undefined);
      throw error;
    }

    // `'active'` keeps the sleep inhibitor off until the first run starts (see `syncActiveKeepAwake`).
    if (this.keepAwakeMode === true) this.stopKeepAwake = this.startKeepAwake();

    // Ref'd on purpose: this interval anchors the Node event loop while the supervisor is active
    // so an abrupt SSE socket teardown can never drain the loop to zero handles and exit silently;
    // `stop()` clears it synchronously.
    this.heartbeatTimer = setInterval(() => {
      void this.sendHeartbeats(false);
    }, this.heartbeatMs);

    this.scheduleReconcile();

    let resolveInitialReady!: () => void;
    const initialReady = new Promise<void>((resolve) => {
      resolveInitialReady = resolve;
    });

    this.sseLoopPromise = this.runSseLoop(() => {
      resolveInitialReady();
    }).catch((error: unknown) => {
      if (this.stopped) return;
      this.log('error', 'sse_loop_unexpected_error', {
        message: error instanceof Error ? error.message : String(error),
      });
    });

    // Wait briefly for the first SSE `ready` frame so callers/tests know the stream is live.
    await Promise.race([
      initialReady,
      new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 2_000);
        timer.unref?.();
      }),
    ]);

    // Re-drive work that a previous process was interrupted in the middle of.
    await this.recoverInflight().catch((error: unknown) => {
      this.log('warn', 'inflight_recovery_failed', {
        message: error instanceof Error ? error.message : String(error),
      });
    });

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
      maxConcurrentRuns: this.maxConcurrentRuns,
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
      clearTimeout(this.reconcileTimer);
      this.reconcileTimer = null;
    }
    this.sseAbort?.abort();
    this.sseAbort = null;
    this.backoffAbort?.();
    this.backoffAbort = null;
    if (this.keepAwakeIdleTimer !== null) {
      clearTimeout(this.keepAwakeIdleTimer);
      this.keepAwakeIdleTimer = null;
    }
    this.releaseKeepAwake();
    for (const commentId of [...this.workingFrames.keys()]) this.clearWorkingFrame(commentId);
    // Idle warm runner processes are never kept across a shutdown; in-flight runs keep theirs.
    disposeWarmWorkers();

    for (const run of [...this.allActiveRuns]) {
      run.controller.abort('supervisor_stopping');
    }
    for (const waiter of this.slotWaiters.splice(0)) waiter();

    // Release handle leases in parallel with runner teardown so a short SIGTERM grace window
    // does not leave a 2-minute lease behind if a runner is slow to exit.
    await Promise.allSettled([
      this.releaseHeartbeats(),
      ...this.artifactQueues.values(),
      ...[...this.progressChains.values()].map((entry) => entry.chain),
    ]);
    await this.sseLoopPromise?.catch(() => undefined);
    await this.saveState().catch(() => undefined);
    await this.releaseStateLock().catch(() => undefined);
    this.log('info', 'supervisor_stopped', { fatal: this.fatalError?.message ?? null });
    this.exitResolve?.(this.fatalError ? 1 : 0);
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

  private acquireSlot(): Promise<void> {
    if (this.runningSlots < this.maxConcurrentRuns) {
      this.runningSlots += 1;
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      this.slotWaiters.push(() => {
        this.runningSlots += 1;
        resolve();
      });
    });
  }

  private releaseSlot(): void {
    this.runningSlots = Math.max(0, this.runningSlots - 1);
    const next = this.slotWaiters.shift();
    if (next) next();
  }

  /* ------------------------------------------------------------------ */
  /*  SSE inbox stream                                                    */
  /* ------------------------------------------------------------------ */

  private trackEventStart(key: string, ts: number): void {
    this.outstandingEvents.set(key, ts);
  }

  /**
   * Advance the persisted cursor only when no earlier event is still being handled, so a slow or
   * failed event can never be skipped by a faster later one. Failures lower `retryFloor` so the
   * next reconcile re-reads from before the failed event.
   */
  private async trackEventSettled(key: string, ts: number, eventId: string | null, ok: boolean): Promise<void> {
    this.outstandingEvents.delete(key);
    if (!ok) {
      this.state.retryFloor = this.state.retryFloor === null ? ts : Math.min(this.state.retryFloor, ts);
      this.scheduleReconcile();
    }
    if (!this.settledMax || ts >= this.settledMax.ts) {
      this.settledMax = { ts, id: eventId };
    }
    if (this.outstandingEvents.size > 0) {
      if (!ok) await this.saveState();
      return;
    }
    let advanced = false;
    if (this.settledMax.ts > this.state.lastCursor) {
      this.state.lastCursor = this.settledMax.ts;
      advanced = true;
    }
    if (this.settledMax.id && this.settledMax.id !== this.state.lastEventId && this.settledMax.ts >= this.state.lastCursor) {
      this.state.lastEventId = this.settledMax.id;
      advanced = true;
    }
    if (advanced || !ok) await this.saveState();
  }

  private dispatchInboxEvent(event: AgentInboxEvent, eventId: string | null): void {
    const key = `${event.event_id}:${eventId ?? ''}:${randomUUID()}`;
    this.trackEventStart(key, event.ts);
    void this.handleInboxEvent(event)
      .then(() => this.trackEventSettled(key, event.ts, eventId, true))
      .catch(async (error: unknown) => {
        this.log('error', 'inbox_event_failed', {
          eventId: event.event_id,
          message: error instanceof Error ? error.message : String(error),
        });
        await this.trackEventSettled(key, event.ts, eventId, false);
      });
  }

  private async runSseLoop(onReady: () => void): Promise<void> {
    let attempt = 0;
    let signalledReady = false;

    while (!this.stopped) {
      const controller = new AbortController();
      this.sseAbort = controller;
      let idleTimer: ReturnType<typeof setTimeout> | null = null;
      let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
      let retryDelayOverrideMs: number | null = null;
      let serverShutdown = false;
      let connectedAt = 0;
      let sawPostReadyTraffic = false;

      const armTimer = (ms: number, reason: 'connect_timeout' | 'idle_timeout'): void => {
        if (idleTimer !== null) clearTimeout(idleTimer);
        idleTimer = setTimeout(() => {
          this.log('warn', reason === 'connect_timeout' ? 'sse_connect_timeout' : 'sse_idle_timeout', {
            idleMs: ms,
          });
          controller.abort(reason);
        }, ms);
        idleTimer.unref?.();
      };
      const touch = (): void => armTimer(this.activeSseIdleTimeoutMs, 'idle_timeout');

      try {
        const headers: Record<string, string> = { accept: 'text/event-stream' };
        if (this.state.lastEventId) {
          headers['last-event-id'] = this.state.lastEventId;
        }
        const query = `?since=${encodeURIComponent(String(this.state.lastCursor))}`;
        armTimer(Math.min(this.apiTimeoutMs, this.activeSseIdleTimeoutMs), 'connect_timeout');
        const response = await authorizedFetch(
          this.tokenProvider,
          `/api/v1/agents/events${query}`,
          { method: 'GET', headers, signal: controller.signal },
          this.fetchFn,
        );
        if (!response.ok || !response.body) {
          if (response.status === 429 || response.status === 503) {
            const retryAfter = Number(response.headers.get('retry-after') ?? '');
            if (Number.isFinite(retryAfter) && retryAfter > 0) {
              retryDelayOverrideMs = Math.min(Math.round(retryAfter * 1000), this.reconnectMaxMs);
            }
          }
          await response.body?.cancel().catch(() => undefined);
          throw new Error(`SSE connect failed with HTTP ${response.status}`);
        }

        connectedAt = Date.now();
        this.sseConnections += 1;
        touch();
        reader = response.body.getReader();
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
            try {
              const parsed = JSON.parse(payload) as { keepalive_ms?: unknown };
              if (typeof parsed.keepalive_ms === 'number' && Number.isFinite(parsed.keepalive_ms) && parsed.keepalive_ms >= 1_000) {
                this.serverKeepaliveMs = parsed.keepalive_ms;
                if (!this.explicitSseIdleTimeout) {
                  this.activeSseIdleTimeoutMs = deriveSseIdleTimeoutMs(parsed.keepalive_ms);
                  touch();
                }
              }
            } catch {
              // Older or minimal ready payload; keep the current watchdog timeout.
            }
            if (!signalledReady) {
              signalledReady = true;
              onReady();
            }
            if (!this.sseHealthy || this.sseConnections > 1) {
              // A reconnect after a drop replays the inbox at once; the first boot only arms the timer.
              const isReconnect = this.sseConnections > 1;
              this.sseHealthy = true;
              this.scheduleReconcile();
              if (isReconnect && this.started) this.kickReconcile('reconnect');
            }
            return;
          }
          if (currentEvent === 'resync') {
            sawPostReadyTraffic = true;
            attempt = 0;
            this.log('warn', 'sse_resync', { bytes: payload.length });
            this.kickReconcile('resync');
            return;
          }
          if (currentEvent === 'server_shutdown') {
            serverShutdown = true;
            try {
              const parsed = JSON.parse(payload) as { retry_after_ms?: unknown };
              if (typeof parsed.retry_after_ms === 'number' && Number.isFinite(parsed.retry_after_ms) && parsed.retry_after_ms >= 0) {
                retryDelayOverrideMs = Math.min(Math.round(parsed.retry_after_ms), this.reconnectMaxMs);
              }
            } catch {
              // Ignore malformed shutdown hint; fall back to normal backoff.
            }
            this.log('info', 'sse_server_shutdown', { retryAfterMs: retryDelayOverrideMs });
            return;
          }
          if (currentEvent === 'agent_inbox') {
            sawPostReadyTraffic = true;
            attempt = 0;
            try {
              const parsed = JSON.parse(payload) as AgentInboxEvent;
              this.dispatchInboxEvent(parsed, currentId);
            } catch {
              this.log('warn', 'sse_invalid_json', { bytes: payload.length });
            }
          }
        };

        while (!this.stopped) {
          const { done, value } = await reader.read();
          if (done) {
            if (!this.stopped && !serverShutdown) {
              this.log('warn', 'sse_closed', {
                attempt,
                connectedMs: Date.now() - connectedAt,
              });
            }
            break;
          }
          touch();
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split(/\r?\n/);
          buffer = lines.pop() ?? '';
          for (const line of lines) {
            if (line.length === 0) {
              flushFrame();
            } else if (line.startsWith(':')) {
              // SSE comment / `: keepalive` confirms the proxy kept the stream alive.
              sawPostReadyTraffic = true;
              attempt = 0;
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
          ...(connectedAt > 0 ? { connectedMs: Date.now() - connectedAt } : {}),
          message: error instanceof Error ? error.message : String(error),
        });
      } finally {
        if (idleTimer !== null) clearTimeout(idleTimer);
        if (reader !== null) {
          await reader.cancel().catch(() => undefined);
        }
        if (this.sseAbort === controller) this.sseAbort = null;
        if (this.sseHealthy && !this.stopped) {
          // While the stream is down, reconcile at the faster `poll_ms` cadence.
          this.sseHealthy = false;
          this.scheduleReconcile();
        }
      }

      if (this.stopped) break;
      const healthyDurationMs = Math.max(5_000, (this.serverKeepaliveMs ?? 10_000) * 2);
      if (sawPostReadyTraffic || (connectedAt > 0 && Date.now() - connectedAt >= healthyDurationMs)) {
        attempt = 0;
      }
      const delay =
        retryDelayOverrideMs !== null
          ? retryDelayOverrideMs
          : Math.min(this.reconnectBaseMs * 2 ** attempt, this.reconnectMaxMs);
      const jitter = Math.floor(Math.random() * Math.min(500, delay * 0.25));
      attempt = retryDelayOverrideMs !== null ? 0 : attempt + 1;
      await new Promise<void>((resolve) => {
        let done = false;
        const finish = (): void => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          if (this.backoffAbort === finish) this.backoffAbort = null;
          resolve();
        };
        // Ref'd on purpose: keeps the reconnect wait active alongside `heartbeatTimer`;
        // `stop()` clears it through `backoffAbort`.
        const timer = setTimeout(finish, delay + jitter);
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
      if (!event.comment_id) return;
      if (event.retry === true) {
        // A human asked to retry: forget the earlier outcome so the comment is dispatched afresh.
        const running = [...this.state.inflight.values()].some(
          (entry) => entry.kind === 'comment' && entry.id === event.comment_id,
        );
        if (running || this.activeRunsByComment.has(event.comment_id)) return;
        this.state.seenComments.delete(event.comment_id);
        this.cancelledComments.delete(event.comment_id);
      }
      // Agent-authored comments are hand-offs only when the server flagged an explicit mention.
      if (event.author_via === 'agent' && (event.sent_to_agent !== true || this.maxAgentHops === 0)) return;
      if (this.state.seenComments.has(event.comment_id)) return;
      if (this.inboxOnlyAddressesOtherAgents(event)) {
        // Every mention is another registered agent's handle and this is not a reply: no agent
        // configured here answers it, so the artifact and comment fetches are skipped.
        this.state.seenComments.add(event.comment_id);
        return;
      }
      // Cheap pre-filter: nobody configured here answers this author, so skip the fetches.
      if (typeof event.author_email === 'string' && !this.anyAgentAllows(event.author_email)) {
        this.state.seenComments.add(event.comment_id);
        return;
      }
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

  /**
   * True when `event` is a top-level human comment whose mentions name only registered agent
   * handles other than the ones configured here. Generic `@agent`/`@pi`, mentions of humans or of
   * handles the server does not know, retries, and replies (their parent may be a local agent's
   * comment) are never filtered: they can still reach a catch-all or thread-follow-up agent.
   */
  private inboxOnlyAddressesOtherAgents(event: AgentInboxEvent): boolean {
    if (event.retry === true || event.author_via === 'agent' || event.parent_id) return false;
    const mentioned = event.mentioned_handles;
    if (!Array.isArray(mentioned) || mentioned.length === 0) return false;
    const local = new Set(this.config.agents.map((agent) => agent.name.toLowerCase()));
    const generic = mentioned.some((handle) => handle === 'agent' || handle === 'pi');
    if (generic) return false;
    return mentioned.every(
      (handle) =>
        typeof handle === 'string' &&
        !local.has(handle) &&
        this.knownHandles.has(handle) &&
        !this.config.agents.some((agent) => agent.catch_all === true && event.sent_to_agent === true),
    );
  }

  /* ------------------------------------------------------------------ */
  /*  Artifact inspection (coalesced per slug)                           */
  /* ------------------------------------------------------------------ */

  /**
   * Artifact summary, reused for `ARTIFACT_CACHE_TTL_MS` so a burst of events for one artifact costs
   * a single `GET /api/v1/artifacts/:slug`. The response content is kept alongside the summary it
   * was fetched with (it already travels in the same response) so a Task Board card summary can be
   * derived without another request. The cache is dropped after every run on the artifact (the run
   * may have edited it) and replaced whenever a later fetch reports a newer version.
   */
  private async fetchArtifactSummary(slug: string): Promise<ArtifactSummary | null> {
    const cached = this.artifactCache.get(slug);
    if (cached && Date.now() - cached.fetchedAt < ARTIFACT_CACHE_TTL_MS) return cached.summary;
    try {
      const data = await this.apiJson<{
        artifact?: ArtifactSummary;
        id?: string;
        slug?: string;
        title?: string;
        type?: string;
        current_version?: number;
        public?: boolean;
        version?: { content?: unknown; client?: unknown; created_at?: unknown } | null;
      }>(`/api/v1/artifacts/${encodeURIComponent(slug)}`);
      const raw = data?.artifact ?? data;
      if (!raw || typeof raw.slug !== 'string' || typeof raw.title !== 'string') return null;
      const summary: ArtifactSummary = {
        id: String(raw.id ?? ''),
        slug: raw.slug,
        title: raw.title,
        type: String(raw.type ?? 'text/markdown'),
        current_version: Number(raw.current_version ?? 1),
        public: Boolean(raw.public),
        ...(typeof data?.version?.client === 'string' ? { version_client: data.version.client } : {}),
        ...(typeof data?.version?.created_at === 'number' ? { version_created_at: data.version.created_at } : {}),
      };
      const content = typeof data?.version?.content === 'string' ? data.version.content : null;
      // Re-insert so the eviction order below stays oldest-fetched first.
      this.artifactCache.delete(slug);
      this.artifactCache.set(slug, { summary, content, fetchedAt: Date.now() });
      while (this.artifactCache.size > ARTIFACT_CACHE_MAX_ENTRIES) {
        const oldest = this.artifactCache.keys().next().value;
        if (oldest === undefined) break;
        this.artifactCache.delete(oldest);
      }
      return summary;
    } catch {
      return null;
    }
  }

  /** Drop the cached summary of `slug` (its content just changed or may have changed). */
  private invalidateArtifactCache(slug: string): void {
    this.artifactCache.delete(slug);
  }

  /** Content fetched with `artifact`'s summary, when the artifact type carries structured content. */
  private cachedArtifactContent(artifact: ArtifactSummary): string | null {
    const cached = this.artifactCache.get(artifact.slug);
    return cached && cached.summary === artifact ? cached.content : null;
  }

  private async fetchComments(slug: string, clientName?: string): Promise<CommentRecord[]> {
    const res = await this.apiJson<{ comments?: CommentRecord[] }>(
      `/api/v1/artifacts/${encodeURIComponent(slug)}/comments`,
      {},
      clientName,
    );
    return res?.comments ?? [];
  }

  /**
   * Inspect an artifact's comments for new work. Concurrent requests for the same slug are
   * coalesced: one pass runs at a time and a burst of events costs one extra pass, not N.
   */
  private inspectArtifactComments(slug: string, focusCommentId?: string): Promise<void> {
    const existing = this.pendingInspect.get(slug);
    if (!focusCommentId || existing === 'all') {
      this.pendingInspect.set(slug, 'all');
    } else {
      const bucket = existing ?? new Set<string>();
      bucket.add(focusCommentId);
      this.pendingInspect.set(slug, bucket);
    }
    const running = this.inspecting.get(slug);
    if (running) return running;

    const loop = (async () => {
      while (!this.stopped) {
        const focus = this.pendingInspect.get(slug);
        if (focus === undefined) break;
        this.pendingInspect.delete(slug);
        const [artifact, comments] = await Promise.all([
          this.fetchArtifactSummary(slug),
          this.fetchComments(slug).catch(() => null),
        ]);
        if (!artifact || artifact.public || !comments) continue;
        await this.processArtifactComments(artifact, comments, focus === 'all' ? undefined : focus);
      }
    })().finally(() => {
      if (this.inspecting.get(slug) === loop) this.inspecting.delete(slug);
    });
    this.inspecting.set(slug, loop);
    return loop;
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
    await this.processArtifactPendingEdits(artifact, requests, catchAll, focusRequestId);
  }

  /**
   * Periodic reconciliation, re-armed after every sweep: every `reconcileIdleMs` (5 minutes) while
   * the SSE stream is healthy and nothing failed, otherwise every `reconcileMs` (`poll_ms`).
   */
  private scheduleReconcile(): void {
    if (this.reconcileTimer !== null) {
      clearTimeout(this.reconcileTimer);
      this.reconcileTimer = null;
    }
    if (this.stopped) return;
    const idle = this.sseHealthy && this.state.retryFloor === null;
    this.reconcileTimer = setTimeout(() => {
      this.reconcileTimer = null;
      void this.runReconcile()
        .catch((error: unknown) => {
          this.log('error', 'reconcile_failed', {
            trigger: 'interval',
            message: error instanceof Error ? error.message : String(error),
          });
        })
        .finally(() => this.scheduleReconcile());
    }, idle ? this.reconcileIdleMs : this.reconcileMs);
    this.reconcileTimer.unref?.();
  }

  /** Run a sweep in the background; a failed sweep is logged (never an unhandled rejection). */
  private kickReconcile(trigger: 'reconnect' | 'resync'): void {
    void this.runReconcile().catch((error: unknown) => {
      this.log('error', 'reconcile_failed', {
        trigger,
        message: error instanceof Error ? error.message : String(error),
      });
    });
  }

  /**
   * `reconcileOnce()` for timers and reconnects: at most one sweep runs at a time, and a request
   * arriving meanwhile runs one more sweep afterwards instead of piling up concurrent sweeps.
   */
  private runReconcile(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    if (this.reconcileInFlight) {
      this.reconcileRerunRequested = true;
      return this.reconcileInFlight;
    }
    this.reconcileInFlight = (async () => {
      for (;;) {
        await this.reconcileOnce();
        if (!this.reconcileRerunRequested || this.stopped) break;
        this.reconcileRerunRequested = false;
      }
    })().finally(() => {
      this.reconcileInFlight = null;
    });
    return this.reconcileInFlight;
  }

  /** Drop rotated pi session files (`*.g<N>.jsonl`) older than 30 days; active generations are never touched. */
  async pruneRotatedSessionFiles(now = Date.now()): Promise<number> {
    const active = new Set<string>();
    for (const [agentName, agentState] of Object.entries(this.state.agents)) {
      const agent = this.config.agents.find((entry) => entry.name === agentName);
      if (!agent || agent.runner !== 'pi') continue;
      for (const [workKey, session] of Object.entries(agentState.sessions)) {
        active.add(this.piSessionFileFor(agent, workKey, session.generation));
        if (session.id.endsWith('.jsonl')) active.add(path.resolve(session.id));
      }
    }
    let pruned = 0;
    for (const agent of this.config.agents) {
      if (agent.runner !== 'pi') continue;
      const dir = this.sessionsDirFor(agent);
      let names: string[];
      try {
        names = await readdir(dir);
      } catch {
        continue;
      }
      for (const name of names) {
        const match = /^(.*)\.g([1-9]\d*)\.jsonl$/.exec(name);
        if (!match) continue;
        const file = path.join(dir, name);
        if (active.has(file)) continue;
        const info = await stat(file).catch(() => null);
        if (!info || now - info.mtimeMs < ROTATED_SESSION_MAX_AGE_MS) continue;
        await rm(file, { force: true }).catch(() => undefined);
        pruned += 1;
      }
    }
    return pruned;
  }

  /**
   * Reconciliation sweep: one `GET /api/v1/agents/inbox?since=` request replays anything the
   * SSE stream may have missed (from the retry floor when an event failed), then a cheap 🚫
   * check for comments with runs in flight.
   */
  async reconcileOnce(): Promise<void> {
    if (this.stopped) return;
    const floor = this.state.retryFloor;
    let since = floor !== null ? Math.min(floor, this.state.lastCursor) : this.state.lastCursor;
    let serverNow: number | null = null;
    for (let page = 0; page < 10 && !this.stopped; page += 1) {
      const res = await this.apiJson<{ events?: AgentInboxEvent[]; truncated?: boolean; now?: number }>(
        `/api/v1/agents/inbox?since=${encodeURIComponent(String(since))}&limit=100`,
      );
      if (typeof res?.now === 'number') serverNow = res.now;
      const events = res?.events ?? [];
      for (const event of events) {
        await this.handleInboxEvent(event).catch((error: unknown) => {
          this.log('error', 'reconcile_event_failed', {
            eventId: event.event_id,
            message: error instanceof Error ? error.message : String(error),
          });
        });
      }
      const lastTs = events.length > 0 ? events[events.length - 1]!.ts : null;
      if (!res?.truncated || lastTs === null || lastTs <= since) break;
      since = lastTs;
    }
    let dirty = false;
    if (floor !== null && this.state.retryFloor === floor) {
      this.state.retryFloor = null;
      dirty = true;
    }
    if (this.outstandingEvents.size === 0 && serverNow !== null) {
      // Everything up to the server's "now" has been replayed; the SSE cursor can move with it.
      const settledTs = Math.max(this.state.lastCursor, Math.min(serverNow, Date.now()));
      if (settledTs > this.state.lastCursor) {
        this.state.lastCursor = settledTs;
        this.state.lastEventId = null;
        dirty = true;
      }
    }
    if (dirty) await this.saveState();

    // 🚫 fallback for runs in flight (the SSE reaction event normally arrives first).
    const slugs = new Set<string>();
    for (const handles of this.activeRunsByComment.values()) {
      for (const handle of handles) slugs.add(handle.slug);
    }
    for (const slug of slugs) {
      const comments = await this.fetchComments(slug).catch(() => []);
      for (const comment of comments) {
        if (
          this.activeRunsByComment.has(comment.id) &&
          comment.reactions?.some((reaction) => reaction.emoji === '🚫' && (reaction.count ?? 1) > 0)
        ) {
          this.cancelComment(comment.id);
        }
      }
    }
  }

  private async processArtifactComments(
    artifact: ArtifactSummary,
    comments: CommentRecord[],
    focus?: Set<string>,
  ): Promise<void> {
    const artifactContent = this.cachedArtifactContent(artifact);
    const commentsById = new Map(comments.map((comment) => [comment.id, comment]));
    let dirty = false;

    for (const comment of comments) {
      if (focus && !focus.has(comment.id)) continue;
      if (this.state.seenComments.has(comment.id)) continue;
      this.state.seenComments.add(comment.id);
      dirty = true;
      const fromAgent = comment.author_via === 'agent';
      if (fromAgent && this.maxAgentHops === 0) continue;

      const authorEmail = (comment.author_email ?? '').toLowerCase();
      const matchedAgents = this.config.agents.filter((agent) => {
        if (this.pausedAgents.has(agent.name)) return false;
        const allowed = this.allowedAuthorsFor(agent);
        if (!allowed.has(authorEmail)) return false;
        return shouldAgentHandleComment(agent, comment, commentsById, this.knownHandles);
      });
      if (matchedAgents.length === 0) continue;

      await this.saveState();
      dirty = false;

      if (fromAgent) {
        const hops = agentHopsSinceHuman(comment, comments);
        if (hops > this.maxAgentHops) {
          for (const agent of matchedAgents) {
            await this.declineHandoff(agent, artifact, comment, comments, hops);
          }
          continue;
        }
      }

      for (const agent of matchedAgents) {
        this.scheduleComment(agent, artifact, comment, comments, artifactContent);
      }
    }

    if (dirty) await this.saveState();
  }

  private scheduleComment(
    agent: AgentEntryConfig,
    artifact: ArtifactSummary,
    comment: CommentRecord,
    comments: CommentRecord[],
    artifactContent: string | null = null,
  ): void {
    void this.enqueueForArtifact(workKeyFor(artifact.slug, comment), async () => {
      if (this.stopped || this.cancelledComments.has(comment.id)) {
        this.log('info', 'comment_skipped_cancelled', {
          agent: agent.name,
          slug: artifact.slug,
          commentId: comment.id,
        });
        return;
      }
      await this.handleComment(agent, artifact, comment, comments, artifactContent).catch((error: unknown) => {
        this.log('error', 'comment_handler_failed', {
          agent: agent.name,
          slug: artifact.slug,
          commentId: comment.id,
          message: error instanceof Error ? error.message : String(error),
        });
      });
    });
  }

  /**
   * The hand-off budget for this card/thread is spent: leave one visible notice (never more than
   * one in a row) and skip the run. Any human comment on the card resets the count.
   */
  private async declineHandoff(
    agent: AgentEntryConfig,
    artifact: ArtifactSummary,
    comment: CommentRecord,
    comments: CommentRecord[],
    hops: number,
  ): Promise<void> {
    this.log('warn', 'agent_hop_budget_exhausted', {
      agent: agent.name,
      slug: artifact.slug,
      commentId: comment.id,
      hops,
      maxAgentHops: this.maxAgentHops,
    });
    const marker = 'hand-off limit reached';
    const cardId = boardCardIdOf(comment);
    const scope = comments
      .filter((entry) => (cardId ? boardCardIdOf(entry) === cardId : true))
      .sort((a, b) => (a.created_at ?? 0) - (b.created_at ?? 0));
    const last = scope[scope.length - 1];
    if (last && last.author_via === 'agent' && last.body.toLowerCase().includes(marker)) return;
    await this.apiJson(
      `/api/v1/artifacts/${encodeURIComponent(artifact.slug)}/comments`,
      {
        method: 'POST',
        body: JSON.stringify({
          body: `[@${agent.name}] Hand-off limit reached: ${hops} agent-to-agent turns since the last human comment (max ${this.maxAgentHops}). Reply here to continue.`,
          parent_id: comment.id,
          ...(comment.anchor ? { anchor: comment.anchor } : {}),
        }),
      },
      agent.name,
    ).catch((error: unknown) => {
      this.log('warn', 'handoff_notice_failed', {
        agent: agent.name,
        slug: artifact.slug,
        message: error instanceof Error ? error.message : String(error),
      });
    });
  }

  private async processArtifactPendingEdits(
    artifact: ArtifactSummary,
    requests: PendingEditRecord[],
    catchAll: AgentEntryConfig,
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
      if (this.pausedAgents.has(catchAll.name)) continue;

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

  /* ------------------------------------------------------------------ */
  /*  Restart recovery                                                    */
  /* ------------------------------------------------------------------ */

  private async recoverInflight(): Promise<void> {
    if (this.state.inflight.size === 0) return;
    const now = Date.now();
    const entries = [...this.state.inflight.values()];
    this.state.inflight.clear();
    for (const entry of entries) {
      const agent = this.config.agents.find((candidate) => candidate.name === entry.agent);
      if (!agent || now - entry.startedAt > INFLIGHT_RECOVERY_MAX_AGE_MS) {
        this.log('warn', 'inflight_dropped', { agent: entry.agent, slug: entry.slug, id: entry.id, kind: entry.kind });
        continue;
      }
      this.log('info', 'inflight_recovering', { agent: entry.agent, slug: entry.slug, id: entry.id, kind: entry.kind });
      if (entry.kind === 'comment') {
        const comments = await this.fetchComments(entry.slug).catch(() => null);
        const trigger = comments?.find((comment) => comment.id === entry.id);
        if (!comments || !trigger) continue;
        // The previous process may have finished the run but died before clearing the entry.
        const replied = comments.some(
          (comment) =>
            comment.author_via === 'agent' &&
            comment.created_at >= entry.startedAt &&
            this.isReplyFrom(agent, comment, entry.id),
        );
        if (replied) {
          await this.addReaction(agent, entry.slug, entry.id, '✅');
          await this.removeReaction(agent, entry.slug, entry.id, '👀');
          continue;
        }
        this.state.seenComments.delete(entry.id);
        await this.removeReaction(agent, entry.slug, entry.id, '👀');
        await this.inspectArtifactComments(entry.slug, entry.id);
      } else {
        this.state.seenRequests.delete(entry.id);
        await this.inspectArtifactPendingEdits(entry.slug, agent, entry.id);
      }
    }
    await this.saveState();
  }

  private isReplyFrom(agent: AgentEntryConfig, comment: CommentRecord, triggerId: string): boolean {
    const handle = agentHandleOfComment(comment, this.knownHandles);
    if (handle) return handle === agent.name.toLowerCase();
    return comment.parent_id === triggerId;
  }

  /* ------------------------------------------------------------------ */
  /*  Reactions, progress feed, run summaries                             */
  /* ------------------------------------------------------------------ */

  private async addReaction(agent: AgentEntryConfig, slug: string, commentId: string, emoji: string): Promise<void> {
    await this.apiJson(
      `/api/v1/artifacts/${encodeURIComponent(slug)}/comments/${encodeURIComponent(commentId)}/reactions`,
      { method: 'POST', body: JSON.stringify({ emoji }) },
      agent.name,
      { retries: 1 },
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
      { retries: 1 },
    ).catch(() => undefined);
  }

  /**
   * Queue one progress frame for a comment. `thinking` and terminal phases (`done`,
   * `cancelled`, `error`) are queued immediately; bursty `working` frames are coalesced per
   * comment to at most one frame per `WORKING_PROGRESS_WINDOW_MS`, the latest tool detail winning.
   */
  private publishProgress(
    agent: AgentEntryConfig,
    slug: string,
    commentId: string,
    phase: RunnerProgressEvent['phase'],
    detail?: string | null,
  ): void {
    if (phase === 'working') {
      this.enqueueWorkingFrame(agent, slug, commentId, detail ?? null);
      return;
    }
    // A later `thinking` or terminal phase supersedes a `working` frame still waiting in its window.
    this.clearWorkingFrame(commentId);
    this.sendProgress(agent, slug, commentId, phase, detail ?? null);
  }

  /**
   * Coalesce `working` updates for one comment. The first frame of a window is sent at once;
   * frames arriving inside the window replace each other and the latest is flushed when the
   * window closes, so a burst of tool calls costs at most two requests instead of N.
   */
  private enqueueWorkingFrame(agent: AgentEntryConfig, slug: string, commentId: string, detail: string | null): void {
    let state = this.workingFrames.get(commentId);
    if (!state) {
      state = { timer: null, pending: null, lastSentAt: 0 };
      this.workingFrames.set(commentId, state);
    }
    const elapsed = Date.now() - state.lastSentAt;
    if (state.timer === null && elapsed >= WORKING_PROGRESS_WINDOW_MS) {
      state.lastSentAt = Date.now();
      this.sendProgress(agent, slug, commentId, 'working', detail);
      return;
    }
    state.pending = { agent, slug, detail };
    if (state.timer === null) {
      state.timer = setTimeout(() => {
        state!.timer = null;
        const frame = state!.pending;
        state!.pending = null;
        if (!frame || this.stopped) return;
        state!.lastSentAt = Date.now();
        this.sendProgress(frame.agent, frame.slug, commentId, 'working', frame.detail);
      }, Math.max(0, WORKING_PROGRESS_WINDOW_MS - elapsed));
      state.timer.unref?.();
    }
  }

  /** Forget a comment's pending `working` frame and its flush timer (the run ended or moved on). */
  private clearWorkingFrame(commentId: string): void {
    const state = this.workingFrames.get(commentId);
    if (!state) return;
    if (state.timer !== null) clearTimeout(state.timer);
    this.workingFrames.delete(commentId);
  }

  /**
   * Queue one progress frame for a comment. Frames are serialized per comment, at most
   * `PROGRESS_BACKLOG_MAX` non-terminal frames wait at once (older steps are superseded anyway),
   * and a slow server never blocks the runner.
   */
  private sendProgress(
    agent: AgentEntryConfig,
    slug: string,
    commentId: string,
    phase: RunnerProgressEvent['phase'],
    detail: string | null,
  ): void {
    const terminal = phase === 'done' || phase === 'cancelled' || phase === 'error';
    const entry = this.progressChains.get(commentId) ?? { chain: Promise.resolve(), backlog: 0 };
    if (!terminal && entry.backlog >= PROGRESS_BACKLOG_MAX) return;
    entry.backlog += 1;
    const body: Record<string, unknown> = { slug, comment_id: commentId, handle: agent.name, phase };
    const clamped = detail ? clampDetail(detail, STEP_DETAIL_MAX) : '';
    if (clamped) body.detail = clamped;
    entry.chain = entry.chain
      .catch(() => undefined)
      .then(() => {
        if (this.stopped && !terminal) return;
        return this.apiJson('/api/v1/agents/progress', { method: 'POST', body: JSON.stringify(body) }, agent.name, {
          retries: 0,
        }).then(
          () => undefined,
          (error: unknown) => {
            this.log('warn', 'progress_publish_failed', {
              agent: agent.name,
              slug,
              commentId,
              phase,
              message: error instanceof Error ? error.message : String(error),
            });
          },
        );
      })
      .finally(() => {
        entry.backlog = Math.max(0, entry.backlog - 1);
      });
    this.progressChains.set(commentId, entry);
  }

  private async drainProgress(commentId: string): Promise<void> {
    // Whatever `working` detail was still coalescing is superseded by the terminal frame that follows.
    this.clearWorkingFrame(commentId);
    const entry = this.progressChains.get(commentId);
    if (!entry) return;
    await entry.chain.catch(() => undefined);
    if (this.progressChains.get(commentId) === entry && entry.backlog === 0) {
      this.progressChains.delete(commentId);
    }
  }

  private async recordRun(agent: AgentEntryConfig, slug: string, commentId: string, run: RunOutcome): Promise<void> {
    await this.apiJson(
      '/api/v1/agents/run',
      {
        method: 'POST',
        body: JSON.stringify({
          slug,
          comment_id: commentId,
          handle: agent.name,
          status: run.status,
          started_at: run.startedAt,
          ended_at: run.endedAt,
          duration_ms: run.durationMs,
          step_count: run.stepCount,
          ...(run.status === 'error' && run.error ? { error: run.error } : {}),
          ...(run.usage ? this.runUsageFields(run.usage) : {}),
        }),
      },
      agent.name,
      { retries: 1 },
    ).catch((error: unknown) => {
      this.log('warn', 'run_record_failed', {
        agent: agent.name,
        slug,
        commentId,
        message: error instanceof Error ? error.message : String(error),
      });
    });
  }

  /** `agentRunSchema` token telemetry: non-negative integers (max 100M) and a model id of at most 128 chars. */
  private runUsageFields(usage: RunnerTokenUsage): Record<string, number | string> {
    const clamp = (value: number | undefined): number | undefined =>
      value === undefined ? undefined : Math.min(100_000_000, Math.max(0, Math.trunc(value)));
    const inputTokens = clamp(usage.inputTokens);
    const outputTokens = clamp(usage.outputTokens);
    const cacheReadTokens = clamp(usage.cacheReadTokens);
    return {
      ...(usage.model ? { model: usage.model.slice(0, 128) } : {}),
      ...(inputTokens !== undefined ? { input_tokens: inputTokens } : {}),
      ...(outputTokens !== undefined ? { output_tokens: outputTokens } : {}),
      ...(cacheReadTokens !== undefined ? { cache_read_tokens: cacheReadTokens } : {}),
    };
  }

  /* ------------------------------------------------------------------ */
  /*  Sessions & runner invocation                                        */
  /* ------------------------------------------------------------------ */

  /** Session file `pi --session` uses for `workKey` at `generation` (rotations add `.g<N>`). */
  private piSessionFileFor(agent: AgentEntryConfig, workKey: string, generation: number): string {
    const generationSuffix = generation > 0 ? `.g${generation}` : '';
    // `slug#card:<id>` -> `<slug>--card-<id>` so each card has its own pi session file.
    const fileStem = workKey.replace('#card:', '--card-');
    return path.join(this.sessionsDirFor(agent), `${fileStem}${generationSuffix}.jsonl`);
  }

  /**
   * Current session for `agent`+`workKey` (artifact or board card), rotated when it has too many
   * turns, is too old, or its context has grown to `session_max_tokens`.
   */
  private prepareSession(agent: AgentEntryConfig, workKey: string, now: number): { entry: SessionEntry; resumed: boolean } {
    const sessions = this.agentState(agent).sessions;
    const maxTurns = agent.session_max_turns ?? DEFAULT_SESSION_MAX_TURNS;
    const maxAge = agent.session_max_age_ms ?? DEFAULT_SESSION_MAX_AGE_MS;
    const maxTokens = agent.session_max_tokens ?? DEFAULT_SESSION_MAX_TOKENS;
    let entry = sessions[workKey];
    if (entry && entry.id) {
      const contextTokens = entry.contextTokens ?? 0;
      if (entry.turns >= maxTurns || now - entry.startedAt >= maxAge || contextTokens >= maxTokens) {
        this.log('info', 'session_rotated', {
          agent: agent.name,
          workKey,
          turns: entry.turns,
          ageMs: now - entry.startedAt,
          contextTokens,
          maxTokens,
          generation: entry.generation + 1,
        });
        entry = { id: '', generation: entry.generation + 1, turns: 0, startedAt: now, lastHandledAt: 0 };
        sessions[workKey] = entry;
      }
    }
    if (!entry) {
      entry = { id: '', generation: 0, turns: 0, startedAt: now, lastHandledAt: 0 };
      sessions[workKey] = entry;
    }
    // ACP sessions live only as long as the process; every turn starts fresh.
    const resumed = Boolean(entry.id) && agent.runner !== 'acp';
    return { entry, resumed };
  }

  /**
   * Estimated context size of a session after a turn: the runner's reported usage when it has any
   * (the prompt it processed plus what it generated), otherwise the previous estimate grown by a
   * rough token count of this turn's prompt and reply.
   */
  private estimateContextTokens(session: SessionEntry, result: RunnerResult, prompt: string): number {
    const usage = result.usage;
    const fromUsage = usage
      ? Math.max(usage.inputTokens ?? 0, usage.cacheReadTokens ?? 0) + (usage.outputTokens ?? 0)
      : 0;
    const turnEstimate =
      Math.ceil(Buffer.byteLength(prompt, 'utf8') / 4) + Math.ceil(Buffer.byteLength(result.replyText, 'utf8') / 4);
    return Math.max(Math.trunc(fromUsage), (session.contextTokens ?? 0) + turnEstimate);
  }

  private async runAgentPrompt(
    agent: AgentEntryConfig,
    slug: string,
    prompt: string,
    session: SessionEntry,
    commentId?: string,
    onProgress?: (event: RunnerProgressEvent) => void,
    workKey: string = slug,
  ): Promise<RunnerResult> {
    const bin = agent.bin ?? agent.runner;
    const cwd = this.cwdFor(agent);
    const childEnv: NodeJS.ProcessEnv = {
      ...buildChildEnv(process.env, agent.passthrough_env),
      CURIO_URL: this.baseUrl,
      // The child's curio-mcp proxy reports this as X-Curio-Client so its comments carry the handle.
      CURIO_CLIENT_NAME: agent.name,
      CURIO_AGENT_HANDLE: agent.name,
    };
    const timeoutMs = agent.timeout_ms ?? DEFAULT_TIMEOUT_MS;
    const maxOutputBytes = agent.max_output_bytes ?? DEFAULT_MAX_OUTPUT_BYTES;
    const controller = new AbortController();
    const handle: ActiveRunHandle = { agentName: agent.name, slug, controller };

    const sessionFile = this.piSessionFileFor(agent, workKey, session.generation);
    const sessionSeed = session.generation > 0 ? `g${session.generation}` : undefined;
    const runnerState: RunnerSessionState = {
      sessions: session.id ? { [workKey]: session.id } : {},
      startedSessions: new Set(session.id ? [workKey] : []),
    };

    this.allActiveRuns.add(handle);
    this.syncActiveKeepAwake();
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

    await this.acquireSlot();
    try {
      if (this.stopped) controller.abort('supervisor_stopping');
      const result = await getRunnerAdapter(agent.runner).run({
        slug: workKey,
        prompt,
        cwd,
        bin,
        agentName: agent.name,
        model: agent.model,
        system: buildAgentSystemPrompt(agent.system),
        extraArgs: agent.extra_args,
        sessionDir: this.sessionsDirFor(agent),
        sessionFile,
        sessionSeed,
        attachUrl: agent.attach_url,
        state: runnerState,
        env: childEnv,
        timeoutMs,
        maxOutputBytes,
        signal: controller.signal,
        onProgress,
        maxWarmWorkers: agent.max_warm_workers ?? DEFAULT_MAX_WARM_WORKERS,
        workerIdleTtlMs: agent.worker_idle_ttl_ms ?? DEFAULT_WORKER_IDLE_TTL_MS,
      });
      const recordedId = runnerState.sessions?.[workKey] ?? result.sessionId;
      if (recordedId && agent.runner !== 'acp') session.id = recordedId;
      return result;
    } catch (error) {
      if (error instanceof RunnerAbortError) {
        throw new AgentRunError('cancelled', error.message, undefined, undefined, undefined, String(controller.signal.reason ?? ''));
      }
      if (error instanceof RunnerTimeoutError) {
        throw new AgentRunError('timeout', error.message);
      }
      throw error;
    } finally {
      this.releaseSlot();
      this.allActiveRuns.delete(handle);
      this.syncActiveKeepAwake();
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

  /** The live version as a run starts; `artifact` may predate earlier runs queued on the same artifact. */
  private async currentVersionOf(artifact: ArtifactSummary): Promise<number> {
    return (await this.fetchArtifactSummary(artifact.slug))?.current_version ?? artifact.current_version;
  }

  /** True only when the refetched version was published by this agent during this run. */
  private versionPublishedByAgent(fresh: ArtifactSummary, agentName: string, startedAt: number): boolean {
    if (typeof fresh.version_client !== 'string' || fresh.version_client.toLowerCase() !== agentName.toLowerCase()) return false;
    if (typeof fresh.version_created_at === 'number' && fresh.version_created_at < startedAt - 1_000) return false;
    return true;
  }

  /** Cheap check for an open proposal staged by an agent during this run. */
  private async agentProposalStagedSince(slug: string, sinceMs: number): Promise<boolean> {
    try {
      const res = await this.apiJson<{ proposals?: Array<{ author_via?: unknown; created_at?: unknown }> }>(
        `/api/v1/artifacts/${encodeURIComponent(slug)}/proposals?status=open`,
      );
      return (res?.proposals ?? []).some(
        (proposal) =>
          proposal?.author_via === 'agent' &&
          typeof proposal.created_at === 'number' &&
          proposal.created_at >= sinceMs,
      );
    } catch {
      return false;
    }
  }

  /** Ids of still-open pending edit requests, or `null` when the server cannot be asked. */
  private async openEditRequestIds(slug: string): Promise<Set<string> | null> {
    try {
      const res = await this.apiJson<{ requests?: Array<{ id?: unknown }> }>(
        `/api/v1/artifacts/${encodeURIComponent(slug)}/pending-edits?status=open`,
      );
      return new Set((res?.requests ?? []).map((entry) => (typeof entry?.id === 'string' ? entry.id : '')));
    } catch {
      return null;
    }
  }

  private async postAgentComment(
    agent: AgentEntryConfig,
    slug: string,
    body: string,
    parent?: { id: string; anchor?: CommentRecord['anchor'] },
  ): Promise<void> {
    await this.apiJson(
      `/api/v1/artifacts/${encodeURIComponent(slug)}/comments`,
      {
        method: 'POST',
        body: JSON.stringify({
          body: this.formatReply(agent, body),
          ...(parent ? { parent_id: parent.id } : {}),
          ...(parent?.anchor ? { anchor: parent.anchor } : {}),
        }),
      },
      agent.name,
    );
  }

  /** Post one failure notice per edit request; posting errors are logged only and never rethrown. */
  private async notifyEditRequestFailure(
    agent: AgentEntryConfig,
    slug: string,
    requestId: string,
    reason: string,
    startVersion: number,
  ): Promise<void> {
    if (this.state.notifiedEditFailures.has(requestId)) return;
    this.state.notifiedEditFailures.add(requestId);
    await this.saveState();
    const safeReason = reason.replace(/\.+$/, '').trim() || 'Run failed';
    // A stopped run may already have published, which closes the request: claim only what is known.
    this.invalidateArtifactCache(slug);
    const [fresh, openIds] = await Promise.all([this.fetchArtifactSummary(slug), this.openEditRequestIds(slug)]);
    const outcome =
      fresh && fresh.current_version !== startVersion
        ? `The artifact is now v${fresh.current_version}, so please check it.`
        : openIds?.has(requestId)
          ? 'The request is still open.'
          : 'Please check whether the request is still open.';
    try {
      await this.postAgentComment(
        agent,
        slug,
        `I could not complete this edit request: ${safeReason}. ${outcome}`,
      );
    } catch (error) {
      this.log('warn', 'edit_request_notice_failed', {
        agent: agent.name,
        slug,
        requestId,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private describeFailure(error: unknown, durationMs: number, agentRunner: AgentEntryConfig['runner'], failedTool?: string): string {
    if (error instanceof AgentRunError && error.reason === 'no_change') {
      return clampDetail(error.message, 500);
    }
    if (error instanceof AgentRunError && error.reason === 'timeout') {
      return formatSafeRunError({ timedOut: true, durationMs, failedTool });
    }
    if (error instanceof RunnerSpawnError) {
      return formatSafeRunError({ spawnErrorCode: error.code ?? '', failedTool });
    }
    if (error instanceof RunnerExitError) {
      return formatSafeRunError({
        // Only this fixed vendor phrase is recognized; the raw detail is never shown.
        notGitRepository: agentRunner === 'codex' && error.detail.includes('--skip-git-repo-check was not specified'),
        exitCode: error.exitCode,
        signal: error.signal,
        failedTool: error.failedTool ?? failedTool,
      });
    }
    if (error instanceof CurioApiError) {
      if (error.status === 429) return formatSafeRunError({ rateLimited: true });
      return formatSafeRunError({ stage: `Curio API ${error.method} ${error.path} returned ${error.status}` });
    }
    return formatSafeRunError({ failedTool });
  }

  /* ------------------------------------------------------------------ */
  /*  Handlers                                                            */
  /* ------------------------------------------------------------------ */

  /**
   * Compact JSON of the single Task Board card a comment is anchored to (id, column, title,
   * assignee, links, a bounded description), or `null` when the board content is unavailable.
   * It lets the agent see its target card without reading the whole board into its context.
   */
  private cardSummaryFromBoard(content: string | null, cardId: string): string | null {
    if (!content) return null;
    let doc: Record<string, unknown> | null;
    try {
      doc = asRecord(JSON.parse(content));
    } catch {
      return null;
    }
    const cards = Array.isArray(doc?.cards) ? doc.cards : [];
    const card = cards.map(asRecord).find((entry) => entry?.id === cardId);
    if (!card) return null;
    const columns = Array.isArray(doc?.columns) ? doc.columns : [];
    const columnTitle = columns
      .map(asRecord)
      .find((entry) => entry?.id === card.column_id)?.title;
    const description = typeof card.description === 'string' ? card.description : '';
    const summary = JSON.stringify({
      id: card.id,
      title: card.title,
      column_id: card.column_id,
      ...(typeof columnTitle === 'string' ? { column: columnTitle } : {}),
      ...(card.type ? { type: card.type } : {}),
      ...(card.assignee ? { assignee: card.assignee } : {}),
      ...(card.priority ? { priority: card.priority } : {}),
      ...(Array.isArray(card.tags) ? { tags: card.tags.slice(0, 12) } : {}),
      ...(Array.isArray(card.links) ? { links: card.links.slice(0, 8) } : {}),
      description: description.length > 600 ? `${description.slice(0, 597)}...` : description,
    });
    return summary.length > 1_500 ? `${summary.slice(0, 1_497)}...` : summary;
  }

  private async handleComment(
    agent: AgentEntryConfig,
    artifact: ArtifactSummary,
    comment: CommentRecord,
    allComments: CommentRecord[],
    artifactContent: string | null = null,
  ): Promise<void> {
    this.log('info', 'handling_comment', {
      agent: agent.name,
      slug: artifact.slug,
      commentId: comment.id,
      author: comment.author_email,
    });
    const startedAt = Date.now();
    const startVersion = await this.currentVersionOf(artifact);
    const inflight: InflightEntry = { kind: 'comment', agent: agent.name, slug: artifact.slug, id: comment.id, startedAt };
    this.state.inflight.set(inflightKey(inflight), inflight);
    await this.saveState();
    await this.addReaction(agent, artifact.slug, comment.id, '👀');

    const workKey = workKeyFor(artifact.slug, comment);
    const { entry: session, resumed } = this.prepareSession(agent, workKey, startedAt);
    let stepCount = 0;
    let failedTool: string | undefined;
    let runRecorded = false;
    const finish = (status: RunOutcome['status'], error: string | null = null, usage?: RunnerTokenUsage): RunOutcome => {
      const endedAt = Math.max(Date.now(), startedAt);
      return {
        status,
        error,
        startedAt,
        endedAt,
        durationMs: endedAt - startedAt,
        stepCount,
        ...(usage ? { usage } : {}),
      };
    };

    try {
      // `allComments` was read when this comment was queued. An answer this agent posted to an earlier
      // comment since then must not be mistaken for its answer to this one.
      const commentsAtStart = await this.fetchComments(artifact.slug, agent.name).catch(() => allComments);
      const beforeAgentIds = new Set(
        [...allComments, ...commentsAtStart].filter((entry) => entry.author_via === 'agent').map((entry) => entry.id),
      );
      const thread = buildThreadContext(allComments, comment, {
        // A board card is one conversation across dispatches and hand-offs; elsewhere, the thread is.
        scope: workKey === artifact.slug ? 'thread' : 'card',
        // In a resumed session the agent already saw everything up to its last trigger (and its own reply).
        sinceTs: resumed ? session.lastHandledAt + 1 : undefined,
        maxBytes: agent.max_thread_bytes ?? DEFAULT_MAX_THREAD_BYTES,
        maxMessages: 20,
      });
      const threadMessages = resumed
        ? thread.messages.filter((entry) => !(entry.author_via === 'agent' && this.isReplyFrom(agent, entry as CommentRecord, '')))
        : thread.messages;
      const cardId = boardCardIdOf(comment);
      const anchorQuote = typeof comment.anchor?.quote === 'string' ? comment.anchor.quote : null;
      const prompt = buildSafeCommentPrompt({
        agentName: agent.name,
        baseUrl: this.baseUrl,
        artifact,
        comment,
        thread: threadMessages,
        ownerEmail: this.ownerEmail,
        allowedAuthors: this.allowedAuthorsFor(agent),
        maxThreadMessages: 20,
        resumedSession: resumed,
        omittedForBudget: thread.omittedForBudget,
        // Follow-up turns stay compact: an unchanged artifact is not described again.
        artifactUnchanged: resumed && session.lastVersion === artifact.current_version,
        anchorQuote,
        cardSummary: cardId ? this.cardSummaryFromBoard(artifactContent, cardId) : null,
      });

      const result = await this.runAgentPrompt(
        agent,
        artifact.slug,
        prompt,
        session,
        comment.id,
        (event) => {
          if (event.phase === 'working') stepCount += 1;
          this.publishProgress(agent, artifact.slug, comment.id, event.phase, event.detail ?? null);
        },
        workKey,
      );
      stepCount = Math.max(stepCount, result.stepCount);
      failedTool = result.failedTool;
      if (result.aborted) {
        // pi exits 0 after an aborted agent loop; that is a cancellation, not a reply.
        throw new AgentRunError('cancelled', 'Agent run aborted before completing.', undefined, undefined, undefined, 'runner_aborted');
      }
      const afterComments = await this.fetchComments(artifact.slug, agent.name);
      const alreadyReplied = afterComments.some(
        (entry) =>
          entry.author_via === 'agent' &&
          !beforeAgentIds.has(entry.id) &&
          // Other Task Board cards run in parallel, so only this card's (or the artifact's) lane counts.
          (entry.parent_id === comment.id ||
            (this.isReplyFrom(agent, entry, comment.id) && workKeyFor(artifact.slug, entry) === workKey)),
      );
      const blockedTools = result.blockedTools ?? [];
      const blockedCurio = curioToolsFromBlocked(blockedTools);
      if (blockedCurio.length > 0) {
        this.log('warn', 'tools_blocked', {
          agent: agent.name,
          slug: artifact.slug,
          commentId: comment.id,
          tools: blockedTools,
        });
      }
      let effectiveVersion = artifact.current_version;
      if (!alreadyReplied) {
        const replyText = result.replyText.trim();
        if (replyText.length > 0) {
          await this.postAgentComment(
            agent,
            artifact.slug,
            appendBlockedToolsNotice(replyText, blockedCurio),
            { id: comment.id, ...(comment.anchor ? { anchor: comment.anchor } : {}) },
          );
          this.log('info', 'posted_fallback_reply', {
            agent: agent.name,
            slug: artifact.slug,
            parentId: comment.id,
          });
        } else {
          // No reply text and no self-posted reply: check whether the run actually changed anything.
          this.invalidateArtifactCache(artifact.slug);
          const fresh = await this.fetchArtifactSummary(artifact.slug);
          const freshVersion = fresh?.current_version ?? startVersion;
          effectiveVersion = freshVersion;
          let replyBody: string | null = null;
          if (freshVersion !== startVersion) {
            const claimed = fresh != null && freshVersion > startVersion && this.versionPublishedByAgent(fresh, agent.name, startedAt);
            replyBody = claimed
              ? `Updated the artifact to v${freshVersion}.`
              : `Finished without a written reply. The artifact is now v${freshVersion}.`;
          } else if (await this.agentProposalStagedSince(artifact.slug, startedAt)) {
            replyBody = 'Finished without a written reply. A proposed edit was staged for review.';
          }
          if (replyBody !== null) {
            await this.postAgentComment(
              agent,
              artifact.slug,
              appendBlockedToolsNotice(replyBody, blockedCurio),
              { id: comment.id, ...(comment.anchor ? { anchor: comment.anchor } : {}) },
            );
            this.log('info', 'posted_fallback_reply', {
              agent: agent.name,
              slug: artifact.slug,
              parentId: comment.id,
            });
          } else if (blockedCurio.length > 0) {
            throw new AgentRunError('no_change', blockedToolsNotice(blockedCurio));
          } else {
            throw new AgentRunError(
              'no_change',
              fresh ? 'The agent finished without a reply or a change.' : 'The agent finished without a reply.',
            );
          }
        }
      } else {
        this.log('info', 'comment_handled', { agent: agent.name, slug: artifact.slug, commentId: comment.id, alreadyReplied });
      }

      session.turns += 1;
      session.lastHandledAt = Math.max(session.lastHandledAt, comment.created_at ?? startedAt);
      session.lastVersion = effectiveVersion;
      session.contextTokens = this.estimateContextTokens(session, result, prompt);
      this.state.inflight.delete(inflightKey(inflight));
      await this.saveState();
      // The run may have edited the artifact: the next inspection must see the new version.
      this.invalidateArtifactCache(artifact.slug);

      await this.drainProgress(comment.id);
      const run = finish('done', null, result.usage);
      this.publishProgress(agent, artifact.slug, comment.id, 'done', `${run.stepCount} steps in ${formatDuration(run.durationMs)}`);
      // Terminal bookkeeping runs in parallel only after the reply and state persistence succeed,
      // so ✅ never appears before the reply comment is visible.
      await Promise.allSettled([
        this.addReaction(agent, artifact.slug, comment.id, '✅'),
        this.removeReaction(agent, artifact.slug, comment.id, '👀'),
        this.recordRun(agent, artifact.slug, comment.id, run),
      ]);
      runRecorded = true;
      await this.drainProgress(comment.id);
    } catch (error) {
      // A failed or interrupted run may still have edited the artifact before stopping.
      this.invalidateArtifactCache(artifact.slug);
      await this.drainProgress(comment.id);
      if (error instanceof AgentRunError && error.reason === 'cancelled') {
        const interrupted = error.abortReason === 'supervisor_stopping';
        if (interrupted) {
          // Keep the inflight entry: the next start re-drives this comment.
          await this.recordRun(agent, artifact.slug, comment.id, finish('error', formatSafeRunError({ interrupted: true })));
        } else {
          this.state.inflight.delete(inflightKey(inflight));
          await this.saveState();
          await Promise.allSettled([
            this.recordRun(agent, artifact.slug, comment.id, finish('cancelled')),
            this.removeReaction(agent, artifact.slug, comment.id, '👀'),
          ]);
        }
        this.publishProgress(agent, artifact.slug, comment.id, 'cancelled');
        await this.drainProgress(comment.id);
        if (interrupted) await this.removeReaction(agent, artifact.slug, comment.id, '👀');
        this.log('info', interrupted ? 'run_interrupted' : 'run_cancelled', {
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
      this.state.inflight.delete(inflightKey(inflight));
      await this.saveState();
      const run = finish('error', this.describeFailure(error, Date.now() - startedAt, agent.runner, failedTool));
      // A completed run's summary stays as recorded; a failed follow-up must not overwrite it.
      if (!runRecorded) await this.recordRun(agent, artifact.slug, comment.id, run);
      this.publishProgress(
        agent,
        artifact.slug,
        comment.id,
        'error',
        runRecorded ? 'Posting the reply failed after the run completed.' : run.error,
      );
      await Promise.allSettled([
        this.drainProgress(comment.id),
        this.addReaction(agent, artifact.slug, comment.id, '❌'),
        this.removeReaction(agent, artifact.slug, comment.id, '👀'),
      ]);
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
    const startedAt = Date.now();
    const startVersion = await this.currentVersionOf(artifact);
    const inflight: InflightEntry = { kind: 'edit', agent: agent.name, slug: artifact.slug, id: req.id, startedAt };
    this.state.inflight.set(inflightKey(inflight), inflight);
    await this.saveState();
    const { entry: session } = this.prepareSession(agent, artifact.slug, startedAt);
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
    const beforeComments = await this.fetchComments(artifact.slug, agent.name).catch(() => []);
    const beforeAgentIds = new Set(beforeComments.filter((entry) => entry.author_via === 'agent').map((entry) => entry.id));
    let failedTool: string | undefined;
    let runFinished = false;
    try {
      const result = await this.runAgentPrompt(agent, artifact.slug, prompt, session);
      runFinished = true;
      failedTool = result.failedTool;
      const blockedTools = result.blockedTools ?? [];
      const blockedCurio = curioToolsFromBlocked(blockedTools);
      if (blockedCurio.length > 0) {
        this.log('warn', 'tools_blocked', {
          agent: agent.name,
          slug: artifact.slug,
          requestId: req.id,
          tools: blockedTools,
        });
      }
      this.invalidateArtifactCache(artifact.slug);
      const fresh = await this.fetchArtifactSummary(artifact.slug);
      const freshVersion = fresh?.current_version ?? startVersion;
      const openIds = await this.openEditRequestIds(artifact.slug);
      // Only a confirmed open request on a confirmed unchanged artifact is reported as incomplete.
      const incomplete = fresh !== null && openIds?.has(req.id) === true && freshVersion === startVersion;
      const replyText = result.replyText.trim();
      const afterComments = await this.fetchComments(artifact.slug, agent.name).catch(() => []);
      const alreadyReplied = afterComments.some(
        (entry) =>
          entry.author_via === 'agent' &&
          !beforeAgentIds.has(entry.id) &&
          this.isReplyFrom(agent, entry, ''),
      );
      if (!result.aborted) {
        if (incomplete) {
          this.log('warn', 'edit_request_incomplete', {
            agent: agent.name,
            slug: artifact.slug,
            requestId: req.id,
            version: freshVersion,
          });
          if (!alreadyReplied) {
            // Keep the agent's own words: it may be asking a question or explaining a refusal.
            const status = (await this.agentProposalStagedSince(artifact.slug, startedAt))
              ? 'A proposed edit is waiting for review. The edit request stays open until it is merged.'
              : `The edit request is still open and the artifact is unchanged at v${freshVersion}.`;
            await this.postAgentComment(
              agent,
              artifact.slug,
              appendBlockedToolsNotice(replyText ? `${replyText}\n\n(${status})` : status, blockedCurio),
            );
          }
        } else if (!alreadyReplied && replyText.length > 0) {
          await this.postAgentComment(agent, artifact.slug, appendBlockedToolsNotice(replyText, blockedCurio));
        }
      }
      session.turns += 1;
      session.lastHandledAt = Math.max(session.lastHandledAt, req.created_at ?? startedAt);
      session.lastVersion = Math.max(startVersion, freshVersion);
      session.contextTokens = this.estimateContextTokens(session, result, prompt);
      this.state.inflight.delete(inflightKey(inflight));
      await this.saveState();
      this.log('info', 'edit_request_handled', {
        agent: agent.name,
        slug: artifact.slug,
        requestId: req.id,
        ...(incomplete ? { incomplete: true } : {}),
      });
    } catch (error) {
      if (error instanceof AgentRunError && error.reason === 'cancelled' && error.abortReason === 'supervisor_stopping') {
        this.log('info', 'edit_request_interrupted', { agent: agent.name, slug: artifact.slug, requestId: req.id });
        return;
      }
      this.state.inflight.delete(inflightKey(inflight));
      await this.saveState();
      // After a finished run only the bookkeeping or the reply failed; that is logged, not blamed on the edit.
      if (!runFinished) {
        await this.notifyEditRequestFailure(
          agent,
          artifact.slug,
          req.id,
          this.describeFailure(error, Date.now() - startedAt, agent.runner, failedTool),
          startVersion,
        );
      }
      throw error;
    }
  }
}
