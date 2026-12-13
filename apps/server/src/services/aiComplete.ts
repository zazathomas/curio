/**
 * In-artifact AI calls (RT-6): `ai.complete` proxied to an operator-configured
 * OpenAI-compatible endpoint, or to a viewer BYOK key when the operator allows it.
 *
 * Privacy and control guarantees:
 *  - anonymous public-link visitors are always rejected;
 *  - tool use is disabled (`tools` is never sent, `tool_choice: "none"`);
 *  - the per-viewer daily budget (`USER_DAILY_TOKENS`) covers *total* tokens: every input
 *    token (system prompt, each message's role and content, framing and reply priming)
 *    plus every output token, reserved atomically *before* the upstream call (RT-6);
 *  - prompts, completions and BYOK keys never reach logs, audit rows, or error bodies.
 *
 * Budget accounting:
 *  1. `estimateRequestInputTokens` estimates the input (≈4 characters per token for the text
 *     plus fixed framing per message and reply priming).
 *  2. The requested output is clamped to `AI_MAX_TOKENS_CAP` and to the budget left after the
 *     estimated input, and `estimated input + permitted output` is reserved in one atomic
 *     ledger update. A request is refused while not even one output token would fit.
 *  3. The reservation is settled exactly once and without a cap: reported usage replaces it
 *     (`addAiTokens(actual - reserved)`), so over-estimates are refunded and under-estimates
 *     are charged in full. Once `used >= limit` nothing further is reserved.
 *
 * Limits of the guarantee: `/chat/completions` has no preflight token count, so the input is
 * an estimate, not a provider tokenizer's count. Tokenizers differ per model and non-English
 * or code-heavy text packs fewer characters per token, so a single request can exceed the
 * daily limit by the difference between its real and its estimated input; the output side is
 * bounded by the `max_tokens` sent upstream. Each audit row records the estimate, the
 * reservation and the resulting discrepancy so the error can be measured per deployment.
 */

import type { AppConfig } from '../config.js';
import type { Actor } from '../context.js';
import type { Artifact, ArtifactVersion } from '../db/types.js';
import type { Repo } from '../db/repo.js';
import type { Logger } from '../logger.js';
import { createParser } from 'eventsource-parser';
import { AI_MAX_TOKENS_CAP, type AiMessage } from '@curio/shared';
import { recordAudit } from './audit.js';
import type { MetricsRegistry } from './browserChecks.js';
import { capabilityBlocked, ServiceError, authenticationRequired } from './errors.js';
import type { PolicyService } from './policy.js';
import { assertCan, loadVersion, resolveAccess } from './sharing.js';
import type { WorkLaneGate, WorkLease } from './workLimits.js';

export interface AiCompleteDeps {
  repo: Repo;
  policy: PolicyService;
  config: AppConfig;
  logger: Logger;
  /** Label-free counters for reservation and usage discrepancies. */
  metrics?: MetricsRegistry;
  /** Admission gate for upstream streams; wired at composition with the shared limits. */
  gate?: WorkLaneGate | undefined;
  /** Injectable fetch so tests can run a mock OpenAI-compatible upstream. */
  fetchImpl?: typeof fetch;
  now?: () => number;
}

export interface AiCompleteInput {
  messages: AiMessage[];
  system?: string | undefined;
  temperature?: number | undefined;
  max_tokens?: number | undefined;
  /** Viewer BYOK key from `x-curio-byok`; never persisted, logged, or echoed. */
  byokKey?: string | null | undefined;
}

export interface AiBeginOptions {
  /** Aborts the upstream call and stream when the client cancels or disconnects. */
  signal?: AbortSignal | undefined;
}

export interface AiUsage {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
}

export type AiEvent =
  | { type: 'delta'; text: string }
  | { type: 'done'; usage: AiUsage; remaining: number; limit: number; model: string };

export interface AiStreamHandle {
  artifact: Artifact;
  version: ArtifactVersion;
  model: string;
  limit: number;
  remaining: number;
  events: AsyncIterable<AiEvent>;
}

export const DEFAULT_MAX_TOKENS = 1024;

/** Wall-clock ceiling for one upstream exchange, headers through the last streamed frame. */
export const AI_UPSTREAM_TIMEOUT_MS = 120_000;

/** Hard byte ceiling for one upstream completion stream (retained text + SSE framing). */
export const MAX_AI_UPSTREAM_BYTES = 4 * 1024 * 1024;

/**
 * Framing tokens charged per message (role delimiters and the message open/close markers),
 * following the per-message rule of thumb of OpenAI's chat tokenization.
 */
export const AI_MESSAGE_FRAMING_TOKENS = 4;

/** Tokens spent priming the assistant reply; providers count them on the input side. */
export const AI_REPLY_PRIMING_TOKENS = 3;

/** How often a reservation is re-clamped after a concurrent request took budget first. */
const MAX_RESERVATION_ATTEMPTS = 3;

export const AI_METRICS = {
  /** Settled usage differed from the tokens reserved before the upstream call. */
  usageDiscrepancies: 'ai_usage_discrepancies',
  /** Settled from the local estimate because the upstream sent no usable usage block. */
  usageEstimated: 'ai_usage_estimated',
} as const;

/** `# HELP` text published on `/metrics` for each counter above. */
export const AI_METRIC_HELP: Record<(typeof AI_METRICS)[keyof typeof AI_METRICS], string> = {
  [AI_METRICS.usageDiscrepancies]:
    'ai.complete streams whose settled token usage differed from the reservation held before the upstream call; the per-stream signed difference is in the ai.complete audit row.',
  [AI_METRICS.usageEstimated]:
    'ai.complete streams whose token usage was settled from a local estimate because the upstream reported none or a malformed one.',
};

/** UTC day key for the daily token ledger. */
export function utcDay(now: number): string {
  return new Date(now).toISOString().slice(0, 10);
}

/** Rough token estimate for a piece of text (≈4 characters per token), never below one. */
export function estimateTokens(text: string): number {
  return Math.max(1, estimateLength(text.length));
}

/** A streamed output only needs a running length, not a second copy of its text. */
function estimateLength(chars: number): number {
  return Math.ceil(chars / 4);
}

/**
 * Input tokens a request will cost before any output: the optional system prompt, every
 * message's role and content, framing per message, and the reply priming. Text is estimated
 * per piece (not on the concatenation), so the total errs towards the provider's count.
 */
export function estimateRequestInputTokens(
  input: Pick<AiCompleteInput, 'system' | 'messages'>,
): number {
  let total = AI_REPLY_PRIMING_TOKENS;
  if (input.system) {
    total += AI_MESSAGE_FRAMING_TOKENS + estimateTokens('system') + estimateTokens(input.system);
  }
  for (const message of input.messages) {
    total += AI_MESSAGE_FRAMING_TOKENS + estimateTokens(message.role) + estimateTokens(message.content);
  }
  return total;
}

/**
 * Validate a usage object reported upstream. `prompt_tokens` and `completion_tokens` must be
 * finite non-negative integers; `total_tokens` is recomputed when missing or inconsistent.
 * Anything else counts as malformed usage and returns null.
 */
export function parseUsage(raw: unknown): AiUsage | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const { prompt_tokens, completion_tokens } = raw as Record<string, unknown>;
  if (!isTokenCount(prompt_tokens) || !isTokenCount(completion_tokens)) return null;
  return {
    prompt_tokens,
    completion_tokens,
    total_tokens: prompt_tokens + completion_tokens,
  };
}

function isTokenCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

export class AiCompleteService {
  constructor(private readonly deps: AiCompleteDeps) {
    if (deps.metrics) {
      for (const [name, help] of Object.entries(AI_METRIC_HELP)) deps.metrics.describe(name, help);
    }
  }

  /**
   * Validate capability, viewer identity, and budget, then start the upstream stream.
   * Everything is checked before the upstream call; when the endpoint then fails before any
   * generation, the whole reservation is refunded and nothing is charged.
   */
  async begin(
    actor: Actor,
    slug: string,
    input: AiCompleteInput,
    options: AiBeginOptions = {},
  ): Promise<AiStreamHandle> {
    const policy = await this.deps.policy.get();
    if (!policy.CAP_AI_COMPLETE) {
      throw capabilityBlocked('ai.complete', 'CAP_AI_COMPLETE is disabled by operator policy.');
    }
    const access = await resolveAccess(this.deps.repo, actor, slug, { policy });
    assertCan(access, 'read', policy);
    // RT-6 / AC-4: anonymous public-link visitors never get AI calls.
    if (access.anonymous || !actor.userId) {
      throw authenticationRequired('AI calls require a signed-in viewer. Public-link visitors cannot use ai.complete.');
    }
    if (!access.artifact.capabilities.includes('ai.complete')) {
      throw capabilityBlocked('ai.complete', 'This artifact does not declare the "ai.complete" capability.');
    }
    const version = await loadVersion(this.deps.repo, access.artifact, access.artifact.currentVersion);
    if (!version.capabilities.includes('ai.complete')) {
      throw capabilityBlocked('ai.complete', 'The current version does not declare the "ai.complete" capability.');
    }
    if (!policy.AI_COMPLETE_AVAILABLE) {
      throw capabilityBlocked(
        'ai.complete',
        'No model endpoint is configured: set MODEL_BASE_URL + MODEL_API_KEY, or ALLOW_VIEWER_BYOK=true for viewer-supplied keys.',
      );
    }

    const byok = input.byokKey?.trim() ?? '';
    if (byok && !this.deps.config.ALLOW_VIEWER_BYOK) {
      throw new ServiceError(
        400,
        'byok_disabled',
        'Viewer-supplied model keys are disabled by operator policy (ALLOW_VIEWER_BYOK=false).',
      );
    }
    const baseUrl = this.deps.config.modelBaseUrl;
    if (!baseUrl) {
      throw capabilityBlocked(
        'ai.complete',
        'This deployment has no MODEL_BASE_URL; enable ALLOW_VIEWER_BYOK=true and enter your own key to use ai.complete.',
      );
    }
    const apiKey = byok || this.deps.config.MODEL_API_KEY || '';
    if (!apiKey) {
      throw capabilityBlocked('ai.complete', 'MODEL_API_KEY is not configured for the model endpoint.');
    }
    if (input.messages.length === 0) {
      throw new ServiceError(400, 'invalid_request', 'Provide at least one message.');
    }

    const userId = actor.userId;
    // Admit the stream before reserving budget or calling upstream: a saturated instance
    // must refuse promptly, and the slot stays held until the stream settles (or aborts).
    const lease = this.deps.gate ? await this.deps.gate.acquire() : null;
    const estimatedInputTokens = estimateRequestInputTokens(input);
    const requestedOutputTokens = Math.min(
      Math.max(input.max_tokens ?? DEFAULT_MAX_TOKENS, 1),
      AI_MAX_TOKENS_CAP,
    );
    const limit = this.deps.config.USER_DAILY_TOKENS;
    const now = this.deps.now?.() ?? Date.now();
    const day = utcDay(now);
    let budget: Awaited<ReturnType<AiCompleteService['reserveBudget']>>;
    try {
      budget = await this.reserveBudget(userId, day, limit, estimatedInputTokens, requestedOutputTokens, now);
    } catch (error) {
      lease?.release('failed');
      throw error;
    }
    if (!budget.ok) {
      lease?.release('cancelled');
      throw new ServiceError(
        429,
        'budget_exceeded',
        `Daily AI token budget exhausted: ${budget.used} of ${limit} tokens used today (USER_DAILY_TOKENS), and a request needs room for its ${estimatedInputTokens} input tokens plus at least one output token. The budget resets at 00:00 UTC.`,
        { limit, used: budget.used, remaining: budget.remaining, reset: '00:00 UTC' },
      );
    }

    const model = this.deps.config.modelModel;
    // The reservation is replaced by real usage exactly once, whichever way the call ends.
    const settlement = this.settlement(userId, day, limit, budget.totalReserved);
    let upstream: Response;
    try {
      upstream = await this.callUpstream({
        baseUrl,
        apiKey,
        model,
        input,
        maxOutputTokens: budget.maxOutputTokens,
        signal: options.signal,
      });
    } catch (error) {
      // Nothing was generated, so nothing is charged and the audit log records no call.
      await settlement.settle(0);
      lease?.release(options.signal?.aborted ? 'cancelled' : 'failed');
      if (options.signal?.aborted) throw cancelled();
      this.deps.logger.warn('ai_complete_upstream_error', {
        message: (error as Error).message,
      });
      throw new ServiceError(
        502,
        'model_unavailable',
        'The configured model endpoint could not be reached. Check MODEL_BASE_URL and MODEL_API_KEY.',
      );
    }
    if (!upstream.ok || !upstream.body) {
      await settlement.settle(0);
      lease?.release('failed');
      throw new ServiceError(
        502,
        'model_unavailable',
        `The configured model endpoint returned HTTP ${upstream.status}. No completion was produced.`,
        { status: upstream.status },
      );
    }

    const context: StreamContext = {
      userId,
      actor,
      artifact: access.artifact,
      version,
      model,
      limit,
      byok: byok.length > 0,
      settlement,
      reserved: budget.totalReserved,
      estimatedInputTokens,
      signal: options.signal,
      lease,
    };
    return {
      artifact: access.artifact,
      version,
      model,
      limit,
      remaining: budget.remaining,
      events: this.streamEvents(context, upstream.body),
    };
  }

  /**
   * Reserve `estimated input + permitted output` against the daily limit in one atomic update.
   * The output allowance is clamped to what is left after the input; when a concurrent
   * request wins the budget first the allowance is re-clamped against the fresh remainder
   * instead of simply refusing, until nothing but input would fit.
   */
  private async reserveBudget(
    userId: string,
    day: string,
    limit: number,
    estimatedInputTokens: number,
    requestedOutputTokens: number,
    now: number,
  ): Promise<
    | { ok: true; maxOutputTokens: number; totalReserved: number; remaining: number }
    | { ok: false; used: number; remaining: number }
  > {
    let refused: { ok: false; used: number; remaining: number } = {
      ok: false,
      used: 0,
      remaining: 0,
    };
    for (let attempt = 0; attempt < MAX_RESERVATION_ATTEMPTS; attempt += 1) {
      const used = await this.deps.repo.getAiUsage(userId, day);
      const remaining = Math.max(0, limit - used);
      // At least one output token must fit after the input.
      if (remaining <= estimatedInputTokens) {
        return { ok: false, used, remaining };
      }
      const maxOutputTokens = Math.min(requestedOutputTokens, remaining - estimatedInputTokens);
      const totalReserved = estimatedInputTokens + maxOutputTokens;
      const reservation = await this.deps.repo.reserveAiTokens(userId, day, totalReserved, limit, now);
      if (reservation.ok) {
        return { ok: true, maxOutputTokens, totalReserved, remaining: reservation.remaining };
      }
      refused = { ok: false, used: reservation.used, remaining: reservation.remaining };
    }
    return refused;
  }

  /**
   * Ledger handle for one reservation. `settle` replaces the reservation with `actual` tokens
   * exactly once (uncapped, so over-estimates are refunded and under-estimates charged) and
   * returns the remaining budget; every later call returns that same result, which keeps a
   * refund and a settlement from both applying to one reservation.
   */
  private settlement(userId: string, day: string, limit: number, reserved: number): AiSettlement {
    let settled: Promise<number> | null = null;
    return {
      settle: (actual: number) => {
        if (!settled) {
          const delta = actual - reserved;
          settled = this.deps.repo
            .addAiTokens(userId, day, delta, this.deps.now?.() ?? Date.now())
            .then((used) => Math.max(0, limit - used));
        }
        return settled;
      },
    };
  }

  /** Consume the upstream stream, settle the reservation, and audit the call (metadata only). */
  private async *streamEvents(
    context: StreamContext,
    body: ReadableStream<Uint8Array>,
  ): AsyncGenerator<AiEvent> {
    const { actor, userId, artifact, version, model, limit, settlement, signal, lease } = context;
    let completionChars = 0;
    let usage: AiUsage | null = null;
    let endedEarly: Error | null = null;
    let finished = false;
    let remaining = 0;
    let actual: AiUsage = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
    try {
      for await (const chunk of this.readUpstream(body, signal, (bytes) => lease?.retain(bytes))) {
        // Keep usage from a combined frame even if the consumer cancels at the yield.
        if (chunk.usage) usage = chunk.usage;
        if (chunk.text.length > 0) {
          completionChars += chunk.text.length;
          yield { type: 'delta', text: chunk.text };
        }
      }
      finished = true;
    } catch (error) {
      endedEarly = error instanceof Error ? error : new Error(String(error));
    } finally {
      // Runs once per stream, including when the consumer stops early (client cancellation).
      // Upstream usage replaces the reservation uncapped; without a usable usage block the
      // input estimate plus the text delivered so far is the best available count.
      const usageSource: UsageSource = usage ? 'upstream' : 'estimated';
      const completionTokens = estimateLength(completionChars);
      actual = usage ?? {
        prompt_tokens: context.estimatedInputTokens,
        completion_tokens: completionTokens,
        total_tokens: context.estimatedInputTokens + completionTokens,
      };
      try {
        remaining = await settlement.settle(actual.total_tokens);
        const discrepancy = actual.total_tokens - context.reserved;
        if (this.deps.metrics) {
          if (discrepancy !== 0) this.deps.metrics.increment(AI_METRICS.usageDiscrepancies);
          if (usageSource === 'estimated') this.deps.metrics.increment(AI_METRICS.usageEstimated);
        }
        await recordAudit(this.deps.repo, {
          ts: this.deps.now?.() ?? Date.now(),
          actorType: actor.via === 'agent' ? 'agent' : 'human',
          actorId: userId,
          action: 'ai.complete',
          artifactId: artifact.id,
          ip: actor.ip,
          userAgent: actor.userAgent,
          sessionId: actor.sessionId,
          // Metadata only: never prompts, completions, or keys (RT-6).
          details: {
            slug: artifact.slug,
            version: version.version,
            model,
            prompt_tokens: actual.prompt_tokens,
            completion_tokens: actual.completion_tokens,
            total_tokens: actual.total_tokens,
            byok: context.byok,
            remaining,
            estimated_input_tokens: context.estimatedInputTokens,
            reserved_tokens: context.reserved,
            usage_discrepancy: discrepancy,
            usage_source: usageSource,
            aborted: endedEarly !== null || signal?.aborted === true,
          },
        });
      } finally {
        // The slot is released only after the reservation is settled and the audit row is
        // written; bookkeeping errors can never leak capacity, and completion, failure,
        // aborts and timeouts all return to baseline.
        lease?.release(finished ? 'completed' : endedEarly && !signal?.aborted ? 'failed' : 'cancelled');
      }
    }

    if (endedEarly) {
      // A bounded-response refusal is our own stable error; transport details stay hidden.
      if (endedEarly instanceof ServiceError && endedEarly.code === 'ai_response_too_large') throw endedEarly;
      throw interrupted();
    }
    yield { type: 'done', usage: actual, remaining, limit, model };
  }

  private callUpstream(input: {
    baseUrl: string;
    apiKey: string;
    model: string;
    input: AiCompleteInput;
    maxOutputTokens: number;
    signal: AbortSignal | undefined;
  }): Promise<Response> {
    const doFetch = this.deps.fetchImpl ?? fetch;
    const timeout = AbortSignal.timeout(AI_UPSTREAM_TIMEOUT_MS);
    const signal = input.signal ? AbortSignal.any([input.signal, timeout]) : timeout;
    const messages = [
      ...(input.input.system ? [{ role: 'system' as const, content: input.input.system }] : []),
      ...input.input.messages.map((message) => ({ role: message.role, content: message.content })),
    ];
    return doFetch(`${input.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${input.apiKey}`,
      },
      body: JSON.stringify({
        model: input.model,
        messages,
        stream: true,
        stream_options: { include_usage: true },
        temperature: input.input.temperature ?? 0.7,
        max_tokens: input.maxOutputTokens,
        // RT-6: upstream tool use is always disabled for artifact calls.
        tool_choice: 'none',
      }),
      signal,
    });
  }

  /**
   * Parse an OpenAI-compatible SSE stream (`data: {...}` frames, terminated by `[DONE]`).
   * Reading stops promptly when `signal` aborts, whether or not the transport honours it.
   */
  private async *readUpstream(
    body: ReadableStream<Uint8Array>,
    signal?: AbortSignal,
    onBytes?: (total: number) => void,
  ): AsyncGenerator<{ text: string; usage: AiUsage | null }> {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    const abortWatch = signal ? rejectOnAbort(signal) : null;
    const pending: string[] = [];
    const maxFrameChars = 1024 * 1024;
    let totalBytes = 0;
    const parser = createParser({
      maxBufferSize: maxFrameChars,
      onEvent({ data }) {
        if (data.length > maxFrameChars) throw interrupted();
        pending.push(data);
      },
      onError(error) {
        if (error.type === 'max-buffer-size-exceeded') throw interrupted();
      },
    });
    try {
      for (;;) {
        const { value, done } = await (abortWatch ? Promise.race([reader.read(), abortWatch.promise]) : reader.read());
        if (!done && value) {
          totalBytes += value.byteLength;
          if (totalBytes > MAX_AI_UPSTREAM_BYTES) throw upstreamResponseTooLarge(totalBytes);
          onBytes?.(totalBytes);
        }
        // Flush a final unterminated event at EOF, including a trailing standalone CR.
        parser.feed(done ? decoder.decode() + '\n\n' : decoder.decode(value, { stream: true }));
        for (const data of pending) {
          if (data.trim() === '[DONE]') return;
          const parsed = parseFrame(data);
          if (parsed) yield parsed;
        }
        pending.length = 0;
        if (done) break;
      }
    } finally {
      // Stop listening before a later abort can reach a promise nobody awaits, and close
      // the upstream connection whenever the stream was left unfinished.
      abortWatch?.dispose();
      await reader.cancel().catch(() => undefined);
    }
  }
}

type UsageSource = 'upstream' | 'estimated';

interface AiSettlement {
  settle(actual: number): Promise<number>;
}

interface StreamContext {
  userId: string;
  actor: Actor;
  artifact: Artifact;
  version: ArtifactVersion;
  model: string;
  limit: number;
  byok: boolean;
  settlement: AiSettlement;
  reserved: number;
  estimatedInputTokens: number;
  signal: AbortSignal | undefined;
  lease: WorkLease | null;
}

/**
 * A promise that rejects as soon as `signal` aborts, and the way to stop waiting for that.
 * The caller must `dispose()` once it no longer races against `promise`.
 */
function rejectOnAbort(signal: AbortSignal): { promise: Promise<never>; dispose: () => void } {
  let reject!: (reason: unknown) => void;
  const promise = new Promise<never>((_, fail) => {
    reject = fail;
  });
  // A pending `Promise.race` receives the rejection through its own handler; this one keeps
  // an abort that arrives once nobody is racing from surfacing as an unhandled rejection.
  promise.catch(() => undefined);
  const onAbort = (): void => reject(signal.reason ?? new Error('aborted'));
  if (signal.aborted) onAbort();
  else signal.addEventListener('abort', onAbort, { once: true });
  return { promise, dispose: () => signal.removeEventListener('abort', onAbort) };
}

function cancelled(): ServiceError {
  // 499 (client closed request): the viewer left before the model answered.
  return new ServiceError(499, 'ai_complete_cancelled', 'The request was cancelled before the model responded.');
}

function interrupted(): ServiceError {
  // The transport's own error text is not echoed: it is not ours to disclose.
  return new ServiceError(
    502,
    'ai_complete_interrupted',
    'The completion stream ended early before the model finished.',
  );
}

function upstreamResponseTooLarge(observed: number): ServiceError {
  return new ServiceError(
    502,
    'ai_response_too_large',
    `The model endpoint sent more than the ${MAX_AI_UPSTREAM_BYTES}-byte limit for one completion stream (observed ${observed} bytes). Lower the output length (max_tokens) or ask the operator to check the model endpoint.`,
    { limit: MAX_AI_UPSTREAM_BYTES, observed, retry_after: 5 },
  );
}

function parseFrame(payload: string): { text: string; usage: AiUsage | null } | null {
  try {
    const parsed = JSON.parse(payload) as {
      choices?: { delta?: { content?: unknown } }[];
      usage?: unknown;
    };
    const delta = parsed.choices?.[0]?.delta?.content;
    const text = typeof delta === 'string' ? delta : '';
    const usage = parsed.usage ? parseUsage(parsed.usage) : null;
    if (text.length === 0 && !usage) return null;
    return { text, usage };
  } catch {
    return null;
  }
}
