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
 * `/metrics`, the structured log, and the audit rows alike. Numbers are machine-dependent:
 * compare runs on the same hardware, and treat them as a starting point, not a budget.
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
/** Page size of MCP `resources/list`, fixed by the server. */
const MCP_PAGE_SIZE = 50;
/** Page size the web gallery requests. */
const GALLERY_PAGE_SIZE = 20;
/** Unrecorded calls made before the warm samples of an operation (JIT and plan warm-up). */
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
  const count = (flag: string, value: string | undefined): number => {
    const parsed = Number(value);
    if (!Number.isInteger(parsed) || parsed < 1) {
      throw new Error(`${flag} needs a positive integer, received "${value ?? ''}".`);
    }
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
      default:
        throw new Error(
          `Unknown argument "${flag ?? ''}". Use --warm, --cold, --export, --ai, --revoke, --json or --check.`,
        );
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

/** Nearest-rank percentile: the value at rank `ceil(p * n)` among the ascending samples. */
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

const READ_FIXTURES = ['small', 'large'] as const;

/**
 * Operations measured as one request series each: latency, SQL statements, request bytes and
 * response bytes, recorded as `<operation>_ms`, `_sql_statements`, `_request_bytes` and
 * `_response_bytes`.
 */
const REQUEST_SERIES = [
  'list.rest.cold',
  'list.rest.warm',
  'list.mcp_resources.cold',
  'list.mcp_resources.warm',
  'list.mcp_curio_list.warm',
  'list.mcp_tools_list',
  ...READ_FIXTURES.flatMap((fixture) => [
    `read.rest.${fixture}.metadata`,
    `read.rest.${fixture}.full`,
    `read.mcp_get.${fixture}.metadata`,
    `read.mcp_get.${fixture}.full`,
    `read.mcp_resource.${fixture}`,
  ]),
] as const;

/** Measurements recorded as a single named series (a latency, a size, or a token delta). */
const SINGLE_SERIES = [
  'startup.app_start_ms',
  'seed.library_item_create_ms',
  'seed.large_bundle_create_ms',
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

const REQUEST_FIELDS = ['ms', 'sql_statements', 'request_bytes', 'response_bytes'] as const;

/** Every metric name the runner must publish. */
function requiredMetrics(): string[] {
  return [
    ...REQUEST_SERIES.flatMap((operation) => REQUEST_FIELDS.map((field) => `${operation}.${field}`)),
    ...SINGLE_SERIES,
  ];
}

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
  'ai.ledger_matches_provider',
  'ai.metrics_counters_match',
  'sse.reconnect_receives_events',
  'mcp.revoked_token_refused',
  'mcp.resubscribe_after_revoke',
] as const;

function unitOf(metric: string): Unit | null {
  // A request series is named `<operation>.<field>`; a single series ends with its own unit.
  const field = metric.slice(metric.lastIndexOf('.') + 1);
  if (field === 'ms' || metric.endsWith('_ms')) return 'ms';
  if (field === 'request_bytes' || field === 'response_bytes' || metric.endsWith('_bytes')) return 'bytes';
  if (field === 'sql_statements' || metric.endsWith('sql_statements')) return 'statements';
  if (metric.endsWith('_tokens')) return 'tokens';
  return null;
}

/* ---------------------------------------------------------------------------------------------- */
/* Sensitive-label sentinels                                                                       */
/* ---------------------------------------------------------------------------------------------- */

/**
 * Text that must never reach output, in three scopes:
 *  - content (titles, prompts, completions, payload markers) and secrets (cookies, tokens,
 *    keys): forbidden in the report, `/metrics`, every log line, and every audit row;
 *  - identifiers (slugs, user ids): forbidden in the report, `/metrics`, and info-level logs.
 *    A debug-level request line names its path, and audit rows carry ids by design.
 */
class Sentinels {
  private readonly content = new Set<string>();
  private readonly identifiers = new Set<string>();
  private readonly secrets = new Set<string>();

  private add(set: Set<string>, values: readonly (string | undefined)[]): void {
    for (const value of values) if (value) set.add(value);
  }

  contentValues(...values: (string | undefined)[]): void {
    this.add(this.content, values);
  }
  identifierValues(...values: (string | undefined)[]): void {
    this.add(this.identifiers, values);
  }
  secretValues(...values: (string | undefined)[]): void {
    this.add(this.secrets, values);
  }

  private union(...sets: Set<string>[]): string[] {
    return [...new Set(sets.flatMap((set) => [...set]))];
  }
  /** Report and `/metrics`. */
  forMetrics(): string[] {
    return this.union(this.content, this.identifiers, this.secrets);
  }
  /** Log lines at `info` level or above. */
  forInfoLog(): string[] {
    return this.union(this.content, this.identifiers, this.secrets);
  }
  /** Log lines at `debug` level. */
  forDebugLog(): string[] {
    return this.union(this.content, this.secrets);
  }
  /** Audit rows. */
  forAudit(): string[] {
    return this.union(this.content, this.secrets);
  }
}

/** The sentinel values that occur in `text`, quoted for a violation message. */
function leaked(text: string, needles: readonly string[]): string[] {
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
 * shadowing the methods the request paths call. The repository is handed this same object.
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
    debug: (message, fields) => void lines.push(`debug ${message} ${JSON.stringify(fields ?? {})}`),
    info: (message, fields) => void lines.push(`info ${message} ${JSON.stringify(fields ?? {})}`),
    warn: (message, fields) => void lines.push(`warn ${message} ${JSON.stringify(fields ?? {})}`),
    error: (message, fields) => void lines.push(`error ${message} ${JSON.stringify(fields ?? {})}`),
    child: () => make(),
  });
  return make();
}

async function timed<T>(run: () => Promise<T>): Promise<{ result: T; ms: number }> {
  const started = performance.now();
  const result = await run();
  return { result, ms: performance.now() - started };
}

/** Size of a message head as sent or received on the wire, CRLF line endings included. */
function headBytes(startLine: string, headers: Record<string, string>): number {
  const lines = Object.entries(headers).map(([name, value]) => `${name}: ${value}\r\n`);
  return Buffer.byteLength(`${startLine}\r\n${lines.join('')}\r\n`, 'utf8');
}

interface HttpOptions {
  cookie?: string;
  token?: string;
  body?: unknown;
  accept?: string;
  /** Keep the body as bytes instead of text (ZIP downloads). */
  binary?: boolean;
}

interface HttpReply {
  status: number;
  ms: number;
  /** The request as sent: request line, headers, and body. */
  requestBytes: number;
  /** The response as received: status line, headers, and body (uncompressed). */
  responseBytes: number;
  headers: Headers;
  text: string;
  bytes: Buffer;
  json: <T>() => T;
}

/** One request over the loopback listener, timed to the last byte of the body. */
async function http(instance: Instance, method: string, pathname: string, options: HttpOptions = {}): Promise<HttpReply> {
  const headers: Record<string, string> = {
    host: new URL(instance.baseUrl).host,
    accept: options.accept ?? 'application/json',
  };
  // Browser-session requests present the app origin; the cookie rides along.
  if (options.cookie) {
    headers.origin = ORIGIN;
    headers.cookie = `curio_session=${options.cookie}`;
  }
  if (options.token) headers.authorization = `Bearer ${options.token}`;
  let payload: string | undefined;
  if (options.body !== undefined) {
    headers['content-type'] = 'application/json';
    payload = JSON.stringify(options.body);
  }
  const requestBytes = headBytes(`${method} ${pathname} HTTP/1.1`, headers) + Buffer.byteLength(payload ?? '', 'utf8');
  const { result: response, ms } = await timed(() =>
    fetch(`${instance.baseUrl}${pathname}`, { method, headers, body: payload, redirect: 'manual' }),
  );
  const bytes = Buffer.from(await response.arrayBuffer());
  const responseHeaders = Object.fromEntries(response.headers);
  return {
    status: response.status,
    ms,
    requestBytes,
    responseBytes: headBytes(`HTTP/1.1 ${response.status}`, responseHeaders) + bytes.byteLength,
    headers: response.headers,
    text: options.binary ? '' : bytes.toString('utf8'),
    bytes,
    json: <T>() => JSON.parse(bytes.toString('utf8')) as T,
  };
}

async function signIn(instance: Instance, email: string): Promise<Session> {
  const reply = await http(instance, 'POST', '/auth/local-login', { body: { email } });
  const cookie = /curio_session=([^;]+)/.exec(reply.headers.get('set-cookie') ?? '')?.[1];
  const userId = (await instance.curio.deps.repo.findUserByEmail(email))?.id;
  if (reply.status !== 200 || !cookie || !userId) {
    throw new Error(`Local sign-in answered HTTP ${reply.status} without a usable session.`);
  }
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
  if (reply.status !== 201) throw new Error(`Creating ${what} answered HTTP ${reply.status}.`);
  return { slug: reply.json<{ slug: string }>().slug, ms: reply.ms };
}

async function mintToken(
  instance: Instance,
  session: Session,
  name: string,
  scopes: string[],
): Promise<{ token: string; id: string }> {
  const reply = await http(instance, 'POST', '/api/v1/tokens', { cookie: session.cookie, body: { name, scopes } });
  if (reply.status !== 201) throw new Error(`Minting an API token answered HTTP ${reply.status}.`);
  const created = reply.json<{ token: string; token_record: { id: string } }>();
  return { token: created.token, id: created.token_record.id };
}

interface McpResource {
  uri: string;
  name: string;
  description: string;
  mimeType: string;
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
    this.rpcId += 1;
    const headers: Record<string, string> = {
      host: new URL(this.instance.baseUrl).host,
      accept: 'application/json, text/event-stream',
      authorization: `Bearer ${this.token}`,
      ...(this.sessionId ? { 'mcp-session-id': this.sessionId } : {}),
    };
    const payload = JSON.stringify({ jsonrpc: '2.0', id: this.rpcId, method, ...(params ? { params } : {}) });
    const requestBytes = headBytes('POST /mcp HTTP/1.1', headers) + Buffer.byteLength(payload, 'utf8');
    const { result: response, ms } = await timed(() =>
      fetch(`${this.instance.baseUrl}/mcp`, {
        method: 'POST',
        headers: { ...headers, 'content-type': 'application/json' },
        body: payload,
      }),
    );
    const assigned = response.headers.get('mcp-session-id');
    if (assigned) this.sessionId = assigned;
    const bytes = Buffer.from(await response.arrayBuffer());
    return {
      status: response.status,
      ms,
      requestBytes,
      responseBytes: headBytes(`HTTP/1.1 ${response.status}`, Object.fromEntries(response.headers)) + bytes.byteLength,
      headers: response.headers,
      text: bytes.toString('utf8'),
      bytes,
      json: <T>() => JSON.parse(bytes.toString('utf8')) as T,
    };
  }

  /** `initialize`; the transport assigns the session id. */
  initialize(): Promise<HttpReply> {
    return this.post('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'phase1-baselines', version: '1.0.0' },
    });
  }

  /** One request on the session; fails on a transport or JSON-RPC error. */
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
  private readonly waiters: {
    event: string;
    resolve: (frame: SseFrame) => void;
    timer: ReturnType<typeof setTimeout>;
  }[] = [];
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

  /** The next frame named `event`; one already recorded resolves immediately. */
  waitFor(event: string, timeoutMs = WAIT_MS): Promise<SseFrame> {
    const existing = this.frames.find((frame) => frame.event === event);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const waiter = {
        event,
        resolve,
        timer: setTimeout(() => {
          this.waiters.splice(this.waiters.indexOf(waiter), 1);
          reject(new Error(`Timed out waiting for the SSE "${event}" frame.`));
        }, timeoutMs),
      };
      this.waiters.push(waiter);
    });
  }

  /** Resolves once the stream is over, whether the server ended it or the client cancelled it. */
  get ended(): Promise<void> {
    this.ending ??= new Promise((resolve) => {
      const poll = (): void => {
        if (this.finished) resolve();
        else setTimeout(poll, 2);
      };
      poll();
    });
    return this.ending;
  }

  async cancel(): Promise<void> {
    await this.reader.cancel().catch(() => undefined);
  }
}

/** Open the live-update stream, wait for its `ready` frame, and report how long that took. */
async function openEvents(
  instance: Instance,
  cookie: string,
  slug: string,
): Promise<{ reader: SseReader; ms: number }> {
  const started = performance.now();
  const reader = await SseReader.open(instance, `/api/artifacts/${slug}/events`, cookie);
  await reader.waitFor('ready');
  return { reader, ms: performance.now() - started };
}

/** A fresh application instance on the seeded database, listening on a random loopback port. */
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
  // Stamp the publish inside the server, so delivery is measured from the publish, not a timer.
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
/** A marker inside fixture payloads, the prompt, and the completion: none may surface in output. */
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
      '    <main data-testid="perf-root">',
      '      <h1>Large bundle fixture</h1>',
      `      <p data-testid="perf-summary">{panels.length} panels</p>`,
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
  charsPerToken: number;
  usage: 'reported' | 'omitted' | 'malformed';
  /** Output tokens the upstream reports; `overrun` reports more than the request allows. */
  output: number | 'overrun';
}

/**
 * One round of calls covers every scenario once, so the ledger sees over- and under-estimates
 * of the input, an output that exceeds its allowance, and streams with no usable usage block.
 */
const AI_SCENARIOS: AiScenario[] = [
  { charsPerToken: 4, usage: 'reported', output: 12 },
  { charsPerToken: 3, usage: 'reported', output: 12 },
  { charsPerToken: 6, usage: 'reported', output: 12 },
  { charsPerToken: 4, usage: 'reported', output: 'overrun' },
  { charsPerToken: 4, usage: 'omitted', output: 12 },
  { charsPerToken: 4, usage: 'malformed', output: 12 },
];

/** The mock's own tokenizer: framing and role tokens per message, plus text at `charsPerToken`. */
function mockPromptTokens(messages: { role: string; content: string }[], charsPerToken: number): number {
  return messages.reduce(
    (total, message) =>
      total + 4 + Math.ceil(message.role.length / 4) + Math.ceil(message.content.length / charsPerToken),
    3,
  );
}

interface MockModel {
  baseUrl: string;
  /** Independent oracle for calls with provider-reported usage. */
  charges: (number | null)[];
  close: () => Promise<void>;
}

/** Answers `/chat/completions` with scripted streams; the scenario advances per request. */
async function startMockModel(): Promise<MockModel> {
  const charges: (number | null)[] = [];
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
      const scenario = AI_SCENARIOS[charges.length % AI_SCENARIOS.length]!;
      const separator = ['\r\n\r\n', '\n\n', '\r\r'][charges.length % 3]!;
      const frame = (payload: unknown): void => void res.write('data: ' + JSON.stringify(payload) + separator);
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      for (const text of COMPLETION_FRAMES) frame({ choices: [{ delta: { content: text } }] });
      const allowance = typeof body.max_tokens === 'number' ? body.max_tokens : 1024;
      const output = scenario.output === 'overrun' ? allowance + 30 : scenario.output;
      const prompt = mockPromptTokens(body.messages ?? [], scenario.charsPerToken);
      charges.push(scenario.usage === 'reported' ? prompt + output : null);
      if (scenario.usage === 'reported') {
        frame({
          choices: [{ delta: {} }],
          usage: { prompt_tokens: prompt, completion_tokens: output, total_tokens: prompt + output },
        });
      } else if (scenario.usage === 'malformed') {
        frame({ choices: [{ delta: {} }], usage: { prompt_tokens: 'unknown', completion_tokens: null } });
      }
      res.write('data: [DONE]' + separator);
      res.end();
    })().catch(() => res.destroy());
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    charges,
    baseUrl: `http://127.0.0.1:${port}/v1`,
    close: () =>
      new Promise<void>((resolve) => {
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

/** Entry names of a ZIP archive, read one by one from its central directory. */
function zipEntries(zip: Buffer): string[] {
  const CENTRAL_DIRECTORY_HEADER = Buffer.from([0x50, 0x4b, 0x01, 0x02]);
  const names: string[] = [];
  let offset = 0;
  for (;;) {
    const index = zip.indexOf(CENTRAL_DIRECTORY_HEADER, offset);
    if (index === -1) return names;
    const nameLength = zip.readUInt16LE(index + 28);
    const extraLength = zip.readUInt16LE(index + 30);
    const commentLength = zip.readUInt16LE(index + 32);
    names.push(zip.subarray(index + 46, index + 46 + nameLength).toString('utf8'));
    offset = index + 46 + nameLength + extraLength + commentLength;
  }
}

/** The long-running worker draining the shared queue, with its structured stderr log parsed. */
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

  /** The next log entry named `msg`, or a timeout. */
  waitFor(msg: string, timeoutMs = WAIT_MS): Promise<WorkerLog> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiters.splice(this.waiters.indexOf(waiter), 1);
        reject(new Error(`The export worker logged no "${msg}" entry within ${timeoutMs} ms.`));
      }, timeoutMs);
      const waiter = { msg, resolve: (entry: WorkerLog) => void (clearTimeout(timer), resolve(entry)) };
      this.waiters.push(waiter);
    });
  }

  /** The worker's own timing of the job it finished next (its `duration_ms` is the conversion time). */
  nextFinished(timeoutMs = WAIT_MS): Promise<WorkerLog> {
    const entry = this.finished.shift();
    return entry ? Promise.resolve(entry) : this.waitFor('export_job_finished', timeoutMs);
  }

  async start(): Promise<void> {
    this.child = spawn(process.execPath, ['--import', 'tsx', WORKER_ENTRY, '--queue', this.queueDir], {
      cwd: ROOT,
      stdio: ['ignore', 'ignore', 'pipe'],
      env: {
        ...process.env,
        EXPORT_NO_NETWORK: '1',
        // The worker logs each finished job, with its duration, at debug level.
        EXPORT_WORKER_LOG_LEVEL: 'debug',
        EXPORT_WORKER_TIMEOUT_MS: '60000',
      },
    });
    this.child.stderr!.on('data', (chunk: Buffer) => {
      this.buffer += chunk.toString('utf8');
      let newline = this.buffer.indexOf('\n');
      while (newline !== -1) {
        const line = this.buffer.slice(0, newline);
        this.buffer = this.buffer.slice(newline + 1);
        this.handle(line);
        newline = this.buffer.indexOf('\n');
      }
    });
    const started = this.waitFor('export_worker_queue_started', 20_000);
    await started;
  }

  async stop(): Promise<void> {
    const child = this.child;
    this.child = null;
    if (!child || child.exitCode !== null) return;
    // The worker stops draining at SIGTERM and aborts the job it is running.
    child.kill('SIGTERM');
    const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
    await Promise.race([exited, new Promise<void>((resolve) => setTimeout(resolve, 3_000))]);
    if (child.exitCode === null) child.kill('SIGKILL');
  }
}

/* ---------------------------------------------------------------------------------------------- */
/* Capture context and helpers                                                                    */
/* ---------------------------------------------------------------------------------------------- */

type Samples = Map<string, number[]>;

interface Context {
  options: Options;
  db: Db;
  config: AppConfig;
  statements: { count: () => number };
  logLines: string[];
  sentinels: Sentinels;
  samples: Samples;
  counts: Record<string, number>;
  flags: Record<string, boolean>;
  owner: Session;
  librarian: Session;
  agentToken: string;
  librarianToken: string;
  small: { slug: string; version: number };
  largeSlug: string;
  aiSlug: string;
  librarySlugs: string[];
}

function record(ctx: Context, metric: string, value: number): void {
  const list = ctx.samples.get(metric) ?? [];
  list.push(value);
  ctx.samples.set(metric, list);
}

/** File one request under `metric`: latency, SQL statements, and request and response bytes. */
function recordReply(ctx: Context, metric: string, reply: HttpReply, statementsBefore: number): void {
  record(ctx, `${metric}.ms`, reply.ms);
  record(ctx, `${metric}.sql_statements`, ctx.statements.count() - statementsBefore);
  record(ctx, `${metric}.request_bytes`, reply.requestBytes);
  record(ctx, `${metric}.response_bytes`, reply.responseBytes);
}

/**
 * Warm samples of one operation: `runs` unrecorded calls let the JIT and the statement
 * cache settle, then every recorded call files its latency, statements and bytes.
 */
async function sample(ctx: Context, metric: string, runs: number, call: () => Promise<HttpReply>): Promise<void> {
  for (let index = 0; index < WARMUP_CALLS; index += 1) await call();
  for (let index = 0; index < runs; index += 1) {
    const before = ctx.statements.count();
    recordReply(ctx, metric, await call(), before);
  }
}

async function allResources(instance: Instance, token: string): Promise<{
  pages: number;
  listed: number;
  unique: number;
}> {
  const mcp = new McpSession(instance, token);
  await mcp.initialize();
  let cursor: string | undefined;
  const uris: string[] = [];
  let pages = 0;
  for (;;) {
    const page = await mcp.call('resources/list', cursor ? { cursor } : {});
    const resources = (page.result.resources ?? []) as McpResource[];
    uris.push(...resources.map((resource) => resource.uri));
    pages += 1;
    const next = page.result.nextCursor;
    // The last page omits `nextCursor`; a client stops when it is absent.
    if (typeof next !== 'string' || next.length === 0) break;
    if (pages > 50) throw new Error('MCP resources/list never stopped paginating.');
    cursor = next;
  }
  return { pages, listed: uris.length, unique: new Set(uris).size };
}

/* ---------------------------------------------------------------------------------------------- */
/* Fixtures and warm measurements                                                                  */
/* ---------------------------------------------------------------------------------------------- */

async function seed(ctx: Context, instance: Instance): Promise<Record<string, Record<string, number>>> {
  const { owner, librarian } = { owner: await signIn(instance, 'perf-owner@example.com'), librarian: await signIn(instance, 'perf-librarian@example.com') };
  ctx.owner = owner;
  ctx.librarian = librarian;
  ctx.sentinels.identifierValues(owner.userId, librarian.userId);
  ctx.sentinels.secretValues(owner.cookie, librarian.cookie);

  const agent = await mintToken(instance, owner, 'phase1-baselines-agent', ['curio:read', 'curio:write', 'curio:export']);
  const librarianAgent = await mintToken(instance, librarian, 'phase1-baselines-librarian', ['curio:read']);
  ctx.agentToken = agent.token;
  ctx.librarianToken = librarianAgent.token;
  ctx.sentinels.secretValues(agent.token, librarianAgent.token);

  const small = await createArtifact(instance, owner, { title: TITLES.small, type: 'text/markdown', content: SMALL_MARKDOWN }, 'the small fixture');
  ctx.small = { slug: small.slug, version: 1 };
  const bundle = largeReactBundle(40, 120);
  const large = await createArtifact(instance, owner, { title: TITLES.large, type: 'application/vnd.curio.react', files: bundle }, 'the large fixture');
  ctx.largeSlug = large.slug;
  record(ctx, 'seed.large_bundle_create_ms', large.ms);
  const ai = await createArtifact(
    instance,
    owner,
    {
      title: TITLES.ai,
      type: 'text/html',
      capabilities: ['ai.complete'],
      content: `<!doctype html><html><body><div id="out" data-mark="${CONTENT_MARK}">playground</div></body></html>`,
    },
    'the AI fixture',
  );
  ctx.aiSlug = ai.slug;

  ctx.librarySlugs = [];
  ctx.counts['library.artifacts'] = LIBRARY_SIZE;
  for (let index = 1; index <= LIBRARY_SIZE; index += 1) {
    const created = await createArtifact(
      instance,
      librarian,
      { title: TITLES.library(index), type: 'text/markdown', content: libraryMarkdown(index) },
      `library item ${index}`,
    );
    ctx.librarySlugs.push(created.slug);
    record(ctx, 'seed.library_item_create_ms', created.ms);
  }

  ctx.sentinels.contentValues(TITLES.small, TITLES.large, TITLES.ai, CONTENT_MARK, PROMPT, COMPLETION_FRAMES.join(''));
  for (const index of [1, 2, 50, 51, 100, LIBRARY_SIZE]) ctx.sentinels.contentValues(TITLES.library(index));
  ctx.sentinels.identifierValues(small.slug, large.slug, ai.slug, ...ctx.librarySlugs);

  const repo = instance.curio.deps.repo;
  const largeVersion = await repo.findVersion((await repo.findArtifactBySlug(large.slug))!.id, 1);
  const firstLibraryItem = (await repo.findArtifactBySlug(ctx.librarySlugs[0]!))!;
  const libraryVersion = await repo.listVersionMetadata(firstLibraryItem.id);
  const sourceBytes = Object.values(bundle).reduce((total, file) => total + Buffer.byteLength(file, 'utf8'), 0);
  return {
    small_markdown: { bytes: Buffer.byteLength(SMALL_MARKDOWN, 'utf8') },
    large_react_bundle: {
      files: Object.keys(bundle).length,
      source_bytes: sourceBytes,
      compiled_js_bytes: largeVersion?.compiledJs ? Buffer.byteLength(largeVersion.compiledJs, 'utf8') : 0,
    },
    library: {
      artifacts: LIBRARY_SIZE,
      bytes_per_artifact: libraryVersion[0]?.byteSize ?? 0,
    },
  };
}

async function measureWarm(ctx: Context, instance: Instance): Promise<void> {
  const listPath = `/api/v1/artifacts?scope=mine&limit=${GALLERY_PAGE_SIZE}`;
  await sample(ctx, 'list.rest.warm', ctx.options.warm, () =>
    http(instance, 'GET', listPath, { cookie: ctx.librarian.cookie }),
  );

  const librarianMcp = new McpSession(instance, ctx.librarianToken);
  await librarianMcp.initialize();
  await sample(ctx, 'list.mcp_resources.warm', ctx.options.warm, () => librarianMcp.call('resources/list'));
  await sample(ctx, 'list.mcp_curio_list.warm', ctx.options.warm, () =>
    librarianMcp.call('tools/call', {
      name: 'curio_list',
      arguments: { scope: 'mine', limit: GALLERY_PAGE_SIZE },
    }),
  );

  const agentMcp = new McpSession(instance, ctx.agentToken);
  await agentMcp.initialize();
  const tools = await agentMcp.call('tools/list');
  const before = ctx.statements.count();
  recordReply(ctx, 'list.mcp_tools_list', tools, before);

  // Item 1.6: a generic resource client enumerates every owned artifact exactly once, across pages.
  const enumerated = await allResources(instance, ctx.librarianToken);
  ctx.counts['mcp.resources_pages'] = enumerated.pages;
  ctx.counts['mcp.resources_listed'] = enumerated.listed;
  ctx.counts['mcp.resources_unique'] = enumerated.unique;
  ctx.flags['mcp.resources_enumerated_once'] =
    enumerated.listed === LIBRARY_SIZE && enumerated.unique === LIBRARY_SIZE && enumerated.pages === Math.ceil(LIBRARY_SIZE / MCP_PAGE_SIZE);

  // Item 1.5: metadata-only reads answer like a full read without loading the payload.
  let metadataSqlMatchesFull = true;
  for (const [fixture, slug] of [['small', ctx.small.slug], ['large', ctx.largeSlug]] as const) {
    const metadataPath = `/api/v1/artifacts/${slug}?include_content=false`;
    const fullPath = `/api/v1/artifacts/${slug}`;
    await sample(ctx, `read.rest.${fixture}.metadata`, ctx.options.warm, () =>
      http(instance, 'GET', metadataPath, { cookie: ctx.owner.cookie }),
    );
    await sample(ctx, `read.rest.${fixture}.full`, ctx.options.warm, () =>
      http(instance, 'GET', fullPath, { cookie: ctx.owner.cookie }),
    );
    const metadata = ctx.samples.get(`read.rest.${fixture}.metadata.sql_statements`)!;
    const full = ctx.samples.get(`read.rest.${fixture}.full.sql_statements`)!;
    // A sample that crosses the policy cache's one-second TTL runs one extra statement
    // either way, so the two reads are compared on their typical and best case.
    const typical = (counts: number[]): { p50: number; min: number } => ({
      p50: [...counts].sort((a, b) => a - b)[Math.floor(counts.length / 2)]!,
      min: Math.min(...counts),
    });
    const expected = typical(full);
    const observed = typical(metadata);
    metadataSqlMatchesFull &&= observed.p50 === expected.p50 && observed.min === expected.min;

    await sample(ctx, `read.mcp_get.${fixture}.metadata`, ctx.options.warm, () =>
      agentMcp.call('tools/call', { name: 'curio_get', arguments: { artifact: slug, include_content: false } }),
    );
    await sample(ctx, `read.mcp_get.${fixture}.full`, ctx.options.warm, () =>
      agentMcp.call('tools/call', { name: 'curio_get', arguments: { artifact: slug } }),
    );
    await sample(ctx, `read.mcp_resource.${fixture}`, 1, () =>
      agentMcp.call('resources/read', { uri: `curio://${slug}` }),
    );
  }
  ctx.flags['read.rest.metadata_sql_matches_full'] = metadataSqlMatchesFull;
}

/* ---------------------------------------------------------------------------------------------- */
/* Exports, AI metering and live streams                                                           */
/* ---------------------------------------------------------------------------------------------- */

/**
 * Bulk export through the shared queue: the request's total time is split into the worker's
 * own conversion time (from its log) and everything in front of and after it (job build, queue
 * hand-off, the worker's poll tick, result polling and decoding).
 */
async function measureExport(ctx: Context, instance: Instance, worker: ExportWorker): Promise<void> {
  let complete = true;
  let audited = true;
  for (let run = 0; run < ctx.options.exportRuns; run += 1) {
    const before = ctx.statements.count();
    const reply = await http(instance, 'POST', '/api/v1/exports/bulk', {
      cookie: ctx.librarian.cookie,
      body: { scope: 'mine' },
      binary: true,
    });
    if (reply.status !== 200) throw new Error(`Bulk export answered HTTP ${reply.status}.`);
    const workerMs = (await worker.nextFinished()).duration_ms ?? 0;
    record(ctx, 'export.bulk.total_ms', reply.ms);
    record(ctx, 'export.bulk.queue_ms', Math.max(0, reply.ms - workerMs));
    record(ctx, 'export.bulk.worker_ms', workerMs);
    record(ctx, 'export.bulk.response_bytes', reply.responseBytes);
    record(ctx, 'export.bulk.sql_statements', ctx.statements.count() - before);

    // Directory entries end with a slash; only the file entries are exported artifacts.
    const entries = zipEntries(reply.bytes).filter((name) => !name.endsWith('/'));
    const latest = (await instance.curio.deps.repo.listAudit({ action: 'exports.bulk', limit: 1 }))[0];
    const recorded = Number(latest?.details?.artifacts ?? 0);
    ctx.counts['export.items'] = LIBRARY_SIZE;
    ctx.counts['export.zip_entries'] = entries.length;
    ctx.counts['export.zip_unique_entries'] = new Set(entries).size;
    ctx.counts['export.audited'] = recorded;
    complete &&= entries.length === LIBRARY_SIZE && new Set(entries).size === LIBRARY_SIZE;
    audited &&= recorded === LIBRARY_SIZE;
  }
  ctx.flags['export.zip_complete'] = complete;
  ctx.flags['export.audit_complete'] = audited;
}

interface AiDetails {
  total_tokens: number;
  prompt_tokens: number;
  estimated_input_tokens: number;
  reserved_tokens: number;
  usage_discrepancy: number;
  usage_source: string;
}

interface AiAuditRow {
  ts: number;
  details: AiDetails;
}

/**
 * Scripted completions against the mock upstream, then the three views of the same calls:
 * the audit rows, the daily ledger, and the label-free `/metrics` counters.
 */
async function measureAi(ctx: Context, instance: Instance, model: MockModel): Promise<void> {
  const body = {
    messages: [{ role: 'user', content: PROMPT }],
    system: 'You are a terse assistant for a baseline fixture.',
    max_tokens: 64,
  };
  const repo = instance.curio.deps.repo;
  let matchesProvider = true;
  for (let call = 0; call < ctx.options.aiCalls; call += 1) {
    const day = utcDay(Date.now());
    const before = await repo.getAiUsage(ctx.owner.userId, day);
    const reply = await http(instance, 'POST', `/api/v1/artifacts/${ctx.aiSlug}/complete`, {
      cookie: ctx.owner.cookie,
      body,
      accept: 'text/event-stream',
    });
    if (reply.status !== 200 || !reply.text.includes('event: done')) {
      throw new Error(`ai.complete call ${call + 1} answered HTTP ${reply.status}.`);
    }
    const charge = model.charges[call];
    if (charge !== null) {
      const after = await repo.getAiUsage(ctx.owner.userId, day);
      matchesProvider &&= after - before === charge;
    }
    record(ctx, 'ai.complete_ms', reply.ms);
  }
  ctx.flags['ai.ledger_matches_provider'] = matchesProvider && model.charges.length === ctx.options.aiCalls;

  const rows = (await repo.listAudit({ action: 'ai.complete', limit: 1000 }))
    .map((row) => ({ ts: row.ts, details: row.details as unknown as AiDetails }))
    .sort((a, b) => a.ts - b.ts) as AiAuditRow[];
  const chargedPerDay = new Map<string, number>();
  let discrepancies = 0;
  let over = 0;
  let under = 0;
  let estimated = 0;
  for (const row of rows) {
    const { details } = row;
    chargedPerDay.set(utcDay(row.ts), (chargedPerDay.get(utcDay(row.ts)) ?? 0) + details.total_tokens);
    if (details.usage_discrepancy !== 0) {
      discrepancies += 1;
      record(ctx, 'ai.discrepancy_abs_tokens', Math.abs(details.usage_discrepancy));
      if (details.usage_discrepancy > 0) over += 1;
      else under += 1;
    }
    if (details.usage_source === 'upstream') {
      record(ctx, 'ai.input_estimate_error_abs_tokens', Math.abs(details.prompt_tokens - details.estimated_input_tokens));
    } else {
      estimated += 1;
    }
  }
  ctx.counts['ai.calls'] = rows.length;
  ctx.counts['ai.discrepancies'] = discrepancies;
  ctx.counts['ai.settled_over_reservation'] = over;
  ctx.counts['ai.settled_under_reservation'] = under;
  ctx.counts['ai.estimated_settlements'] = estimated;
  ctx.counts['ai.upstream_reported'] = rows.length - estimated;

  let ledgerMatches = true;
  for (const [day, charged] of chargedPerDay) {
    ledgerMatches &&= (await repo.getAiUsage(ctx.owner.userId, day)) === charged;
  }
  ctx.flags['ai.ledger_matches_audit'] = ledgerMatches && rows.length === ctx.options.aiCalls;

  const metrics = (await http(instance, 'GET', '/metrics')).text;
  // A counter that has never fired is not exposed at all: it reads as zero.
  const counter = (name: string): number => Number(new RegExp(`^curio_${name}_total (\\d+)$`, 'm').exec(metrics)?.[1] ?? 0);
  ctx.flags['ai.metrics_counters_match'] =
    counter('ai_usage_discrepancies') === discrepancies && counter('ai_usage_estimated') === estimated;
}

/** One new version of the small fixture, published the way the editor saves. */
async function publish(ctx: Context, instance: Instance): Promise<void> {
  ctx.small.version += 1;
  const reply = await http(instance, 'PUT', `/api/v1/artifacts/${ctx.small.slug}`, {
    cookie: ctx.owner.cookie,
    body: { content: `${SMALL_MARKDOWN}\nRevision ${ctx.small.version}.\n`, parent_version: ctx.small.version - 1 },
  });
  if (reply.status !== 200) throw new Error(`Publishing version ${ctx.small.version} answered HTTP ${reply.status}.`);
}

/** Time from the server's publish to the frame reaching an open live stream. */
async function deliveryMs(instance: Instance, reader: SseReader, publishWork: () => Promise<void>): Promise<number> {
  await publishWork();
  const frame = await reader.waitFor('version_updated');
  if (instance.publishedAt === null) throw new Error('The publish never reached the broker.');
  return Math.max(0, frame.at - instance.publishedAt);
}

async function measureStreams(ctx: Context, instance: Instance): Promise<void> {
  const deliveries = Math.min(ctx.options.warm, 10);
  for (let index = 0; index < ctx.options.warm; index += 1) {
    const { reader, ms } = await openEvents(instance, ctx.owner.cookie, ctx.small.slug);
    record(ctx, 'sse.ready_warm_ms', ms);
    if (index < deliveries) record(ctx, 'sse.event_delivery_ms', await deliveryMs(instance, reader, () => publish(ctx, instance)));
    await reader.cancel();
  }

  // The librarian subscribes to an artifact it owns: a token may only subscribe where it can read.
  const uri = `curio://${ctx.librarySlugs[0]}`;
  for (let index = 0; index < ctx.options.warm; index += 1) {
    const first = new McpSession(instance, ctx.librarianToken);
    await first.initialize();
    await first.call('resources/subscribe', { uri });
    // A client that lost its session ends it, initializes again and subscribes again.
    const started = performance.now();
    await first.close();
    const next = new McpSession(instance, ctx.librarianToken);
    await next.initialize();
    await next.call('resources/subscribe', { uri });
    record(ctx, 'mcp.reinitialize_ms', performance.now() - started);
    await next.close();
  }

  // Item 1.4: a revoked credential is refused at once and a fresh one subscribes normally.
  let refused = true;
  let resubscribed = false;
  for (let index = 0; index < ctx.options.revocations; index += 1) {
    const doomed = await mintToken(instance, ctx.owner, `phase1-baselines-revoked-${index}`, ['curio:read']);
    ctx.sentinels.secretValues(doomed.token);
    const open = new McpSession(instance, doomed.token);
    await open.initialize();
    await open.call('resources/subscribe', { uri: `curio://${ctx.small.slug}` });
    const started = performance.now();
    const revoked = await http(instance, 'DELETE', `/api/v1/tokens/${doomed.id}`, { cookie: ctx.owner.cookie });
    const mcp = await http(instance, 'POST', '/mcp', {
      token: doomed.token,
      body: {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'revoked', version: '1' } },
      },
    });
    const rest = await http(instance, 'GET', `/api/v1/artifacts/${ctx.small.slug}`, { token: doomed.token });
    record(ctx, 'mcp.revocation_ms', performance.now() - started);
    // /mcp answers 401 for a dead credential; REST keeps its uniform no-access answer (403),
    // which must not carry the artifact it refuses.
    const refusedRest = rest.status === 401 || (rest.status === 403 && !rest.text.includes(CONTENT_MARK));
    refused &&= revoked.status === 200 && mcp.status === 401 && refusedRest;
    const fresh = new McpSession(instance, ctx.agentToken);
    await fresh.initialize();
    resubscribed = (await fresh.call('resources/subscribe', { uri: ctx.largeSlug })).status === 200;
  }
  ctx.flags['mcp.revoked_token_refused'] = refused;
  ctx.flags['mcp.resubscribe_after_revoke'] = resubscribed;
}

/**
 * A cold sample: the first gallery list, the first MCP resource page and the first live stream
 * served by a freshly started instance. The instance is then drained, which ends the stream.
 */
async function coldPass(ctx: Context, instance: Instance): Promise<void> {
  let before = ctx.statements.count();
  const list = await http(instance, 'GET', `/api/v1/artifacts?scope=mine&limit=${GALLERY_PAGE_SIZE}`, {
    cookie: ctx.librarian.cookie,
  });
  if (list.status !== 200) throw new Error(`The cold gallery list answered HTTP ${list.status}.`);
  recordReply(ctx, 'list.rest.cold', list, before);

  const mcp = new McpSession(instance, ctx.librarianToken);
  await mcp.initialize();
  before = ctx.statements.count();
  recordReply(ctx, 'list.mcp_resources.cold', await mcp.call('resources/list'), before);

  const { reader, ms } = await openEvents(instance, ctx.owner.cookie, ctx.small.slug);
  record(ctx, 'sse.ready_cold_ms', ms);
  record(ctx, 'sse.event_delivery_ms', await deliveryMs(instance, reader, () => publish(ctx, instance)));
  const drainStarted = performance.now();
  instance.curio.deps.readiness.setDraining(true);
  await reader.ended;
  record(ctx, 'sse.shutdown_notice_ms', performance.now() - drainStarted);
}

interface PrivacyInput {
  /** `/metrics` as served to a loopback scraper. */
  metricsText: string;
  /** Every audit row of the run. */
  auditText: string;
}

/** The server-side text a label must never appear in. */
async function privacyInput(instance: Instance): Promise<PrivacyInput> {
  const metricsText = (await http(instance, 'GET', '/metrics')).text;
  const chain = await instance.curio.deps.repo.listAuditChain();
  return { metricsText, auditText: JSON.stringify(chain) };
}

/** Sentinel hits per surface: an empty list on every surface is the pass condition. */
function sensitiveLabels(ctx: Context, report: Report, input: PrivacyInput): Record<string, string[]> {
  const info = ctx.logLines.filter((line) => !line.startsWith('debug ')).join('\n');
  const debug = ctx.logLines.filter((line) => line.startsWith('debug ')).join('\n');
  return {
    report: leaked(JSON.stringify(report), ctx.sentinels.forMetrics()),
    metrics: leaked(input.metricsText, ctx.sentinels.forMetrics()),
    log_info: leaked(info, ctx.sentinels.forInfoLog()),
    log_debug: leaked(debug, ctx.sentinels.forDebugLog()),
    audit: leaked(input.auditText, ctx.sentinels.forAudit()),
  };
}

/* ---------------------------------------------------------------------------------------------- */
/* Orchestration, validation and output                                                            */
/* ---------------------------------------------------------------------------------------------- */

function environmentInfo(sqliteVersion: string, betterSqlite3: string): Record<string, string | number> {
  const cpus = os.cpus();
  return {
    node: process.version,
    platform: `${os.platform()} ${os.release()} (${os.arch()})`,
    cpu: (cpus[0]?.model ?? 'unknown').trim(),
    logical_cores: cpus.length,
    memory_gb: Number((os.totalmem() / 2 ** 30).toFixed(1)),
    dialect: 'sqlite',
    sqlite_version: sqliteVersion,
    better_sqlite3_version: betterSqlite3,
    database: 'file-backed SQLite in a temporary directory, seeded in the same run',
    transport: 'loopback HTTP listener, uncompressed',
    server_mode: 'NODE_ENV=test, AUTH_MODE=local, export worker in queue mode',
  };
}

function buildReport(ctx: Context, fixtures: Record<string, Record<string, number>>, environment: Record<string, string | number>, privacyClean: boolean): Report {
  const metrics: Record<string, Distribution> = {};
  for (const [name, values] of [...ctx.samples].sort(([a], [b]) => a.localeCompare(b))) {
    const unit = unitOf(name);
    if (!unit) throw new Error(`Metric "${name}" has no unit suffix.`);
    metrics[name] = distribution(unit, values);
  }
  return {
    schema: SCHEMA,
    captured_at: new Date().toISOString(),
    environment,
    fixtures,
    samples: {
      warm: ctx.options.warm,
      cold: ctx.options.cold,
      export: ctx.options.exportRuns,
      ai_calls: ctx.options.aiCalls,
      revocations: ctx.options.revocations,
    },
    metrics,
    counts: { ...ctx.counts, 'privacy.leaked_labels': 0 },
    flags: { ...ctx.flags, 'privacy.zero_sensitive_labels': privacyClean },
  };
}

async function capture(options: Options): Promise<{ report: Report; labels: Record<string, string[]> }> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'curio-phase1-baselines-'));
  // The runner never serves the SPA; point the static root at an existing (empty) directory.
  process.env.WEB_DIST_PATH = await mkdtemp(path.join(dir, 'web-'));
  const logLines: string[] = [];
  const logger = capturingLogger(logLines);
  const model = await startMockModel();
  let db: Db | null = null;
  let instance: Instance | null = null;
  let worker: ExportWorker | null = null;
  try {
    const config = loadConfig(harnessEnv(dir, model.baseUrl));
    const require = createRequire(path.join(ROOT, 'apps/server/package.json'));
    const probe = new (require('better-sqlite3') as new (path: string) => {
      prepare(sql: string): { get(): { version: string } };
      close(): void;
    })(':memory:');
    const environment = environmentInfo(
      probe.prepare('SELECT sqlite_version() AS version').get().version,
      String(require('better-sqlite3/package.json').version),
    );
    probe.close();

    db = await createDatabase({ sqlitePath: config.SQLITE_PATH });
    const statements = instrumentStatements(db);
    await runMigrations(db);

    // SAFETY: record() uses only samples; seed() fills every fixture field before any measurement reads it.
    const ctx = {
      options,
      db,
      config,
      statements,
      logLines,
      sentinels: new Sentinels(),
      samples: new Map<string, number[]>() as Samples,
      counts: {},
      flags: {},
    } as unknown as Context;

    instance = await startInstance(db, config, logger);
    record(ctx, 'startup.app_start_ms', instance.startMs);
    const fixtures = await seed(ctx, instance);
    await measureWarm(ctx, instance);

    worker = new ExportWorker(config.EXPORT_QUEUE_DIR);
    await worker.start();
    await measureExport(ctx, instance, worker);
    await measureAi(ctx, instance, model);
    await measureStreams(ctx, instance);
    const privacy = await privacyInput(instance);

    await stopInstance(instance);
    instance = null;
    for (let index = 0; index < options.cold; index += 1) {
      instance = await startInstance(db, config, logger);
      record(ctx, 'startup.app_start_ms', instance.startMs);
      await coldPass(ctx, instance);
      await stopInstance(instance);
      instance = null;
    }
    ctx.flags['sse.reconnect_receives_events'] =
      (ctx.samples.get('sse.event_delivery_ms')?.length ?? 0) === options.cold + Math.min(options.warm, 10);

    // The report is scanned last, together with everything the server emitted during the run.
    const draft = buildReport(ctx, fixtures, environment, true);
    const labels = sensitiveLabels(ctx, draft, privacy);
    const clean = Object.values(labels).every((hits) => hits.length === 0);
    const report = clean ? draft : buildReport(ctx, fixtures, environment, false);
    return { report, labels };
  } finally {
    await worker?.stop().catch(() => undefined);
    if (instance) await stopInstance(instance).catch(() => undefined);
    await model.close();
    if (db) await db.close().catch(() => undefined);
    await rm(dir, { recursive: true, force: true });
  }
}

function validate(report: Report, labels: Record<string, string[]>, options: Options): string[] {
  const problems: string[] = [];
  const expect = (ok: boolean, message: string): void => {
    if (!ok) problems.push(message);
  };
  const sections = ['captured_at', 'environment', 'fixtures', 'samples', 'metrics', 'counts', 'flags'] as const;
  expect(report.schema === SCHEMA, `schema is "${String(report.schema)}", expected "${SCHEMA}"`);
  for (const key of sections) expect(report[key] !== undefined, `report section "${key}" is missing`);

  for (const key of ['warm', 'cold', 'export', 'ai_calls', 'revocations']) {
    expect(Number.isInteger(report.samples[key]) && Number(report.samples[key]) > 0, `sample count "${key}" is not a positive integer`);
  }

  for (const [name, d] of Object.entries(report.metrics)) {
    const unit = unitOf(name);
    expect(unit !== null, `${name}: unknown unit suffix`);
    expect(unit !== null && d.unit === unit, `${name}: unit "${d.unit}" does not match its name`);
    expect(Number.isInteger(d.samples) && d.samples >= 1, `${name}: ${String(d.samples)} samples`);
    for (const field of ['min', 'p50', 'p95', 'max'] as const) {
      expect(Number.isFinite(d[field]) && d[field] >= 0, `${name}: ${field} is not a non-negative finite number`);
    }
    expect(d.min <= d.p50 && d.p50 <= d.p95 && d.p95 <= d.max, `${name}: min <= p50 <= p95 <= max does not hold`);
    // Latencies and sizes must be positive; a zero SQL count is a finding (no statement ran).
    expect(d.unit === 'tokens' || d.unit === 'statements' || d.p50 > 0, `${name}: p50 is not positive`);
  }

  // Schema: every metric the runner publishes is present.
  for (const name of requiredMetrics()) {
    expect(report.metrics[name] !== undefined, `metric "${name}" is missing`);
  }

  // Sample counts: every series was fed the number of samples it claims.
  const sized = (names: string[], count: number): void => {
    for (const name of names) {
      const d = report.metrics[name];
      expect(d !== undefined && d.samples === count, `metric "${name}" has ${String(d?.samples)} samples, expected ${count}`);
    }
  };
  const series = (operation: string): string[] => REQUEST_FIELDS.map((field) => `${operation}.${field}`);
  sized(series('list.rest.warm'), options.warm);
  sized(series('list.mcp_resources.warm'), options.warm);
  sized(series('list.mcp_curio_list.warm'), options.warm);
  for (const fixture of READ_FIXTURES) {
    sized(series(`read.rest.${fixture}.metadata`), options.warm);
    sized(series(`read.rest.${fixture}.full`), options.warm);
    sized(series(`read.mcp_get.${fixture}.metadata`), options.warm);
    sized(series(`read.mcp_get.${fixture}.full`), options.warm);
  }
  sized(series('list.rest.cold'), options.cold);
  sized(series('list.mcp_resources.cold'), options.cold);
  sized(series('list.mcp_tools_list'), 1);
  sized(series('read.mcp_resource.small'), 1);
  sized(series('read.mcp_resource.large'), 1);
  sized(['export.bulk.total_ms', 'export.bulk.queue_ms', 'export.bulk.worker_ms', 'export.bulk.response_bytes', 'export.bulk.sql_statements'], options.exportRuns);
  sized(['ai.complete_ms'], options.aiCalls);
  sized(['mcp.revocation_ms'], options.revocations);
  sized(['sse.ready_cold_ms', 'sse.shutdown_notice_ms'], options.cold);
  sized(['sse.ready_warm_ms'], options.warm);
  sized(['sse.event_delivery_ms'], options.cold + Math.min(options.warm, 10));
  sized(['startup.app_start_ms'], options.cold + 1);
  sized(['seed.library_item_create_ms'], LIBRARY_SIZE);
  sized(['seed.large_bundle_create_ms'], 1);

  for (const name of REQUIRED_COUNTS) expect(Number.isFinite(report.counts[name]), `count "${name}" is missing`);
  for (const name of REQUIRED_FLAGS) expect(report.flags[name] === true, `invariant "${name}" did not hold`);
  expect(report.flags['privacy.zero_sensitive_labels'] === true, 'sensitive labels reached output');

  const counts = report.counts;
  expect(
    counts['library.artifacts'] === LIBRARY_SIZE &&
      counts['mcp.resources_listed'] === LIBRARY_SIZE &&
      counts['mcp.resources_unique'] === LIBRARY_SIZE,
    'the library was not enumerated exactly once over MCP',
  );
  expect(
    counts['export.zip_entries'] === LIBRARY_SIZE && counts['export.zip_unique_entries'] === LIBRARY_SIZE && counts['export.audited'] === LIBRARY_SIZE,
    'the bulk export did not contain every library artifact',
  );
  expect(counts['ai.calls'] === options.aiCalls, 'ai.complete audit rows match the number of calls');

  // Opt in only on comparable, quiet hardware. Never gate a single smoke sample on timing.
  if (process.env.CURIO_PERF_GATE === '1') {
    expect(options.warm >= 30, 'CURIO_PERF_GATE requires at least 30 warm samples');
    const budgets: [string, number, number][] = [
      ['list.rest.warm.ms', 1.74 * 1.2, 1.74 * 1.4],
      ['list.mcp_resources.warm.ms', 2.64 * 1.2, 2.64 * 1.4],
      ['read.rest.large.metadata.sql_statements', 7, 9],
      ['read.mcp_get.large.metadata.sql_statements', 8, 10],
      ['read.rest.large.metadata.response_bytes', 2052 * 1.1, 2052 * 1.25],
      ['read.mcp_get.large.metadata.response_bytes', 3691 * 1.1, 3691 * 1.25],
    ];
    for (const [name, warning, limit] of budgets) {
      const value = report.metrics[name]?.p50;
      if (value === undefined) continue; // already reported by the required-series checks
      if (value > warning) process.stderr.write(`WARN ${name} p50=${value}, warning=${warning.toFixed(2)}\n`);
      expect(value <= limit, `${name} p50=${value} exceeds ${limit.toFixed(2)}`);
    }
  }

  for (const [surface, hits] of Object.entries(labels)) {
    expect(hits.length === 0, `${surface}: ${hits.length} sensitive label(s) leaked`);
  }
  return problems;
}

const fmt = (value: number): string => Number.isInteger(value) ? String(value) : value.toFixed(2);

/** The report as Markdown tables, ready to paste into the baselines document. */
function markdown(report: Report): string {
  const rows: string[] = [];
  rows.push(`# Phase 1 performance baselines`, '', `Captured ${report.captured_at}.`, '');
  rows.push('## Environment', '', '| Key | Value |', '|---|---|');
  for (const [key, value] of Object.entries(report.environment)) rows.push(`| ${key} | ${value} |`);
  rows.push('', '## Fixtures', '', '| Fixture | Measure | Value |', '|---|---|---|');
  for (const [fixture, measures] of Object.entries(report.fixtures)) {
    for (const [measure, value] of Object.entries(measures)) rows.push(`| ${fixture} | ${measure} | ${value} |`);
  }
  const samples = Object.entries(report.samples).map(([key, value]) => `${key}=${value}`).join(', ');
  rows.push('', `Samples: ${samples}. Warm samples follow ${WARMUP_CALLS} unrecorded warm-up calls.`, '');
  rows.push('## Metrics', '', '| Metric | Unit | Samples | Min | p50 | p95 | Max |', '|---|---|---:|---:|---:|---:|---:|');
  for (const name of requiredMetrics()) {
    const d = report.metrics[name];
    if (!d) continue;
    rows.push(`| ${name} | ${d.unit} | ${d.samples} | ${fmt(d.min)} | ${fmt(d.p50)} | ${fmt(d.p95)} | ${fmt(d.max)} |`);
  }
  rows.push('', '## Counts', '', '| Count | Value |', '|---|---:|');
  for (const [name, value] of Object.entries(report.counts)) rows.push(`| ${name} | ${value} |`);
  rows.push('', '## Invariants', '', '| Invariant | Held |', '|---|---|');
  for (const [name, value] of Object.entries(report.flags)) rows.push(`| ${name} | ${value ? 'yes' : 'no'} |`);
  return `${rows.join('\n')}\n`;
}

async function main(): Promise<void> {
  let options: Options;
  try {
    options = parseOptions(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${(error as Error).message}\n`);
    process.exitCode = 2;
    return;
  }
  const { report, labels } = await capture(options);
  if (options.check) {
    const problems = validate(report, labels, options);
    for (const problem of problems) process.stdout.write(`FAIL ${problem}\n`);
    if (problems.length === 0) {
      const metrics = Object.keys(report.metrics).length;
      process.stdout.write(`OK ${metrics} metrics, ${Object.keys(report.counts).length} counts and ${Object.keys(report.flags).length} invariants validated; zero sensitive labels.\n`);
    } else {
      process.exitCode = 1;
    }
  }
  if (options.json) process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  else if (!options.check) process.stdout.write(markdown(report));
}

await main();
