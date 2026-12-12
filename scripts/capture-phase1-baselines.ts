/**
 * Phase 1 performance baselines (curio-assessment.md, item 1.7).
 *
 * Boots an isolated Curio instance in this process: SQLite in a private temporary directory,
 * local auth, a real loopback HTTP listener, a mock OpenAI-compatible upstream, and the real
 * export worker running in queue mode. It seeds deterministic fixtures (a small Markdown doc,
 * a large multi-file React bundle, and a 101-item library), measures the Phase 1 read, export,
 * metering and reconnection paths, and prints every measurement as a distribution with its
 * sample count and p50/p95.
 *
 *   pnpm exec tsx scripts/capture-phase1-baselines.ts [--warm N] [--cold N] [--export N] [--ai N] [--revoke N] [--json]
 *   pnpm exec tsx scripts/capture-phase1-baselines.ts --check      # capture, then validate the report
 *
 * Labels are metric names only. The report never carries a title, slug, prompt, completion,
 * content, email, user id, token, or cookie, and `--check` proves that for the report,
 * `/metrics`, the structured log, and the audit rows alike.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { createRequire } from 'node:module';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import * as os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { loadConfig, type AppConfig } from '../apps/server/src/config.js';
import { createDatabase, runMigrations, type Db, type Queryable } from '../apps/server/src/db/index.js';
import { createApp, type CurioApp } from '../apps/server/src/index.js';
import type { Logger } from '../apps/server/src/logger.js';
import { utcDay } from '../apps/server/src/services/aiComplete.js';
import type { BrokerEvent } from '../apps/server/src/services/broker.js';
import { createCurioServer, shutdownServer } from '../apps/server/src/server.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const WORKER_ENTRY = path.join(ROOT, 'apps/export-worker/src/index.ts');
/** Requests carry this origin; the listener itself binds a random loopback port. */
const ORIGIN = 'http://localhost:3000';
const SCHEMA = 'curio.phase1-baselines/v1';
const LIBRARY_SIZE = 101;
/** Page size of MCP `resources/list` (the server's own). */
const MCP_PAGE_SIZE = 50;
/** Unrecorded calls made before the warm samples of each operation (JIT and plan warm-up). */
const WARMUP_CALLS = 5;
const WAIT_MS = 15_000;

type Sql = Parameters<Queryable['run']>[0];

/* ---------------------------------------------------------------------------------------------- */
/* Options                                                                                         */
/* ---------------------------------------------------------------------------------------------- */

interface Options {
  /** Recorded warm (steady-state) samples per operation. */
  warm: number;
  /** Cold samples: each starts a fresh application instance on the seeded database. */
  cold: number;
  /** Bulk export runs. */
  exportRuns: number;
  /** Scripted `ai.complete` calls. */
  aiCalls: number;
  /** Token revocations observed. */
  revocations: number;
  /** Print the raw JSON report instead of the Markdown summary. */
  json: boolean;
  /** Validate the captured report and exit non-zero on any violation. */
  check: boolean;
}

const DEFAULTS: Options = { warm: 30, cold: 5, exportRuns: 3, aiCalls: 24, revocations: 10, json: false, check: false };

function parseOptions(argv: string[]): Options {
  const options: Options = { ...DEFAULTS };
  const count = (flag: string | undefined, value: string | undefined): number => {
    const parsed = Number(value);
    if (!Number.isInteger(parsed) || parsed < 1) throw new Error(`${flag} needs a positive integer, received "${value ?? ''}".`);
    return parsed;
  };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    switch (flag) {
      case '--warm': options.warm = count(flag, argv[index + 1]); index += 1; break;
      case '--cold': options.cold = count(flag, argv[index + 1]); index += 1; break;
      case '--export': options.exportRuns = count(flag, argv[index + 1]); index += 1; break;
      case '--ai': options.aiCalls = count(flag, argv[index + 1]); index += 1; break;
      case '--revoke': options.revocations = count(flag, argv[index + 1]); index += 1; break;
      case '--json': options.json = true; break;
      case '--check': options.check = true; break;
      default: throw new Error(`Unknown argument "${flag ?? ''}". Use --warm, --cold, --export, --ai, --revoke, --json or --check.`);
    }
  }
  return options;
}

/* ---------------------------------------------------------------------------------------------- */
/* Distributions and the report schema                                                             */
/* ---------------------------------------------------------------------------------------------- */

type Unit = 'ms' | 'bytes' | 'statements' | 'tokens';

interface Distribution {
  unit: Unit;
  samples: number;
  min: number;
  p50: number;
  p95: number;
  max: number;
}

/** Nearest-rank percentile: the value at rank `ceil(p * n)` of the ascending samples. */
function percentile(sorted: readonly number[], fraction: number): number {
  const rank = Math.max(1, Math.ceil(fraction * sorted.length));
  return sorted[Math.min(rank, sorted.length) - 1]!;
}

function distribution(unit: Unit, values: readonly number[]): Distribution {
  if (values.length === 0) throw new Error('A distribution needs at least one sample.');
  const sorted = [...values].sort((a, b) => a - b);
  // Sub-millisecond operations keep two decimals; every other unit is a whole number.
  const places = unit === 'ms' ? 2 : 0;
  const round = (value: number): number => Number(value.toFixed(places));
  return {
    unit,
    samples: values.length,
    min: round(sorted[0]!),
    p50: round(percentile(sorted, 0.5)),
    p95: round(percentile(sorted, 0.95)),
    max: round(sorted.at(-1)!),
  };
}

interface Report {
  schema: typeof SCHEMA;
  captured_at: string;
  environment: Record<string, string | number>;
  fixtures: Record<string, Record<string, number>>;
  samples: Record<string, number>;
  metrics: Record<string, Distribution>;
  counts: Record<string, number>;
  flags: Record<string, boolean>;
}

/** Every metric the runner publishes: `--check` fails when one is missing. */
const REQUIRED_METRICS = [
  'startup.app_start_ms',
  'seed.library_item_create_ms',
  'seed.large_bundle_create_ms',
  'list.rest.cold_ms',
  'list.rest.warm_ms',
  'list.rest.sql_statements',
  'list.rest.request_bytes',
  'list.rest.response_bytes',
  'list.mcp_resources.cold_ms',
  'list.mcp_resources.warm_ms',
  'list.mcp_resources.sql_statements',
  'list.mcp_resources.request_bytes',
  'list.mcp_resources.response_bytes',
  'list.mcp_curio_list.warm_ms',
  'list.mcp_curio_list.sql_statements',
  'list.mcp_curio_list.response_bytes',
  'list.mcp_tools_list.response_bytes',
  'read.rest.small.metadata_ms',
  'read.rest.small.full_ms',
  'read.rest.small.metadata_sql_statements',
  'read.rest.small.full_sql_statements',
  'read.rest.small.request_bytes',
  'read.rest.small.metadata_response_bytes',
  'read.rest.small.full_response_bytes',
  'read.rest.large.metadata_ms',
  'read.rest.large.full_ms',
  'read.rest.large.metadata_sql_statements',
  'read.rest.large.full_sql_statements',
  'read.rest.large.request_bytes',
  'read.rest.large.metadata_response_bytes',
  'read.rest.large.full_response_bytes',
  'read.mcp_get.small.metadata_ms',
  'read.mcp_get.small.full_ms',
  'read.mcp_get.small.metadata_response_bytes',
  'read.mcp_get.small.full_response_bytes',
  'read.mcp_get.large.metadata_ms',
  'read.mcp_get.large.full_ms',
  'read.mcp_get.large.metadata_response_bytes',
  'read.mcp_get.large.full_response_bytes',
  'read.mcp_resource.small.response_bytes',
  'read.mcp_resource.large.response_bytes',
  'export.bulk.total_ms',
  'export.bulk.queue_ms',
  'export.bulk.worker_ms',
  'export.bulk.response_bytes',
  'export.bulk.sql_statements',
  'ai.complete_ms',
  'ai.discrepancy_abs_tokens',
  'ai.input_estimate_error_abs_tokens',
  'sse.ready_cold_ms',
  'sse.ready_warm_ms',
  'sse.event_delivery_ms',
  'sse.shutdown_notice_ms',
  'mcp.reinitialize_ms',
  'mcp.revocation_ms',
] as const;

const REQUIRED_COUNTS = [
  'library.artifacts',
  'mcp.resources_pages',
  'mcp.resources_listed',
  'mcp.resources_unique',
  'export.items',
  'export.zip_entries',
  'export.zip_unique_entries',
  'export.audited',
  'ai.calls',
  'ai.discrepancies',
  'ai.settled_over_reservation',
  'ai.settled_under_reservation',
  'ai.estimated_settlements',
  'ai.upstream_reported',
] as const;

const REQUIRED_FLAGS = [
  'mcp.resources_enumerated_once',
  'read.rest.metadata_sql_matches_full',
  'export.zip_complete',
  'export.audit_complete',
  'ai.ledger_matches_audit',
  'ai.metrics_counters_match',
  'sse.reconnect_receives_events',
  'mcp.revoked_token_refused',
  'mcp.resubscribe_after_revoke',
] as const;

function unitOf(metric: string): Unit | null {
  if (metric.endsWith('_ms')) return 'ms';
  if (metric.endsWith('_bytes')) return 'bytes';
  if (metric.endsWith('_sql_statements')) return 'statements';
  if (metric.endsWith('_tokens')) return 'tokens';
  return null;
}

/* ---------------------------------------------------------------------------------------------- */
/* Sensitive-label sentinels                                                                       */
/* ---------------------------------------------------------------------------------------------- */

/**
 * Text that must never reach output. Three scopes:
 *  - `content`: titles, prompts, completions and payload markers — forbidden everywhere;
 *  - `identifiers`: slugs and user ids — forbidden in metric output and in info-level logs
 *    (a debug-level request line names the request path, and audit rows carry ids by design);
 *  - `secrets`: cookies, tokens and keys — forbidden everywhere.
 */
class Sentinels {
  readonly content = new Set<string>();
  readonly identifiers = new Set<string>();
  readonly secrets = new Set<string>();
  private readonly all = (...sets: Set<string>[]): string[] => [...new Set(sets.flatMap((set) => [...set]))];
  readonly forMetrics = (): string[] => this.all(this.content, this.identifiers, this.secrets);
  readonly forInfoLog = (): string[] => this.all(this.content, this.identifiers, this.secrets);
  readonly forDebugLog = (): string[] => this.all(this.content, this.secrets);
  readonly forAudit = (): string[] => this.all(this.content, this.secrets);
}

function foundIn(text: string, needles: readonly string[]): string[] {
  return needles.filter((needle) => text.includes(needle));
}

/* ---------------------------------------------------------------------------------------------- */
/* Harness                                                                                         */
/* ---------------------------------------------------------------------------------------------- */

interface Instance {
  curio: CurioApp;
  server: Server;
  baseUrl: string;
  startMs: number;
  /** Clock reading of the latest broker publish, taken where the server publishes. */
  publishedAt: number | null;
}

interface Session {
  cookie: string;
  userId: string;
  email: string;
}

function harnessEnv(dir: string, modelBaseUrl: string): NodeJS.ProcessEnv {
  return {
    NODE_ENV: 'test',
    HOST: '127.0.0.1',
    BASE_URL: ORIGIN,
    SQLITE_PATH: path.join(dir, 'curio.db'),
    SESSION_SECRET: 'phase1-baseline-session-secret-32-bytes',
    AUTH_MODE: 'local',
    LOG_LEVEL: 'silent',
    ASSETS_DIR: path.join(dir, 'assets'),
    EMAIL_SINK_DIR: path.join(dir, 'mail'),
    // The production-shaped export path: a shared queue drained by a long-running worker.
    EXPORT_WORKER_MODE: 'queue',
    EXPORT_QUEUE_DIR: path.join(dir, 'export-queue'),
    EXPORT_WORKER_TIMEOUT_MS: '60000',
    CAP_AI_COMPLETE: 'true',
    MODEL_BASE_URL: modelBaseUrl,
    MODEL_API_KEY: 'phase1-baseline-upstream-key',
    MODEL_MODEL: 'phase1-baseline-model',
    USER_DAILY_TOKENS: '1000000',
  };
}

/**
 * Count every statement the adapter executes, standalone or inside a transaction, by
 * shadowing the methods request paths call. The repository is handed this same object.
 */
function instrumentStatements(db: Db): { count: () => number } {
  let statements = 0;
  const counted = (target: Queryable): Queryable => ({
    all: async <T = Record<string, unknown>>(query: Sql): Promise<T[]> => {
      statements += 1;
      return target.all<T>(query);
    },
    get: async <T = Record<string, unknown>>(query: Sql): Promise<T | undefined> => {
      statements += 1;
      return target.get<T>(query);
    },
    run: async (query: Sql) => {
      statements += 1;
      return target.run(query);
    },
    exec: async (sqlText: string) => {
      statements += 1;
      return target.exec(sqlText);
    },
  });
  Object.assign(
    db,
    counted({ all: db.all.bind(db), get: db.get.bind(db), run: db.run.bind(db), exec: db.exec.bind(db) }),
  );
  const transaction = db.transaction.bind(db);
  db.transaction = (fn, options) => transaction((tx) => fn(counted(tx)), options);
  return { count: () => statements };
}

/** Records every level verbatim, before any redaction, so the scan sees the raw fields. */
function capturingLogger(lines: string[]): Logger {
  const make = (): Logger => ({
    debug: (message, fields) => lines.push(`debug ${message} ${JSON.stringify(fields ?? {})}`),
    info: (message, fields) => lines.push(`info ${message} ${JSON.stringify(fields ?? {})}`),
    warn: (message, fields) => lines.push(`warn ${message} ${JSON.stringify(fields ?? {})}`),
    error: (message, fields) => lines.push(`error ${message} ${JSON.stringify(fields ?? {})}`),
    child: () => make(),
  });
  return make();
}

async function timed<T>(run: () => Promise<T>): Promise<{ result: T; ms: number }> {
  const started = performance.now();
  const result = await run();
  return { result, ms: performance.now() - started };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function bytesOf(text: string): number {
  return Buffer.byteLength(text, 'utf8');
}

/** Size of a message head as sent or received on the wire, CRLF line endings included. */
function headBytes(startLine: string, headers: Record<string, string>, body = ''): number {
  const lines = Object.entries(headers).map(([name, value]) => `${name}: ${value}\r\n`);
  return bytesOf(`${startLine}\r\n${lines.join('')}\r\n${body}`);
}

interface HttpOptions {
  cookie?: string;
  token?: string;
  body?: unknown;
  accept?: string;
}

interface HttpReply {
  status: number;
  ms: number;
  /** The request as sent: method line, headers, and body. */
  requestBytes: number;
  /** The response as received: status line, headers, and body. */
  responseBytes: number;
  headers: Headers;
  text: string;
  json: <T>(): T;
}

/** One request over the loopback listener, timed to the last byte of the body. */
async function http(instance: Instance, method: string, pathname: string, options: HttpOptions = {}): Promise<HttpReply> {
  const headers: Record<string, string> = { host: new URL(instance.baseUrl).host, accept: options.accept ?? 'application/json' };
  if (options.cookie) {
    // Browser-session mutations present the app origin; the cookie rides along.
    headers.origin = ORIGIN;
    headers.cookie = `curio_session=${options.cookie}`;
  }
  if (options.token) headers.authorization = `Bearer ${options.token}`;
  let payload: string | undefined;
  if (options.body !== undefined) {
    headers['content-type'] = 'application/json';
    payload = JSON.stringify(options.body);
  }
  const requestBytes = headBytes(`${method} ${pathname} HTTP/1.1`, headers, payload);
  const { result: response, ms } = await timed(() =>
    fetch(`${instance.baseUrl}${pathname}`, { method, headers, body: payload, redirect: 'manual' }),
  );
  const text = await response.text();
  return {
    status: response.status,
    ms,
    requestBytes,
    responseBytes: headBytes(`HTTP/1.1 ${response.status}`, Object.fromEntries(response.headers), text),
    headers: response.headers,
    text,
    json: <T>(): T => JSON.parse(text) as T,
  };
}

/** Binary download: the body is returned as bytes (ZIP archives). */
async function httpBytes(instance: Instance, method: string, pathname: string, options: HttpOptions): Promise<HttpReply & { bytes: Buffer }> {
  const head = await http(instance, method, pathname, options);
  const response = await fetch(`${instance.baseUrl}${pathname}`, {
    method,
    headers: {
      host: new URL(instance.baseUrl).host,
      origin: ORIGIN,
      cookie: `curio_session=${options.cookie ?? ''}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify(options.body ?? {}),
  });
  const bytes = Buffer.from(await response.arrayBuffer());
  return { ...head, status: response.status, bytes };
}

async function signIn(instance: Instance, email: string): Promise<Session> {
  const reply = await http(instance, 'POST', '/auth/local-login', { body: { email } });
  if (reply.status !== 200) throw new Error(`Local sign-in answered HTTP ${reply.status}.`);
  const cookie = /curio_session=([^;]+)/.exec(reply.headers.get('set-cookie') ?? '')?.[1];
  const userId = (await instance.curio.deps.repo.findUserByEmail(email))?.id;
  if (!cookie || !userId) throw new Error('Local sign-in set no session.');
  return { cookie, userId, email };
}

interface Created {
  slug: string;
  ms: number;
}

async function createArtifact(
  instance: Instance,
  session: Session,
  body: Record<string, unknown>,
  what: string,
): Promise<Created> {
  const reply = await http(instance, 'POST', '/api/v1/artifacts', { cookie: session.cookie, body });
  if (reply.status !== 201) throw new Error(`Creating ${what} answered HTTP ${reply.status}: ${reply.text.slice(0, 200)}`);
  return { slug: reply.json<{ slug: string }>().slug, ms: reply.ms };
}

async function mintToken(instance: Instance, session: Session, name: string, scopes: string[]): Promise<{ token: string; id: string }> {
  const reply = await http(instance, 'POST', '/api/v1/tokens', { cookie: session.cookie, body: { name, scopes } });
  if (reply.status !== 201) throw new Error(`Minting an API token answered HTTP ${reply.status}.`);
  const created = reply.json<{ token: string; token_record: { id: string } }>();
  return { token: created.token, id: created.token_record.id };
}

/** A Streamable HTTP MCP session (JSON responses) over the loopback listener. */
class McpSession {
  private rpcId = 0;
  private sessionId: string | null = null;

  constructor(
    private readonly instance: Instance,
    private readonly token: string,
  ) {}

  private async post(method: string, params: Record<string, unknown> | undefined): Promise<HttpReply> {
    const headers: Record<string, string> = {
      host: new URL(this.instance.baseUrl).host,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...(this.sessionId ? { 'mcp-session-id': this.sessionId } : {}),
    };
    this.rpcId += 1;
    const payload = JSON.stringify({ jsonrpc: '2.0', id: this.rpcId, method, ...(params ? { params } : {}) });
    const requestBytes = headBytes('POST /mcp HTTP/1.1', { ...headers, authorization: `Bearer ${this.token}` }, payload);
    const { result: response, ms } = await timed(() =>
      fetch(`${this.instance.baseUrl}/mcp`, {
        method: 'POST',
        headers: { ...headers, authorization: `Bearer ${this.token}` },
        body: payload,
      }),
    );
    const assigned = response.headers.get('mcp-session-id');
    if (assigned) this.sessionId = assigned;
    const text = await response.text();
    return {
      status: response.status,
      ms,
      requestBytes,
      responseBytes: headBytes(`HTTP/1.1 ${response.status}`, Object.fromEntries(response.headers), text),
      headers: response.headers,
      text,
      json: <T>(): T => JSON.parse(text) as T,
    };
  }

  async initialize(): Promise<HttpReply> {
    const reply = await this.post('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'phase1-baselines', version: '1.0.0' },
    });
    if (reply.status !== 200 || !this.sessionId) throw new Error(`MCP initialize answered HTTP ${reply.status}.`);
    return reply;
  }

  async call(method: string, params: Record<string, unknown> = {}): Promise<HttpReply & { result: Record<string, unknown> }> {
    const reply = await this.post(method, params);
    const body = reply.json<{ result?: Record<string, unknown>; error?: unknown }>();
    if (reply.status !== 200 || !body.result || body.error) {
      throw new Error(`MCP ${method} failed (HTTP ${reply.status}): ${reply.text.slice(0, 200)}`);
    }
    return { ...reply, result: body.result };
  }

  /** End the session the way a client does; the server forgets it and its subscriptions. */
  async close(): Promise<void> {
    if (!this.sessionId) return;
    const response = await fetch(`${this.instance.baseUrl}/mcp`, {
      method: 'DELETE',
      headers: { authorization: `Bearer ${this.token}`, 'mcp-session-id': this.sessionId },
    });
    await response.arrayBuffer();
  }
}

interface SseFrame {
  event: string;
  data: string;
  /** Clock reading when the client parsed the frame. */
  at: number;
}

/** Minimal SSE consumer: records frames with their arrival times and resolves named waits. */
class SseReader {
  private readonly reader: ReadableStreamDefaultReader<Uint8Array>;
  private buffer = '';
  private finished = false;
  private ending: Promise<void> | null = null;
  private readonly waiters: { event: string; resolve: (frame: SseFrame) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }[] = [];
  readonly frames: SseFrame[] = [];

  private constructor(body: ReadableStream<Uint8Array>) {
    this.reader = body.getReader();
    void this.pump();
  }

  static async open(instance: Instance, pathname: string, cookie: string): Promise<SseReader> {
    const response = await fetch(`${instance.baseUrl}${pathname}`, {
      headers: { cookie: `curio_session=${cookie}`, accept: 'text/event-stream' },
    });
    if (response.status !== 200 || !response.body) throw new Error(`SSE ${pathname} answered HTTP ${response.status}.`);
    return new SseReader(response.body);
  }

  private async pump(): Promise<void> {
    const decoder = new TextDecoder();
    try {
      for (;;) {
        const chunk = await this.reader.read();
        if (chunk.done) break;
        this.buffer += decoder.decode(chunk.value, { stream: true });
        let boundary = this.buffer.indexOf('\n\n');
        while (boundary !== -1) {
          this.emit(this.buffer.slice(0, boundary));
          this.buffer = this.buffer.slice(boundary + 2);
          boundary = this.buffer.indexOf('\n\n');
        }
      }
    } catch {
      // Cancelled by the client or closed by the server.
    } finally {
      this.finished = true;
    }
  }

  private emit(raw: string): void {
    const frame: SseFrame = { event: 'message', data: '', at: performance.now() };
    for (const line of raw.split('\n')) {
      if (line.startsWith('event:')) frame.event = line.slice(6).trim();
      else if (line.startsWith('data:')) frame.data += line.slice(5).trimStart();
    }
    this.frames.push(frame);
    for (const waiter of [...this.waiters]) {
      if (waiter.event !== frame.event) continue;
      this.waiters.splice(this.waiters.indexOf(waiter), 1);
      clearTimeout(waiter.timer);
      waiter.resolve(frame);
    }
  }

  /** The next frame named `event` (one already recorded resolves immediately). */
  waitFor(event: string, timeoutMs = WAIT_MS): Promise<SseFrame> {
    const existing = this.frames.find((frame) => frame.event === event);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const waiter = {
        event,
        resolve,
        reject,
        timer: setTimeout(() => {
          this.waiters.splice(this.waiters.indexOf(waiter), 1);
          reject(new Error(`Timed out waiting for the SSE "${event}" frame.`));
        }, timeoutMs),
      };
      this.waiters.push(waiter);
    });
  }

  /** Resolves once the server has ended the stream. */
  get ended(): Promise<void> {
    this.ending ??= new Promise((resolve) => {
      const poll = (): void => (this.finished ? resolve() : setTimeout(poll, 2));
      poll();
    });
    return this.ending;
  }

  async cancel(): Promise<void> {
    await this.reader.cancel().catch(() => undefined);
    this.finished = true;
  }
}

/** Open the live-update stream, wait for its `ready` frame, and report how long that took. */
async function openEvents(instance: Instance, cookie: string, slug: string): Promise<{ reader: SseReader; ms: number }> {
  const started = performance.now();
  const reader = await SseReader.open(instance, `/api/artifacts/${slug}/events`, cookie);
  await reader.waitFor('ready');
  return { reader, ms: performance.now() - started };
}

/** Starts a fresh application instance on the seeded database, listening on a random loopback port. */
async function startInstance(db: Db, config: AppConfig, logger: Logger): Promise<Instance> {
  const { result: curio, ms } = await timed(() => createApp({ config, db, logger }));
  const server = createCurioServer(curio);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const instance: Instance = {
    curio,
    server,
    baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    startMs: ms,
    publishedAt: null,
  };
  // Stamp the publish inside the server so delivery is measured from the publish, not a timer.
  const broker = curio.deps.broker;
  const publish = broker.publish.bind(broker);
  broker.publish = (artifactId: string, event: BrokerEvent): void => {
    instance.publishedAt = performance.now();
    publish(artifactId, event);
  };
  return instance;
}

async function stopInstance(instance: Instance): Promise<void> {
  await shutdownServer(instance.server, { timeoutMs: 3_000, logger: instance.curio.deps.logger });
  await instance.curio.deps.collab.close();
  await instance.curio.close();
}

/* ---------------------------------------------------------------------------------------------- */
/* Fixtures                                                                                        */
/* ---------------------------------------------------------------------------------------------- */

const TITLES = {
  small: 'Perf baseline small markdown',
  large: 'Perf baseline large react bundle',
  ai: 'Perf baseline ai playground',
  library: (index: number): string => `Perf baseline library item ${String(index).padStart(3, '0')}`,
};
/** Markers inside fixture payloads, the prompt, and the completion: none may surface in output. */
const CONTENT_MARK = 'BASELINE-CONTENT-SENTINEL';
const PROMPT = 'BASELINE-PROMPT-SENTINEL summarize the fixture in one sentence.';
const COMPLETION_FRAMES = ['Baseline ', 'completion ', 'text.'];
const SMALL_MARKDOWN = [
  '# Small document',
  '',
  `A short Markdown document with a paragraph of plain text containing ${CONTENT_MARK}.`,
  '',
  '## Notes',
  '',
  '- First note',
  '- Second note',
  '- Third note',
  '',
  '```ts',
  'export const answer = 42;',
  '```',
  '',
].join('\n');

function libraryMarkdown(index: number): string {
  return [
    `# ${TITLES.library(index)}`,
    '',
    `Library entry ${index} of ${LIBRARY_SIZE} with body text ${CONTENT_MARK}.`,
    '',
    '- Alpha',
    '- Beta',
    '- Gamma',
  ].join('\n');
}

/**
 * A multi-file React bundle: one `App.tsx` and `panels` panel files of `rows` literal JSX rows
 * each, so the source and the compiled JS are large enough to dominate the version row.
 */
function largeReactBundle(panels: number, rows: number): Record<string, string> {
  const files: Record<string, string> = {
    'App.tsx': [
      ...Array.from({ length: panels }, (_, panel) => `import { Panel${panel} } from './Panel${panel}';`),
      '',
      'export default function App() {',
      '  const panels = [',
      ...Array.from({ length: panels }, (_, panel) => `    Panel${panel},`),
      '  ];',
      '  return (',
      '    <main>',
      '      <h1>Large bundle fixture</h1>',
      `      <p data-testid="perf-summary">{panels.length} panels ${CONTENT_MARK}</p>`,
      '      {panels.map((Panel, index) => (',
      '        <Panel key={index} title={`Panel ${index}`} />',
      '      ))}',
      '    </main>',
      '  );',
      '}',
      '',
    ].join('\n'),
  };
  for (let panel = 0; panel < panels; panel += 1) {
    files[`Panel${panel}.tsx`] = [
      "import { useMemo } from 'react';",
      `export function Panel${panel}({ title }: { title: string }) {`,
      '  const label = useMemo(() => title.trim(), [title]);',
      '  return (',
      '    <section aria-label={label} data-testid="perf-panel">',
      '      <h2>{label}</h2>',
      '      <ul>',
      ...Array.from({ length: rows }, (_, row) => `        <li key={${row}}>baseline-row panel-${panel} row-${row}</li>`),
      '      </ul>',
      '    </section>',
      '  );',
      '}',
      '',
    ].join('\n');
  }
  return files;
}

/* ---------------------------------------------------------------------------------------------- */
/* Mock OpenAI-compatible upstream                                                                 */
/* ---------------------------------------------------------------------------------------------- */

interface AiScenario {
  /** Characters per token of the mock tokenizer; the server's estimate assumes four. */
  charsPerToken: number | null;
  usage: 'reported' | 'omitted' | 'malformed';
  /** Output tokens the upstream reports; `overrun` reports more than the request allows. */
  output: number | 'overrun';
}

/**
 * One round of calls covers every scenario once, so the ledger sees over- and under-estimates,
 * an output that exceeds its allowance, and streams with no usable usage block.
 */
const AI_SCENARIOS: AiScenario[] = [
  { charsPerToken: 4, usage: 'reported', output: 12 },
  { charsPerToken: 3, usage: 'reported', output: 12 },
  { charsPerToken: 6, usage: 'reported', output: 12 },
  { charsPerToken: 4, usage: 'reported', output: 'overrun' },
  { charsPerToken: 4, usage: 'omitted', output: 12 },
  { charsPerToken: 4, usage: 'malformed', output: 12 },
];

/** The mock's own tokenizer for a chat request: framing per message plus role and text tokens. */
function mockPromptTokens(messages: { role: string; content: string }[], charsPerToken: number): number {
  return messages.reduce((total, message) => total + 4 + Math.ceil(message.role.length / 4) + Math.ceil(message.content.length / charsPerToken), 3);
}

/** Upstream server that answers `/chat/completions` with scripted streaming usage blocks. */
async function startMockModel(): Promise<{ baseUrl: string; requests: Record<string, unknown>[]; close: () => Promise<void> }> {
  const requests: Record<string, unknown>[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      if (!req.url?.endsWith('/chat/completions')) {
        res.writeHead(404).end();
        return;
      }
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
        messages?: { role: string; content: string }[];
        max_tokens?: number;
      };
      const scenario = AI_SCENARIOS[requests.length % AI_SCENARIOS.length]!;
      requests.push(body);
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      const allowance = typeof body.max_tokens === 'number' ? body.max_tokens : 1024;
      const output = scenario.output === 'overrun' ? allowance + 30 : scenario.output;
      for (const frame of COMPLETION_FRAMES) res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: frame } }] })}\n\n`);
      if (scenario.usage === 'reported') {
        const promptTokens = mockPromptTokens(body.messages ?? [], scenario.charsPerToken ?? 4);
        res.write(`data: ${JSON.stringify({ choices: [{ delta: {} }], usage: { prompt_tokens: promptTokens, completion_tokens: output, total_tokens: promptTokens + output } })}\n\n`);
      } else if (scenario.usage === 'malformed') {
        res.write(`data: ${JSON.stringify({ choices: [{ delta: {} }], usage: { prompt_tokens: 'unknown', completion_tokens: null } })}\n\n`);
      }
      res.write('data: [DONE]\n\n');
      res.end();
    })().catch(() => res.destroy());
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    requests,
    close: () => new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
}

/* ---------------------------------------------------------------------------------------------- */
/* Export worker (queue mode)                                                                      */
/* ---------------------------------------------------------------------------------------------- */

interface WorkerLog {
  msg: string;
  duration_ms?: number;
  bytes?: number;
}

/** Entry names of a ZIP archive, read from its central directory (no archive library needed). */
function zipEntries(zip: Buffer): string[] {
  const signature = Buffer.from([0x50, 0x4b, 0x01, 0x02]);
  const names: string[] = [];
  let offset = 0;
  for (;;) {
    const index = zip.indexOf(signature, offset);
    if (index === -1) return names;
    const nameLength = zip.readUInt16LE(index + 28);
    const extraLength = zip.readUInt16LE(index + 30);
  const commentLength = zip.readUInt16LE(index + 32);
    names.push(zip.subarray(index + 46, index + 46 + nameLength).toString('utf8'));
    offset = index + 43 + nameLength + extraLength + commentLength;
  }
}

/** The long-running export worker draining the shared queue, with its structured log parsed. */
class ExportWorker {
  private readonly waiters: { msg: string; resolve: (entry: WorkerLog) => void }[] = [];
  private readonly finished: WorkerLog[] = [];
  private buffer = '';
  private child: ChildProcess | null = null;

  constructor(private readonly queueDir: string) {}

  private handle(line: string): void {
    let entry: WorkerLog;
    try {
      entry = JSON.parse(line) as WorkerLog;
    } catch {
      return;
    }
    if (entry.msg === 'export_job_finished') this.finished.push(entry);
    const waiter = this.waiters.find((candidate) => candidate.msg === entry.msg);
    if (!waiter) return;
    this.waiters.splice(this.waiters.indexOf(waiter), 1);
    waiter.resolve(entry);
  }

  async start(): Promise<void> {
    this.child = spawn(process.execPath, ['--import', 'tsx', workEntry(), '--queue', this.queueDir], {
      cwd: ROOT,
      stdio: [' ' , 'ignore', 'pipe'].map((value) => value.trim() === '' ? 'ignore' : value) as never,
      env: { ...process.env, EXPORT_NO_NETWORK: '1', EXPORT_WORKER_LOG_LEVEL: 'debug', EXPORT_WORKER_TIMEOUT_MS: '60000' },
    });
    this.child.stderr!.on('data', (chunk: `${string}`) => {
      this.buffer += chunk.toString('utf8');
    });
    await this.waitFor('export_worker_queue_started', 20_000);
  }

  async stop(): Promise<void> [c]
}
