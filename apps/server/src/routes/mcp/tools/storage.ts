/**
 * Artifact storage tools. Read values are user-entered and fenced as untrusted data; writes
 * require the opt-in `curio:storage_write` scope and the same role rules as the sandbox.
 */

import { z } from 'zod';
import { ServiceError } from '../../../services/errors.js';
import { ok, untrusted } from '../results.js';
import { slugFrom } from '../uri.js';
import type { McpToolName, ToolHandler } from '../contracts.js';

export const storageHandlers: Partial<Record<McpToolName, ToolHandler>> = {
  async curio_storage_read(ctx, args) {
    const input = z
      .object({
        artifact: z.string(),
        key: z.string().optional(),
        prefix: z.string().optional(),
        limit: z.number().int().min(1).max(1000).optional(),
      })
      .parse(args);
    const slug = slugFrom(input.artifact);
    const payload = input.key
      ? {
          namespace: (await ctx.deps.storage.usage(ctx.actor, slug)).namespace,
          records: [await ctx.deps.storage.get(ctx.actor, slug, input.key)],
        }
      : await ctx.deps.storage.list(ctx.actor, slug, {
          ...(input.prefix ? { prefix: input.prefix } : {}),
          ...(input.limit ? { limit: input.limit } : {}),
        });
    return untrusted('artifact_storage', payload);
  },

  async curio_storage_write(ctx, args) {
    const input = z
      .object({
        artifact: z.string(),
        op: z.enum(['set', 'delete']),
        key: z.string(),
        value: z.unknown().optional(),
        if_updated_at: z.number().int().nonnegative().nullable().optional(),
      })
      .parse(args);
    const slug = slugFrom(input.artifact);
    if (input.op === 'delete') {
      const removed = await ctx.deps.storage.remove(ctx.actor, slug, input.key);
      return ok({ ...removed, namespace: (await ctx.deps.storage.usage(ctx.actor, slug)).namespace });
    }
    if (input.value === undefined) {
      throw new ServiceError(400, 'invalid_request', 'op=set requires a "value".');
    }
    const record = await ctx.deps.storage.set(ctx.actor, slug, input.key, input.value, {
      ...(input.if_updated_at === undefined ? {} : { ifUpdatedAt: input.if_updated_at }),
    });
    return ok({ namespace: (await ctx.deps.storage.usage(ctx.actor, slug)).namespace, record });
  },
};
