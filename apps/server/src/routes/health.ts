/**
 * Operational endpoints (AD-4): liveness, readiness, Prometheus metrics and security.txt.
 */

import { Hono } from 'hono';
import type { Context } from 'hono';
import { getConnInfo } from '@hono/node-server/conninfo';
import { isLoopbackHost, type AppConfig } from '../config.js';
import type { AppEnv } from '../context.js';
import { isLoopbackAddress } from '../auth/plugins/peer.js';
import type { Repo } from '../db/repo.js';
import type { AdminService } from '../services/admin.js';

/**
 * Cooperative shutdown flag shared by `/readyz` and long-lived streams. Flipping to
 * draining makes readiness fail (so load balancers stop routing here) and notifies every
 * drain listener, which lets SSE streams end with a retry hint instead of being torn down
 * when the HTTP server's drain budget expires.
 */
export class ReadinessGate {
  private draining = false;
  private readonly drainListeners = new Set<() => void>();

  get isDraining(): boolean {
    return this.draining;
  }

  /** Current drain-listener count (diagnostics and scoped tests). */
  get listenerCount(): number {
    return this.drainListeners.size;
  }

  setDraining(value: boolean): void {
    if (this.draining === value) return;
    this.draining = value;
    if (!value) return;
    for (const listener of [...this.drainListeners]) listener();
  }

  /**
   * Run `listener` once the server starts draining. A listener registered while already
   * draining runs immediately. Returns a function that cancels the registration.
   */
  onDrain(listener: () => void): () => void {
    if (this.draining) {
      listener();
      return () => undefined;
    }
    this.drainListeners.add(listener);
    return () => {
      this.drainListeners.delete(listener);
    };
  }
}

export interface HealthDeps {
  repo: Repo;
  config: AppConfig;
  startedAt: number;
  metrics: () => {
    counters: Record<string, number>;
    gauges: Record<string, number>;
    helps?: Record<string, string>;
    gaugeHelps?: Record<string, string>;
  };
  /** Decides whether a non-loopback caller may scrape `/metrics` (operator session or admin-scoped token). */
  admin: Pick<AdminService, 'isOperator'>;
  /** Reports draining (shutdown in progress) as not ready. */
  readiness: ReadinessGate;
}

/**
 * Socket peer address, never `X-Forwarded-For` or `Host` (same rule as `/auth/local-login`):
 * those headers are caller-supplied, so a remote client could otherwise claim to be local.
 * Returns null when the adapter exposes no socket (in-process tests).
 */
function peerAddress(c: Context<AppEnv>): string | null {
  try {
    return getConnInfo(c).remote.address ?? null;
  } catch {
    return null;
  }
}

function isLoopbackPeer(address: string): boolean {
  // `isLoopbackHost` covers the bind-style names; `isLoopbackAddress` adds the rest of
  // 127.0.0.0/8 and normalises dual-stack `::ffff:127.0.0.1` peers.
  return isLoopbackHost(address) || isLoopbackAddress(address);
}

export function healthRoutes(deps: HealthDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();

  app.get('/healthz', (c) =>
    c.json({ status: 'ok', uptime_seconds: Math.round((Date.now() - deps.startedAt) / 1000) }),
  );

  app.get('/readyz', async (c) => {
    // Drain first: a pod that is shutting down must stop receiving traffic even if its
    // database still answers, and the database may be closing underneath us.
    if (deps.readiness.isDraining) {
      return c.json({ status: 'draining', checks: { lifecycle: 'draining' } }, 503);
    }
    const ok = await deps.repo.ping();
    if (!ok) return c.json({ status: 'unavailable', checks: { database: 'fail' } }, 503);
    // Corruption surfaces on specific tables only; a `SELECT 1` ping keeps succeeding while every
    // request touching the damaged page fails. Report the remembered state so the pod is pulled.
    const health = deps.repo.dbHealth();
    if (!health.ok) {
      return c.json(
        { status: 'unavailable', checks: { database: health.reason ?? 'fail', dialect: deps.repo.dialect } },
        503,
      );
    }
    return c.json({ status: 'ok', checks: { database: 'ok', dialect: deps.repo.dialect } });
  });

  app.get('/metrics', async (c) => {
    // Metrics are for operators only: either the request arrived over a loopback socket
    // (a local scrape agent) or it carries an authenticated operator (session cookie or
    // admin-scoped token; agent tokens without `admin` are refused). Everyone else gets the
    // uniform not-found response so the endpoint's existence is not disclosed.
    const peer = peerAddress(c);
    const loopback = peer === null ? isLoopbackHost(deps.config.host) : isLoopbackPeer(peer);
    const actor = c.get('actor');
    if (!loopback && !deps.admin.isOperator(actor)) {
      return c.json({ error: 'not_found' }, 404);
    }
    const snap = deps.metrics();
    const lines: string[] = [
      '# HELP curio_up Whether the process is up.',
      '# TYPE curio_up gauge',
      'curio_up 1',
      '# HELP curio_uptime_seconds Process uptime in seconds.',
      '# TYPE curio_uptime_seconds gauge',
      `curio_uptime_seconds ${Math.round((Date.now() - deps.startedAt) / 1000)}`,
    ];
    for (const [name, value] of Object.entries(snap.gauges)) {
      // Gauges carry HELP text only when the owner described them; never guess at a metric's meaning.
      const help = snap.gaugeHelps?.[name];
      if (help) lines.push(`# HELP curio_${name} ${help}`);
      lines.push(`# TYPE curio_${name} gauge`, `curio_${name} ${value}`);
    }
    for (const [name, value] of Object.entries(snap.counters)) {
      // Counters carry HELP text only when a service described them, so the exposition never
      // guesses at a metric's meaning.
      const help = snap.helps?.[name];
      if (help) lines.push(`# HELP curio_${name}_total ${help}`);
      lines.push(`# TYPE curio_${name}_total counter`, `curio_${name}_total ${value}`);
    }
    c.header('Content-Type', 'text/plain; version=0.0.4; charset=utf-8');
    return c.body(`${lines.join('\n')}\n`);
  });

  app.get('/.well-known/security.txt', (c) => {
    const body = [
      `Contact: mailto:security@${new URL(deps.config.baseUrl).hostname}`,
      `Expires: ${new Date(Date.now() + 365 * 24 * 3600 * 1000).toISOString()}`,
      'Preferred-Languages: en',
      `Canonical: ${deps.config.baseUrl}/.well-known/security.txt`,
      '',
    ].join('\n');
    c.header('Content-Type', 'text/plain; charset=utf-8');
    return c.body(body);
  });

  return app;
}

/** Simple in-process metrics registry (no external dependency, never labels by artifact). */
export class Metrics {
  private readonly counts = new Map<string, number>();
  private readonly gauges = new Map<string, number>();
  private readonly helps = new Map<string, string>();
  private readonly gaugeHelps = new Map<string, string>();

  increment(name: string, by = 1): void {
    this.counts.set(name, (this.counts.get(name) ?? 0) + by);
  }

  gauge(name: string, value: number, help?: string): void {
    this.gauges.set(name, value);
    if (help) this.gaugeHelps.set(name, help);
  }

  /** Set the `# HELP` text of a counter; the last description wins. */
  describe(name: string, help: string): void {
    this.helps.set(name, help);
  }

  snapshot(): {
    counters: Record<string, number>;
    gauges: Record<string, number>;
    helps: Record<string, string>;
    gaugeHelps: Record<string, string>;
  } {
    return {
      counters: Object.fromEntries(this.counts),
      gauges: Object.fromEntries(this.gauges),
      helps: Object.fromEntries(this.helps),
      gaugeHelps: Object.fromEntries(this.gaugeHelps),
    };
  }
}
