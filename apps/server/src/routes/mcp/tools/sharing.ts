/**
 * Sharing and governance tools: invite, revoke, inspect grants, and toggle artifact
 * governance flags. Policy-gated writes return the HL-2 pending-confirmation payload from the
 * shared services instead of executing.
 */

import { z } from 'zod';
import {
  emailSchema,
  inviteDeliverySchema,
  MAX_GRANT_EXPIRY_HOURS,
  mcpSetGovernanceSchema,
} from '@curio/shared';
import { ServiceError } from '../../../services/errors.js';
import { ok, takeIdempotencyKey, withUntrustedNotice } from '../results.js';
import { slugFrom } from '../uri.js';
import type { McpToolName, ToolHandler } from '../contracts.js';

export const sharingHandlers: Partial<Record<McpToolName, ToolHandler>> = {
  async curio_share(ctx, args) {
    const { idempotencyKey, rest } = takeIdempotencyKey(args);
    const input = z
      .object({
        artifact: z.string(),
        emails: z.array(emailSchema).default([]),
        groups: z.array(z.string()).default([]),
        role: z.enum(['viewer', 'contributor', 'editor']),
        // M23: time-bounded (JIT) grants; null means unlimited.
        expires_in_hours: z.number().int().positive().max(MAX_GRANT_EXPIRY_HOURS).nullable().optional(),
        expires_at: z.string().datetime({ offset: true }).nullable().optional(),
        // AUTH-7: the service rejects anything but the policy default for agents.
        delivery: inviteDeliverySchema.optional(),
      })
      .refine((value) => value.emails.length > 0 || value.groups.length > 0, {
        message: 'Provide at least one email address or group.',
      })
      .refine((value) => !(value.expires_in_hours !== undefined && value.expires_at !== undefined), {
        message: 'Provide expires_in_hours or expires_at, not both.',
      })
      .parse(rest);
    const result = await ctx.deps.sharing.invite(ctx.actor, slugFrom(input.artifact), {
      emails: input.emails,
      ...(input.groups.length > 0 ? { groups: input.groups } : {}),
      role: input.role,
      ...(input.expires_in_hours === undefined ? {} : { expires_in_hours: input.expires_in_hours }),
      ...(input.expires_at === undefined ? {} : { expires_at: input.expires_at }),
      ...(input.delivery === undefined ? {} : { delivery: input.delivery }),
    }, {}, idempotencyKey);
    return ok({
      results: result.results,
      ...(result.pending
        ? {
            status: 'pending_confirmation',
            confirmation_url: result.pending.confirmation_url,
            code: result.pending.code,
            expires_at: result.pending.expires_at,
          }
        : {}),
    });
  },

  async curio_revoke(ctx, args) {
    const { idempotencyKey, rest } = takeIdempotencyKey(args);
    const input = z
      .object({
        artifact: z.string(),
        emails: z.array(emailSchema).default([]),
        groups: z.array(z.string()).default([]),
      })
      .refine((value) => value.emails.length > 0 || value.groups.length > 0, {
        message: 'Provide at least one email address or group.',
      })
      .parse(rest);
    const result = await ctx.deps.sharing.revoke(
      ctx.actor,
      slugFrom(input.artifact),
      input.emails,
      input.groups,
      idempotencyKey,
    );
    return ok({ results: result.results });
  },

  async curio_sharing(ctx, args) {
    const input = z.object({ artifact: z.string() }).parse(args);
    const view = await ctx.deps.sharing.view(ctx.actor, slugFrom(input.artifact));
    const payload = {
      grants: view.grants.map((grant) => ({
        principal: grant.principal_name,
        principal_kind: grant.principal_kind,
        role: grant.role,
        status: grant.status,
        invited_at: grant.invited_at,
        expires_at: grant.expires_at,
      })),
      public: view.public,
      agent_share_lock: view.agent_share_lock,
      agent_proposal_lock: view.agent_proposal_lock,
      is_template: view.is_template,
      capabilities: view.capabilities,
      pending_invites: view.pending_invites,
    };
    return view.grants.length > 0 || view.pending_invites.length > 0
      ? ok(withUntrustedNotice(payload, ['sharing_metadata'], { includeKinds: true }))
      : ok(payload);
  },

  async curio_set_governance(ctx, args) {
    const { idempotencyKey, rest } = takeIdempotencyKey(args);
    const input = mcpSetGovernanceSchema.parse(rest);
    // A keyed retry only has a replay record for the public-link toggle, so reject any
    // mixed or non-public update before the first write instead of repeating the other
    // settings on a retry that is meant to be deduplicated.
    const nonPublicFlags = [
      input.agent_proposal_lock,
      input.agent_share_lock,
      input.forking_disabled,
      input.max_versions,
      input.truncate,
      input.expected_versions,
    ];
    if (idempotencyKey !== undefined && (input.public === undefined || nonPublicFlags.some((flag) => flag !== undefined))) {
      throw new ServiceError(
        400,
        'idempotency_key_unsupported',
        'curio_set_governance supports idempotency_key only when public is the sole governance setting. Retry without a key for mixed or non-public updates.',
        { tool: 'curio_set_governance', supported: 'public' },
      );
    }
    const slug = slugFrom(input.artifact);
    const updated: Record<string, unknown> = { slug };
    if (input.agent_proposal_lock !== undefined) {
      const res = await ctx.deps.proposals.setLock(ctx.actor, slug, input.agent_proposal_lock);
      updated.agent_proposal_lock = res.agent_proposal_lock;
    }
    if (input.agent_share_lock !== undefined) {
      const res = await ctx.deps.sharing.setShareLock(ctx.actor, slug, input.agent_share_lock);
      updated.agent_share_lock = res.agent_share_lock;
    }
    if (input.forking_disabled !== undefined) {
      const res = await ctx.deps.artifacts.setForkingDisabled(ctx.actor, slug, input.forking_disabled);
      updated.forking_disabled = res.forking_disabled;
    }
    if (input.max_versions !== undefined) {
      const res = await ctx.deps.artifacts.setMaxVersions(ctx.actor, slug, input.max_versions, {
        truncate: input.truncate === true,
        ...(input.expected_versions !== undefined ? { expectedVersions: input.expected_versions } : {}),
      });
      updated.max_versions = res.max_versions;
      updated.effective_max_versions = res.effective_max_versions;
    }
    if (input.public !== undefined) {
      const res = await ctx.deps.sharing.setPublic(ctx.actor, slug, input.public, {}, idempotencyKey);
      if ('pending_confirmation' in res) {
        updated.status = 'pending_confirmation';
        updated.confirmation_id = res.confirmation_id;
        updated.confirmation_url = res.confirmation_url;
        updated.code = res.code;
        updated.expires_at = res.expires_at;
        updated.message =
          'Enabling a public link via an agent requires human approval. Share the confirmation URL with the owner.';
      } else {
        updated.public = res.public;
      }
    }
    return ok(updated);
  },
};
