/**
 * Comment tools. Comment bodies and anchored excerpts are user-entered, so list results are
 * returned inside `<untrusted_comments>` delimiters (CO-4, ST-6).
 */

import { z } from 'zod';
import { commentAnchorSchema } from '@curio/shared';
import { ok, takeIdempotencyKey, untrusted } from '../results.js';
import { slugFrom } from '../uri.js';
import type { McpToolName, ToolHandler } from '../contracts.js';

export const commentHandlers: Partial<Record<McpToolName, ToolHandler>> = {
  async curio_comments_list(ctx, args) {
    const input = z
      .object({ artifact: z.string(), include_resolved: z.boolean().optional() })
      .parse(args);
    const comments = await ctx.deps.comments.list(ctx.actor, slugFrom(input.artifact), {
      includeResolved: input.include_resolved !== false,
    });
    return untrusted('comments', { comments });
  },

  async curio_comment_add(ctx, args) {
    const { idempotencyKey, rest } = takeIdempotencyKey(args);
    const input = z
      .object({
        artifact: z.string(),
        body: z.string().min(1).max(10000),
        parent_id: z.string().optional(),
        anchor: commentAnchorSchema.optional(),
      })
      .parse(rest);
    const comment = await ctx.deps.comments.add(ctx.actor, slugFrom(input.artifact), {
      body: input.body,
      ...(input.parent_id ? { parent_id: input.parent_id } : {}),
      ...(input.anchor ? { anchor: input.anchor } : {}),
    }, idempotencyKey);
    return ok({ comment });
  },
};
