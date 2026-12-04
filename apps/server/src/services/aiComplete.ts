/**
 * In-artifact AI calls (RT-6): `ai.complete` proxied to an operator-configured
 * OpenAI-compatible endpoint, or to a viewer BYOK key when the operator allows it.
 *
 * Privacy and control guarantees:
 *  - anonymous public-link visitors are always rejected;
 *  - tool use is disabled (`tools` is never sent, `tool_choice: "none"`);
 *  - per-viewer daily budgets are reserved *before* the upstream call (RT-6);
 *  - prompts, completions and BYOK keys never reach logs, audit rows, or error bodies.
 */

import type { AppConfig } from '../config.js';
import type { Actor } from '../context.js';
import type { Artifact, ArtifactVersion } from '../db/types.js';
import type { Repo } from '../db/repo.js';
import type { Logger } from '../logger.js';
import { AI_MAX_TOKENS_CAP, type AiMessage } from '@curio/shared';
import { recordAudit } from './audit.js';
import { capabilityBlocked, ServiceError, authenticationRequired } from './errors.js';
import type { PolicyService } from './policy.js';
import { assertCan, loadVersion, resolveAccess } from './sharing.js';

export interface AiCompleteDeps {
  repo: Repo;
  policy: PolicyService;
  config: AppConfig;
  logger: Logger;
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

/** UTC day key for the daily token ledger. */
export function utcDay(now: number): string {
  return new Date(now).toISOString().slice(0, 10);
}

/** Rough token estimate used only when an upstream omits `usage` (≈4 chars/token). */
export function estimateTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / 4));
}

export class AiCompleteService {
  constructor(private readonly deps: AiCompleteDeps) {}

  /**
   * Validate capability, viewer identity, and budget, then start the upstream stream.
   * Everything is checked before the upstream call, and the reservation is refunded if
   * the endpoint fails.
   */
  async begin(actor: Actor, slug: string, input: AiCompleteInput): Promise<AiStreamHandle> {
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

    const requestedTokens = Math.min(Math.max(input.max_tokens ?? DEFAULT_MAX_TOKENS, 1), AI_MAX_TOKENS_CAP);
    const now = this.deps.now?.() ?? Date.now();
    const day = utcDay(now);
    const limit = this.deps.config.USER_DAILY_TOKENS;
    const usedToday = await this.deps.repo.getAiUsage(actor.userId, day);
    const remainingToday = Math.max(0, limit - usedToday);
    if (remainingToday <= 0) {
      throw new ServiceError(
        429,
        'budget_exceeded',
        `Daily AI token budget exhausted: ${usedToday} of ${limit} tokens used today (USER_DAILY_TOKENS). The budget resets at 00:00 UTC.`,
        { limit, used: usedToday, remaining: 0, reset: '00:00 UTC' },
      );
    }
    // Clamp the completion to the tokens left today so a single request cannot overshoot.
    const maxTokens = Math.min(requestedTokens, remainingToday);
    const reservation = await this.deps.repo.reserveAiTokens(actor.userId, day, maxTokens, limit, now);
    if (!reservation.ok) {
      throw new ServiceError(
        429,
        'budget_exceeded',
        `Daily AI token budget exhausted: ${reservation.used} of ${limit} tokens used today (USER_DAILY_TOKENS). The budget resets at 00:00 UTC.`,
        { limit, used: reservation.used, remaining: reservation.remaining, reset: '00:00 UTC' },
      );
    }

    const model = this.deps.config.modelModel;
    const started = { artifact: access.artifact, version, model, limit };
    let upstream: Response;
    try {
      upstream = await this.callUpstream({ baseUrl, apiKey, model, input, maxTokens });
    } catch (error) {
      await this.refund(actor.userId, day, maxTokens);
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
      await this.refund(actor.userId, day, maxTokens);
      throw new ServiceError(
        502,
        'model_unavailable',
        `The configured model endpoint returned HTTP ${upstream.status}. No completion was produced.`,
        { status: upstream.status },
      );
    }

    const service = this.deps;
    const settle = (usedTokens: number) => this.settle(actor.userId as string, day, maxTokens, usedTokens, limit);
    const refundOrSettle = settle;
    const readUpstream = (body: ReadableStream<Uint8Array>) => this.readUpstream(body);
    const viewerId = actor.userId as string;
    async function* events(): AsyncGenerator<AiEvent> {
      const promptText = input.messages.map((message) => message.content).join('\n');
      let completion = '';
      let usage: AiUsage | null = null;
      try {
        for await (const chunk of readUpstream(upstream.body as ReadableStream<Uint8Array>)) {
          if (chunk.text.length > 0) {
            completion += chunk.text;
            yield { type: 'delta', text: chunk.text };
          }
          if (chunk.usage) usage = chunk.usage;
        }
      } finally {
        const actual: AiUsage =
          usage ?? {
            prompt_tokens: estimateTokens(promptText),
            completion_tokens: completion.length > 0 ? estimateTokens(completion) : 0,
            total_tokens: estimateTokens(promptText) + (completion.length > 0 ? estimateTokens(completion) : 0),
          };
        const metered = Math.min(maxTokens, actual.total_tokens);
        const remaining = await refundOrSettle(metered);
        await recordAudit(service.repo, {
          ts: service.now?.() ?? Date.now(),
          actorType: actor.via === 'agent' ? 'agent' : 'human',
          actorId: viewerId,
          action: 'ai.complete',
          artifactId: access.artifact.id,
          ip: actor.ip,
          userAgent: actor.userAgent,
          sessionId: actor.sessionId,
          // Metadata only: never prompts, completions, or keys (RT-6).
          details: {
            slug: access.artifact.slug,
            version: version.version,
            model,
            prompt_tokens: actual.prompt_tokens,
            completion_tokens: actual.completion_tokens,
            total_tokens: actual.total_tokens,
            byok: byok.length > 0,
            remaining,
          },
        });
        yield { type: 'done', usage: actual, remaining, limit, model };
      }
    }

    return { ...started, remaining: reservation.remaining, events: events() };
  }

  private async callUpstream(input: {
    baseUrl: string;
    apiKey: string;
    model: string;
    input: AiCompleteInput;
    maxTokens: number;
  }): Promise<Response> {
    const doFetch = this.deps.fetchImpl ?? fetch;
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
        max_tokens: input.maxTokens,
        // RT-6: upstream tool use is always disabled for artifact calls.
        tool_choice: 'none',
      }),
      signal: AbortSignal.timeout(120_000),
    });
  }

  /** Parse an OpenAI-compatible SSE stream (`data: {...}` frames, terminated by `[DONE]`). */
  private async *readUpstream(
    body: ReadableStream<Uint8Array>,
  ): AsyncGenerator<{ text: string; usage: AiUsage | null }> {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let separator = buffer.indexOf('\n\n');
        while (separator !== -1) {
          const frame = buffer.slice(0, separator);
          buffer = buffer.slice(separator + 2);
          const parsed = parseFrame(frame);
          if (parsed) yield parsed;
          separator = buffer.indexOf('\n\n');
        }
      }
      const tail = parseFrame(buffer);
      if (tail) yield tail;
    } finally {
      reader.releaseLock();
    }
  }

  private async refund(userId: string, day: string, reserved: number): Promise<void> {
    await this.deps.repo.addAiTokens(userId, day, -reserved, this.deps.now?.() ?? Date.now());
  }

  /** Reconcile the reservation with the tokens actually used; returns remaining budget. */
  private async settle(
    userId: string,
    day: string,
    reserved: number,
    actual: number,
    limit: number,
  ): Promise<number> {
    const delta = actual - reserved;
    const used = delta === 0
      ? await this.deps.repo.getAiUsage(userId, day)
      : await this.deps.repo.addAiTokens(userId, day, delta, this.deps.now?.() ?? Date.now());
    return Math.max(0, limit - used);
  }
}

function parseFrame(frame: string): { text: string; usage: AiUsage | null } | null {
  const lines = frame.split('\n');
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('data:')) continue;
    const payload = trimmed.slice('data:'.length).trim();
    if (payload.length === 0 || payload === '[DONE]') return null;
    try {
      const parsed = JSON.parse(payload) as {
        choices?: { delta?: { content?: unknown } }[];
        usage?: { prompt_tokens?: unknown; completion_tokens?: unknown; total_tokens?: unknown };
      };
      const delta = parsed.choices?.[0]?.delta?.content;
      const text = typeof delta === 'string' ? delta : '';
      const usage = parsed.usage
        ? {
            prompt_tokens: Number(parsed.usage.prompt_tokens ?? 0),
            completion_tokens: Number(parsed.usage.completion_tokens ?? 0),
            total_tokens: Number(parsed.usage.total_tokens ?? 0),
          }
        : null;
      if (text.length === 0 && !usage) return null;
      return { text, usage };
    } catch {
      return null;
    }
  }
  return null;
}
