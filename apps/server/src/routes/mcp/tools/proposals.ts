/**
 * Staged edit proposal tools (M24). Every handler calls the same `ProposalService` methods as
 * its REST counterpart, so role checks, the agent proposal lock, publish-time re-scans,
 * version conflicts and audit behavior cannot diverge. Titles and summaries are user-entered
 * and travel inside untrusted-data fences.
 */

import { z } from 'zod';
import { createProposalSchema } from '@curio/shared';
import { takeIdempotencyKey, untrusted } from '../results.js';
import { slugFrom } from '../uri.js';
import { proposalReviewPath } from '../../../services/proposalLinks.js';
import type { McpToolName, ToolHandler } from '../contracts.js';

export const proposalHandlers: Partial<Record<McpToolName, ToolHandler>> = {
  async curio_propose(ctx, args) {
    const { idempotencyKey, rest } = takeIdempotencyKey(args);
    const { artifact, ...options } = rest;
    const slug = slugFrom(z.string().parse(artifact));
    const result = await ctx.deps.proposals.create(ctx.actor, slug, createProposalSchema.parse(options), idempotencyKey);
    // The title is user-entered: keep the structured fields but fence the text form.
    return untrusted('proposal_created', {
      status: 'proposal_created',
      proposal_id: result.proposal.id,
      proposal_url: `${ctx.deps.config.baseUrl}${proposalReviewPath(slug, result.proposal.id)}`,
      base_version: result.proposal.base_version,
      title: result.proposal.title,
      revises_proposal_id: result.proposal.revises_proposal_id,
      message:
        'The change is staged for review. Nothing was published: an editor or the owner merges it into a new version.',
    });
  },

  async curio_proposals_list(ctx, args) {
    const input = z
      .object({
        artifact: z.string(),
        status: z.enum(['open', 'merged', 'rejected', 'superseded', 'all']).default('open'),
        limit: z.number().int().min(1).max(100).default(25),
        offset: z.number().int().min(0).default(0),
      })
      .strict()
      .parse(args);
    const slug = slugFrom(input.artifact);
    // The service page is already the requested slice; `total` comes from an exact
    // count so it stays correct past the repo's 100-row default.
    const list = await ctx.deps.proposals.list(ctx.actor, slug, {
      status: input.status,
      limit: input.limit,
      offset: input.offset,
    });
    const page = list.proposals;
    const hasMore = list.has_more;
    return untrusted('edit_proposals', {
      slug,
      current_version: list.current_version,
      can_review: list.can_review,
      total: list.total,
      limit: input.limit,
      offset: input.offset,
      has_more: hasMore,
      ...(hasMore ? { next_offset: input.offset + page.length } : {}),
      proposals: page.map((proposal) => ({
        id: proposal.id,
        title: proposal.title,
        summary: proposal.summary,
        status: proposal.status,
        base_version: proposal.base_version,
        stale: proposal.stale,
        diff: proposal.diff,
        diff_truncated: proposal.diff_truncated ?? false,
        author_email: proposal.author_email,
        created_at: proposal.created_at,
        merged_version: proposal.merged_version,
        rejection_reason: proposal.rejection_reason,
        revises_proposal_id: proposal.revises_proposal_id,
        link_kind: proposal.link_kind,
        hunk_count: proposal.hunk_count,
        reapply: proposal.reapply,
      })),
    });
  },

  async curio_proposal_merge(ctx, args) {
    // Same service call as POST /api/v1/artifacts/:slug/proposals/:id/merge: role +
    // agent_proposal_lock checks, publish-time re-scan, version-conflict diff, audit.
    const { idempotencyKey, rest } = takeIdempotencyKey(args);
    const input = z
      .object({
        artifact: z.string(),
        proposal_id: z.string().trim().min(1),
        force: z.boolean().optional(),
      })
      .strict()
      .parse(rest);
    const slug = slugFrom(input.artifact);
    const result = await ctx.deps.proposals.merge(ctx.actor, slug, input.proposal_id, {
      ...(input.force === undefined ? {} : { force: input.force }),
    }, idempotencyKey);
    // Proposal titles, summaries and change notes are user-entered.
    return untrusted('proposal_merged', {
      status: 'merged',
      slug,
      url: `${ctx.deps.config.baseUrl}/a/${slug}`,
      resource_uri: `curio://${slug}`,
      proposal: result.proposal,
      version: result.version,
      change_note: result.change_note,
      capabilities: result.capabilities,
      ...(result.warnings?.length ? { warnings: result.warnings } : {}),
      message: `Proposal "${result.proposal.title}" is now version ${result.version}.`,
    });
  },

  async curio_proposal_reject(ctx, args) {
    // Same service call as POST /api/v1/artifacts/:slug/proposals/:id/reject: editors and
    // owners reject any proposal, authors may withdraw their own, nothing else changes.
    const { idempotencyKey, rest } = takeIdempotencyKey(args);
    const input = z
      .object({
        artifact: z.string(),
        proposal_id: z.string().trim().min(1),
        reason: z.string().trim().max(500).optional(),
      })
      .strict()
      .parse(rest);
    const slug = slugFrom(input.artifact);
    const result = await ctx.deps.proposals.reject(ctx.actor, slug, input.proposal_id, input.reason, idempotencyKey);
    return untrusted('proposal_rejected', {
      status: 'rejected',
      slug,
      url: `${ctx.deps.config.baseUrl}/a/${slug}`,
      proposal: result.proposal,
      message: `Proposal "${result.proposal.title}" was closed without merging.`,
    });
  },

  async curio_proposal_reapply(ctx, args) {
    // Same service call as POST /api/v1/artifacts/:slug/proposals/:id/reapply: propose
    // rights, source visibility, exact-match hunks, atomic version guard, audit.
    const { idempotencyKey, rest } = takeIdempotencyKey(args);
    const input = z
      .object({
        artifact: z.string(),
        proposal_id: z.string().trim().min(1),
        expected_current_version: z.number().int().positive(),
      })
      .strict()
      .parse(rest);
    const slug = slugFrom(input.artifact);
    const result = await ctx.deps.proposals.reapply(ctx.actor, slug, input.proposal_id, {
      expected_current_version: input.expected_current_version,
    }, idempotencyKey);
    // Titles and summaries are user-entered, so the new proposal travels inside a fence.
    return untrusted('proposal_reapplied', {
      status: 'proposal_reapplied',
      slug,
      proposal_url: `${ctx.deps.config.baseUrl}${proposalReviewPath(slug, result.proposal.id)}`,
      reapplied_from: result.reapplied_from,
      version: result.version,
      applied_hunks: result.applied_hunks,
      proposal: result.proposal,
      message: `The hunks now sit on a new open proposal against v${result.version}; nothing was merged. An editor or the owner still has to merge it.`,
    });
  },
};
