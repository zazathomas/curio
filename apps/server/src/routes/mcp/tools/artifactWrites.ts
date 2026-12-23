/**
 * Artifact mutation tools: create, full update, patch, delete, restore and fork. Every handler
 * calls the same `ArtifactService` methods as the REST routes (AI-8) and keeps proposal-lock,
 * capability-confirmation and idempotency behavior identical to the original route switch.
 */

import { z } from 'zod';
import { createArtifactSchema, forkSchema, mcpUpdateArtifactSchema } from '@curio/shared';
import {
  normalizeArtifactTypeArgument,
  ok,
  pendingCapabilityPayload,
  takeIdempotencyKey,
  withUntrustedNotice,
} from '../results.js';
import { slugFrom } from '../uri.js';
import { assertReadSha256 } from '../../../services/boundedReads.js';
import type { McpToolName, ToolHandler } from '../contracts.js';

export const artifactWriteHandlers: Partial<Record<McpToolName, ToolHandler>> = {
  async curio_create(ctx, args) {
    const { idempotencyKey, rest } = takeIdempotencyKey(args);
    // MCP accepts short type names (markdown, md, ...); normalize before validation and
    // before the idempotency fingerprint so short and canonical spellings replay identically.
    const normalizedType = normalizeArtifactTypeArgument(rest.type, ['type']);
    const normalizedRest =
      normalizedType === undefined || normalizedType === rest.type
        ? rest
        : { ...rest, type: normalizedType };
    const input = createArtifactSchema.parse(normalizedRest);
    const result = await ctx.deps.artifacts.create(ctx.actor, input, idempotencyKey);
    return ok({
      slug: result.slug,
      url: result.url,
      version: result.version,
      capabilities: result.capabilities,
      resource_uri: result.resource_uri,
      ...(result.sanitized
        ? { note: 'SVG was sanitized on publish (scripts/handlers/external refs removed).' }
        : result.note
          ? { note: result.note }
          : {}),
      ...(result.transpiled ? { note_transpiled: 'React/TSX compiled server-side on publish.' } : {}),
      ...(result.warnings?.length ? { warnings: result.warnings } : {}),
    });
  },

  async curio_update(ctx, args) {
    const input = mcpUpdateArtifactSchema.parse(args);
    const { artifact: artifactRef, ...updateInput } = input;
    const result = await ctx.deps.artifacts.update(ctx.actor, slugFrom(artifactRef), updateInput);
    if (result.status === 'proposal_created') {
      return ok({
        status: 'proposal_created',
        proposal_id: result.proposal_id,
        proposal_url: result.proposal_url,
        base_version: result.base_version,
        message:
          'This artifact requires proposals for agent edits (agent_proposal_lock). The change is staged for review; nothing was published.',
      });
    }
    return ok({
      slug: result.slug,
      url: result.url,
      version: result.version,
      capabilities: result.capabilities,
      resource_uri: result.resource_uri,
      ...(result.no_op ? { no_op: true } : {}),
      ...(result.note ? { note: result.note } : {}),
      ...(result.warnings?.length ? { warnings: result.warnings } : {}),
      ...pendingCapabilityPayload(result),
    });
  },

  async curio_patch(ctx, args) {
    const input = z
      .object({
        artifact: z.string(),
        patches: z
          .array(
            z
              .object({ file: z.string().optional(), search: z.string(), replace: z.string() })
              .strict(),
          )
          .min(1),
        parent_version: z.number().int().positive(),
        if_sha256: z.string().regex(/^[a-f0-9]{64}$/).optional(),
        change_note: z.string().optional(),
      })
      .strict()
      .parse(args);
    const { artifact: artifactRef, if_sha256: ifSha256, ...patchInput } = input;
    const slug = slugFrom(artifactRef);
    // Optional preflight only: parent_version is still the authoritative optimistic lock.
    if (ifSha256 !== undefined) {
      await assertReadSha256(ctx.deps.artifacts, ctx.actor, slug, input.parent_version, ifSha256);
    }
    const result = await ctx.deps.artifacts.patch(ctx.actor, slug, patchInput as never);
    if (result.status === 'proposal_created') {
      return ok({
        status: 'proposal_created',
        proposal_id: result.proposal_id,
        proposal_url: result.proposal_url,
        base_version: result.base_version,
        applied_hunks: result.applied_hunks,
        message:
          'This artifact requires proposals for agent edits (agent_proposal_lock). The change is staged for review; nothing was published.',
      });
    }
    return ok({
      slug: result.slug,
      url: result.url,
      version: result.version,
      applied_hunks: result.applied_hunks,
      capabilities: result.capabilities,
      resource_uri: result.resource_uri,
      ...('no_op' in result && result.no_op ? { no_op: true } : {}),
      ...(result.warnings?.length ? { warnings: result.warnings } : {}),
      ...pendingCapabilityPayload(result),
    });
  },

  async curio_delete(ctx, args) {
    const input = z.object({ artifact: z.string() }).parse(args);
    const result = await ctx.deps.artifacts.remove(ctx.actor, slugFrom(input.artifact));
    if ('pending_confirmation' in result) {
      return ok({
        status: 'pending_confirmation',
        confirmation_id: result.confirmation_id,
        confirmation_url: result.confirmation_url,
        code: result.code,
        expires_at: result.expires_at,
        message:
          'This artifact has other grantees, so deletion requires human approval. Share the confirmation URL with the owner.',
      });
    }
    return ok({ status: 'deleted', slug: result.slug });
  },

  async curio_restore(ctx, args) {
    const input = z
      .object({
        artifact: z.string(),
        version: z.number().int().positive(),
        change_note: z.string().optional(),
      })
      .parse(args);
    const result = await ctx.deps.artifacts.restore(ctx.actor, slugFrom(input.artifact), {
      version: input.version,
      ...(input.change_note ? { change_note: input.change_note } : {}),
    });
    const payload = {
      slug: result.slug,
      url: result.url,
      version: result.version,
      restored_from: input.version,
      capabilities: result.capabilities,
      change_note: result.change_note,
      resource_uri: result.resource_uri,
      ...(result.no_op ? { no_op: true } : {}),
      ...pendingCapabilityPayload(result),
    };
    // A note that matches the caller's input is an echo of this call; otherwise the echoed
    // note may be another user's version note (for example on a no-op restore).
    const echoesCaller = input.change_note !== undefined && result.change_note === input.change_note;
    return echoesCaller
      ? ok(payload)
      : ok(withUntrustedNotice(payload, ['version_notes'], { includeKinds: true }));
  },

  async curio_fork(ctx, args) {
    const { idempotencyKey, rest } = takeIdempotencyKey(args);
    // Validate the identifier inside an object so a missing argument reports
    // `path: ["artifact"]` / `artifact: Required` instead of a root-level Zod issue.
    const { artifact, ...options } = z.object({ artifact: z.string() }).passthrough().parse(rest);
    const result = await ctx.deps.artifacts.fork(
      ctx.actor,
      slugFrom(artifact),
      forkSchema.parse(options),
      idempotencyKey,
    );
    return ok({
      slug: result.slug,
      url: result.url,
      version: result.version,
      forked_from: result.forked_from_slug,
      forked_from_version: result.forked_from_version,
      capabilities: result.capabilities,
      resource_uri: result.resource_uri,
    });
  },
};
