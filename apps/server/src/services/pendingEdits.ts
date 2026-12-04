/**
 * Selection-bound pending edit requests (ED-4).
 *
 * A human highlights Markdown text, a code range, a CSV cell, a slide, or an Excalidraw
 * element and files a request. Agents read the open queue through
 * `curio_get(include_pending: true)` (fenced as untrusted content) and the queue is closed
 * automatically when a new version lands, recording `resolved_version`.
 */

import type { CommentAnchor, Role } from '@curio/shared';
import type { Actor } from '../context.js';
import type { PendingEditRequest, PendingEditStatus } from '../db/types.js';
import type { Repo } from '../db/repo.js';
import type { Logger } from '../logger.js';
import { recordAudit } from './audit.js';
import type { Broker, UserInboxEvent } from './broker.js';
import { uuid } from './crypto.js';
import { accessDenied, invalidRequest, notFound } from './errors.js';
import type { PolicyService } from './policy.js';
import { assertCan, resolveAccess } from './sharing.js';

export interface PendingEditServiceDeps {
  repo: Repo;
  policy: PolicyService;
  broker: Broker;
  logger: Logger;
}

export interface PendingEditView {
  id: string;
  anchor: CommentAnchor;
  excerpt: string;
  instruction: string;
  created_by: string | null;
  created_by_email: string | null;
  status: PendingEditStatus;
  created_at: number;
  resolved_version: number | null;
  resolved_at: number | null;
}

function anchorOf(request: PendingEditRequest): CommentAnchor {
  try {
    return JSON.parse(request.anchorJson) as CommentAnchor;
  } catch {
    return { kind: 'markdown_range', quote: request.excerpt };
  }
}

export class PendingEditService {
  constructor(private readonly deps: PendingEditServiceDeps) {}

  private async view(request: PendingEditRequest): Promise<PendingEditView> {
    const author = await this.deps.repo.findUserById(request.createdBy);
    return {
      id: request.id,
      anchor: anchorOf(request),
      excerpt: request.excerpt,
      instruction: request.instruction,
      created_by: request.createdBy,
      created_by_email: author?.email ?? null,
      status: request.status,
      created_at: request.createdAt,
      resolved_version: request.resolvedVersion,
      resolved_at: request.resolvedAt,
    };
  }

  private validateAnchor(anchor: CommentAnchor): void {
    if (anchor.kind === 'code_line' && anchor.endLine !== undefined && anchor.endLine < anchor.startLine) {
      throw invalidRequest('endLine must be greater than or equal to startLine.');
    }
  }

  async create(
    actor: Actor,
    slug: string,
    input: { anchor: CommentAnchor; excerpt: string; instruction: string },
  ): Promise<PendingEditView> {
    const policy = await this.deps.policy.get();
    const access = await resolveAccess(this.deps.repo, actor, slug, { policy });
    if (access.artifact.public) {
      throw invalidRequest('Edit requests are disabled while an artifact has a public link.');
    }
    assertCan(access, 'comment', policy);
    if (!actor.userId) throw accessDenied();
    this.validateAnchor(input.anchor);
    const excerpt = input.excerpt.trim();
    const instruction = input.instruction.trim();
    if (excerpt.length === 0) throw invalidRequest('Select something to edit (the excerpt is empty).');
    if (instruction.length === 0) throw invalidRequest('Describe the change you want.');

    const now = Date.now();
    const request: PendingEditRequest = {
      id: uuid(),
      artifactId: access.artifact.id,
      anchorJson: JSON.stringify(input.anchor),
      excerpt,
      instruction,
      createdBy: actor.userId,
      status: 'open',
      createdAt: now,
      resolvedVersion: null,
      resolvedAt: null,
    };
    await this.deps.repo.insertPendingEdit(request);
    await recordAudit(this.deps.repo, {
      ts: now,
      actorType: actor.via === 'agent' ? 'agent' : 'human',
      actorId: actor.userId,
      action: 'pending_edit.created',
      artifactId: access.artifact.id,
      ip: actor.ip,
      userAgent: actor.userAgent,
      sessionId: actor.sessionId,
      details: { slug, anchor_kind: input.anchor.kind, excerpt_chars: excerpt.length },
    });
    this.deps.broker.publish(access.artifact.id, { type: 'resource_updated', reason: 'pending_edit' });
    const inboxEvent: UserInboxEvent = {
      type: 'agent_inbox',
      event_id: `pending_edit:${request.id}`,
      kind: 'pending_edit_created',
      artifact_slug: access.artifact.slug,
      artifact_id: access.artifact.id,
      request_id: request.id,
      author_email: actor.email ?? actor.user?.email ?? null,
      author_via: actor.via === 'agent' ? 'agent' : 'web',
      ts: now,
    };
    for (const recipientId of new Set<string>([access.artifact.ownerId, actor.userId])) {
      this.deps.broker.publishUser(recipientId, inboxEvent);
    }
    return this.view(request);
  }

  async list(
    actor: Actor,
    slug: string,
    options: { status?: PendingEditStatus | undefined } = {},
  ): Promise<{ requests: PendingEditView[]; role: Role | null }> {
    const policy = await this.deps.policy.get();
    const access = await resolveAccess(this.deps.repo, actor, slug, { policy });
    assertCan(access, 'read', policy);
    const rows = await this.deps.repo.listPendingEdits(access.artifact.id, options.status ?? 'open');
    return { requests: await Promise.all(rows.map((row) => this.view(row))), role: access.role };
  }

  async update(
    actor: Actor,
    slug: string,
    id: string,
    input: { status: 'resolved' | 'dismissed'; resolvedVersion?: number | undefined },
  ): Promise<PendingEditView> {
    const policy = await this.deps.policy.get();
    const access = await resolveAccess(this.deps.repo, actor, slug, { policy });
    assertCan(access, 'comment', policy);
    if (!actor.userId) throw accessDenied();
    const request = await this.deps.repo.findPendingEdit(id);
    if (!request || request.artifactId !== access.artifact.id) throw notFound('Edit request not found.');
    const now = Date.now();
    const resolved = await this.deps.repo.resolvePendingEdit(
      request.id,
      input.status,
      input.resolvedVersion ?? request.resolvedVersion,
      now,
    );
    if (!resolved) {
      const fresh = await this.deps.repo.findPendingEdit(request.id);
      throw invalidRequest(
        `This edit request is already ${fresh?.status ?? 'resolved'}; nothing more to do.`,
      );
    }
    await recordAudit(this.deps.repo, {
      ts: now,
      actorType: actor.via === 'agent' ? 'agent' : 'human',
      actorId: actor.userId,
      action: input.status === 'resolved' ? 'pending_edit.resolved' : 'pending_edit.dismissed',
      artifactId: access.artifact.id,
      ip: actor.ip,
      details: { slug, request_id: request.id, resolved_version: input.resolvedVersion ?? null },
    });
    const fresh = await this.deps.repo.findPendingEdit(request.id);
    return this.view(fresh ?? request);
  }
}
