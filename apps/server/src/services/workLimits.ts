/**
 * Per-instance admission caps for costly work (Phase 4: bounded overload).
 *
 * Exports, esbuild transpilation, `ai.complete` streams and connector calls all consume
 * process-local CPU, memory or upstream connections. Each lane gets one `WorkLaneGate`:
 * a bounded number of concurrent slots plus a bounded, time-limited wait queue. A request
 * that cannot get a slot promptly is refused with the stable `503 work_overloaded` error
 * (plus `Retry-After`) instead of piling up work. A slot is held until the work really
 * ends — including stream aborts, exceptions, timeouts and queued hand-offs — so a crashed
 * or cancelled operation can never leak capacity.
 *
 * Metrics are content-free and label-free: one flat set of names per lane, using only
 * fixed lane and reason constants. Active/queued work, retained bytes (upstream response
 * bytes), longest observed wait and rejection reasons are published for `/metrics`.
 */

import { ServiceError } from './errors.js';

export const WORK_LANES = ['export', 'transpile', 'ai', 'connector'] as const;
export type WorkLane = (typeof WORK_LANES)[number];

/** Human-readable lane names used only in client-safe overload errors. */
export const WORK_LANE_LABELS: Record<WorkLane, string> = {
  export: 'Artifact export',
  transpile: 'Artifact transpilation',
  ai: 'AI completion',
  connector: 'Connector call',
};

export interface WorkLaneConfig {
  /** Operations that may run at the same time on this instance. */
  maxConcurrent: number;
  /** Operations that may wait for a free slot; the rest are refused immediately. */
  maxQueued: number;
  /** How long a queued operation may wait before it is refused. */
  waitTimeoutMs: number;
  /** `Retry-After` hint on every refusal. */
  retryAfterSeconds: number;
}

/**
 * Conservative defaults for one server process. They are deliberately not operator
 * policy: the worker's own timeout/memory limits, AI token budget and connector timeout
 * still apply, and an operator scales capacity by running more replicas.
 */
export const DEFAULT_WORK_LIMITS: Record<WorkLane, WorkLaneConfig> = {
  export: { maxConcurrent: 4, maxQueued: 8, waitTimeoutMs: 15_000, retryAfterSeconds: 5 },
  transpile: { maxConcurrent: 4, maxQueued: 16, waitTimeoutMs: 10_000, retryAfterSeconds: 2 },
  ai: { maxConcurrent: 8, maxQueued: 8, waitTimeoutMs: 10_000, retryAfterSeconds: 5 },
  connector: { maxConcurrent: 8, maxQueued: 16, waitTimeoutMs: 10_000, retryAfterSeconds: 5 },
};

/** Why an operation was refused a slot. Fixed values, never caller-controlled. */
export type WorkRejectionReason = 'overloaded' | 'queue_full' | 'queue_timeout';

/** How a slot ended; only affects the completed/failed/cancelled counters. */
export type WorkOutcome = 'completed' | 'failed' | 'cancelled';

/** Structural metric sink, so this module never imports the route layer. */
export interface WorkMetricsSink {
  increment(name: string, by?: number): void;
  gauge(name: string, value: number, help?: string): void;
  describe(name: string, help: string): void;
}

export const WORK_METRIC_HELP = {
  active: 'Costly operations of this lane currently holding an admission slot in this server instance.',
  queued: 'Costly operations of this lane currently waiting for an admission slot in this server instance.',
  retainedBytes: 'Bytes currently retained by this lane (for example an upstream response stream); always bounded by the lane limit.',
  waitMsMax: 'Longest time any operation of this lane has waited for an admission slot since startup, in milliseconds.',
  waitMsTotal: 'Total milliseconds operations of this lane have spent waiting for an admission slot since startup.',
  admitted: 'Operations of this lane admitted to an execution slot since startup.',
  completed: 'Operations of this lane that released their slot after finishing normally.',
  failed: 'Operations of this lane that released their slot after an error or timeout.',
  cancelled: 'Operations of this lane that released their slot because the caller aborted or cancelled.',
  rejectedOverloaded: 'Operations of this lane refused because every slot was busy and no wait position was available.',
  rejectedQueueFull: 'Operations of this lane refused because every slot was busy and the bounded wait queue was full.',
  rejectedQueueTimeout: 'Operations of this lane refused because they waited the configured time without a slot becoming free.',
} as const;

/** Metric name for one lane/suffix pair; exposed for tests and alert rules. */
export function workMetricName(lane: WorkLane, suffix: string): string {
  return `work_${lane}_${suffix}`;
}

/** Counter name for one lane/reason pair (the exposition adds the `_total` suffix). */
export function workRejectionMetricName(lane: WorkLane, reason: WorkRejectionReason): string {
  return workMetricName(
    lane,
    reason === 'overloaded'
      ? 'rejected_overloaded'
      : reason === 'queue_full'
        ? 'rejected_queue_full'
        : 'rejected_queue_timeout',
  );
}

export interface WorkLaneSnapshot {
  lane: WorkLane;
  active: number;
  queued: number;
  maxConcurrent: number;
  maxQueued: number;
  waitTimeoutMs: number;
  retainedBytes: number;
}

/** A slot handed out by `acquire`; releasing it is required and idempotent. */
export interface WorkLease {
  readonly lane: WorkLane;
  /** Attach the bytes this operation currently retains (e.g. an upstream response). */
  retain(bytes: number): void;
  /** Release the slot exactly once, recording how the work ended. */
  release(outcome?: WorkOutcome): void;
}

interface Waiter {
  resolve: (lease: WorkLease) => void;
  reject: (error: Error) => void;
  timer?: NodeJS.Timeout | undefined;
  startedAt: number;
}

function positiveInteger(value: unknown, fallback: number, minimum: number): number {
  return typeof value === 'number' && Number.isInteger(value) && value >= minimum ? value : fallback;
}

export class WorkLaneGate {
  private activeCount = 0;
  private readonly waiters: Waiter[] = [];
  private leaseRetainedBytes = 0;
  private externallyRetainedBytes = 0;
  private currentWaitMax = 0;

  private constructor(
    readonly lane: WorkLane,
    readonly config: WorkLaneConfig,
    private readonly metrics?: WorkMetricsSink | undefined,
  ) {
    this.describeMetrics();
    this.publishGauges();
  }

  /** Build a lane gate, optionally overriding any bound (tests use small caps). */
  static create(
    lane: WorkLane,
    overrides: Partial<WorkLaneConfig> = {},
    metrics?: WorkMetricsSink,
  ): WorkLaneGate {
    const defaults = DEFAULT_WORK_LIMITS[lane];
    const config: WorkLaneConfig = {
      maxConcurrent: positiveInteger(overrides.maxConcurrent, defaults.maxConcurrent, 1),
      maxQueued: positiveInteger(overrides.maxQueued, defaults.maxQueued, 0),
      waitTimeoutMs: positiveInteger(overrides.waitTimeoutMs, defaults.waitTimeoutMs, 1),
      retryAfterSeconds: positiveInteger(overrides.retryAfterSeconds, defaults.retryAfterSeconds, 1),
    };
    return new WorkLaneGate(lane, config, metrics);
  }

  /**
   * Reserve a slot or join the bounded wait queue. The queue check runs synchronously, so
   * two callers racing in one tick can never both observe a free slot.
   */
  acquire(): WorkLease | Promise<WorkLease> {
    if (this.activeCount < this.config.maxConcurrent) return this.grant();
    if (this.waiters.length >= this.config.maxQueued) {
      throw this.reject(this.waiters.length === 0 ? 'overloaded' : 'queue_full');
    }
    return this.enqueue();
  }

  /** Acquire, run, and always release; failures and cancellations are counted too. */
  async run<T>(work: () => Promise<T>): Promise<T> {
    const lease = await this.acquire();
    let outcome: WorkOutcome = 'completed';
    try {
      return await work();
    } catch (error) {
      outcome = 'failed';
      throw error;
    } finally {
      lease.release(outcome);
    }
  }

  /** Increment the reason counter and build the stable, actionable overload error. */
  reject(reason: WorkRejectionReason, extra: Record<string, unknown> = {}): ServiceError {
    this.metrics?.increment(workRejectionMetricName(this.lane, reason));
    const snapshot = this.snapshot();
    const label = WORK_LANE_LABELS[this.lane];
    const guidance =
      reason === 'queue_timeout'
        ? `it waited ${this.config.waitTimeoutMs}ms for a slot`
        : reason === 'queue_full'
          ? 'the bounded wait queue is full'
          : 'no additional work is admitted on this instance';
    const seconds = this.config.retryAfterSeconds;
    return new ServiceError(
      503,
      'work_overloaded',
      `${label} is at capacity on this instance (${snapshot.active} of ${this.config.maxConcurrent} slots busy, ${snapshot.queued} queued) and ${guidance}. Retry in ${seconds} second${seconds === 1 ? '' : 's'} or reduce the amount of work in this request.`,
      {
        lane: this.lane,
        reason,
        limit: this.config.maxConcurrent,
        queued_limit: this.config.maxQueued,
        wait_timeout_ms: this.config.waitTimeoutMs,
        active: snapshot.active,
        queued: snapshot.queued,
        retry_after: seconds,
        ...extra,
      },
    );
  }

  /** Report bytes retained outside a lease (e.g. files waiting in the export queue). */
  reportRetained(bytes: number): void {
    this.externallyRetainedBytes = Math.max(0, Math.floor(bytes));
    this.publishGauges();
  }

  snapshot(): WorkLaneSnapshot {
    return {
      lane: this.lane,
      active: this.activeCount,
      queued: this.waiters.length,
      maxConcurrent: this.config.maxConcurrent,
      maxQueued: this.config.maxQueued,
      waitTimeoutMs: this.config.waitTimeoutMs,
      retainedBytes: this.leaseRetainedBytes + this.externallyRetainedBytes,
    };
  }

  private grant(): WorkLease {
    this.activeCount += 1;
    this.metrics?.increment(workMetricName(this.lane, 'admitted'));
    this.publishGauges();
    return this.newLease();
  }

  private enqueue(): Promise<WorkLease> {
    return new Promise<WorkLease>((resolve, reject) => {
      const waiter: Waiter = {
        resolve,
        reject,
        startedAt: performance.now(),
      };
      waiter.timer = setTimeout(() => {
        const index = this.waiters.indexOf(waiter);
        if (index < 0) return;
        this.waiters.splice(index, 1);
        this.observeWait(waiter.startedAt);
        this.publishGauges();
        reject(this.reject('queue_timeout'));
      }, this.config.waitTimeoutMs);
      waiter.timer.unref?.();
      this.waiters.push(waiter);
      this.publishGauges();
    });
  }

  private releaseSlot(outcome: WorkOutcome): void {
    this.activeCount = Math.max(0, this.activeCount - 1);
    this.metrics?.increment(workMetricName(this.lane, outcome));
    const waiter = this.waiters.shift();
    if (waiter) {
      clearTimeout(waiter.timer);
      this.observeWait(waiter.startedAt);
      // Hand the free slot straight to the oldest waiter: the total active count is unchanged.
      this.activeCount += 1;
      this.metrics?.increment(workMetricName(this.lane, 'admitted'));
      this.publishGauges();
      waiter.resolve(this.newLease());
      return;
    }
    this.publishGauges();
  }

  private newLease(): WorkLease {
    let released = false;
    let retained = 0;
    return {
      lane: this.lane,
      retain: (bytes: number): void => {
        if (released) return;
        const next = Math.max(0, Math.floor(bytes));
        this.leaseRetainedBytes += next - retained;
        retained = next;
        this.publishGauges();
      },
      release: (outcome: WorkOutcome = 'completed'): void => {
        if (released) return;
        released = true;
        this.leaseRetainedBytes = Math.max(0, this.leaseRetainedBytes - retained);
        retained = 0;
        this.releaseSlot(outcome);
      },
    };
  }

  private observeWait(startedAt: number): void {
    const waited = Math.max(0, Math.round(performance.now() - startedAt));
    this.metrics?.increment(workMetricName(this.lane, 'wait_ms'), waited);
    const current = this.currentWaitMax;
    if (waited > current) {
      this.currentWaitMax = waited;
      this.metrics?.gauge(workMetricName(this.lane, 'wait_ms_max'), waited, WORK_METRIC_HELP.waitMsMax);
    }
  }

  private describeMetrics(): void {
    if (!this.metrics) return;
    this.metrics.describe(workMetricName(this.lane, 'admitted'), WORK_METRIC_HELP.admitted);
    this.metrics.describe(workMetricName(this.lane, 'completed'), WORK_METRIC_HELP.completed);
    this.metrics.describe(workMetricName(this.lane, 'failed'), WORK_METRIC_HELP.failed);
    this.metrics.describe(workMetricName(this.lane, 'cancelled'), WORK_METRIC_HELP.cancelled);
    this.metrics.describe(workMetricName(this.lane, 'wait_ms'), WORK_METRIC_HELP.waitMsTotal);
    for (const reason of ['overloaded', 'queue_full', 'queue_timeout'] as const) {
      this.metrics.describe(workRejectionMetricName(this.lane, reason), WORK_METRIC_HELP[
        reason === 'overloaded'
          ? 'rejectedOverloaded'
          : reason === 'queue_full'
            ? 'rejectedQueueFull'
            : 'rejectedQueueTimeout'
      ]);
    }
  }

  private publishGauges(): void {
    if (!this.metrics) return;
    this.metrics.gauge(workMetricName(this.lane, 'active'), this.activeCount, WORK_METRIC_HELP.active);
    this.metrics.gauge(workMetricName(this.lane, 'queued'), this.waiters.length, WORK_METRIC_HELP.queued);
    this.metrics.gauge(
      workMetricName(this.lane, 'retained_bytes'),
      this.leaseRetainedBytes + this.externallyRetainedBytes,
      WORK_METRIC_HELP.retainedBytes,
    );
  }
}

/** The four lanes of one server instance, sharing one metric sink. */
export class WorkLimits {
  private constructor(private readonly lanes: Record<WorkLane, WorkLaneGate>) {}

  static create(
    options: {
      metrics?: WorkMetricsSink | undefined;
      overrides?: Partial<Record<WorkLane, Partial<WorkLaneConfig>>> | undefined;
    } = {},
  ): WorkLimits {
    const lanes = {} as Record<WorkLane, WorkLaneGate>;
    for (const lane of WORK_LANES) {
      lanes[lane] = WorkLaneGate.create(lane, options.overrides?.[lane], options.metrics);
    }
    return new WorkLimits(lanes);
  }

  gate(lane: WorkLane): WorkLaneGate {
    return this.lanes[lane];
  }

  run<T>(lane: WorkLane, work: () => Promise<T>): Promise<T> {
    return this.lanes[lane].run(work);
  }

  snapshot(): Record<WorkLane, WorkLaneSnapshot> {
    const snapshots = {} as Record<WorkLane, WorkLaneSnapshot>;
    for (const lane of WORK_LANES) snapshots[lane] = this.lanes[lane].snapshot();
    return snapshots;
  }
}
