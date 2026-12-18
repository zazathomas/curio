/**
 * Comments (CO-1..CO-4): anchored threads, agent attribution, and the review-loop cap.
 *
 * Phase 2 adds structured anchors (Markdown ranges, code lines, CSV cells, slides, Excalidraw
 * elements), wraps agent replies in a hard hourly budget, and emits MCP resource
 * notifications when a human writes `@agent`, clicks "Send to agent", or files an edit
 * request. Public-link artifacts never expose comments, and anonymous visitors never post.
 */

import {
  hasRole,
  MIME,
  splitSlides,
  type AgentProgressInput,
  type AgentRunInput,
  type CommentAnchor,
  type ReactionEmoji,
  type Role,
} from '@curio/shared';
import type { Actor } from '../context.js';
import type { AgentRun, ArtifactVersion, Comment, User } from '../db/types.js';
import type { Repo } from '../db/repo.js';
import type { Logger } from '../logger.js';
import type { CurioIdentityPlugin } from '../auth/plugins/types.js';
import type { AgentRegistry } from './agentRegistry.js';
import type { Broker, UserInboxEvent } from './broker.js';
import { assertValidText } from './artifacts.js';
import { ServiceError, accessDenied, invalidRequest, notFound } from './errors.js';
import type { EmailService } from './email.js';
import type { PolicyService, PolicyValues } from './policy.js';
import { assertCan, loadVersion, resolveAccess } from './sharing.js';
import { recordAudit } from './audit.js';
import { uuid } from './crypto.js';
import { extractMentions, mentionTargets, resolveMentions } from './mentions.js';
import { aggregateReactions, type ReactionView } from './reactions.js';
import { describeFindings, scanText, type SecretScanMode } from './secretScan.js';
import { IdempotencyService } from './idempotency.js';

export type { ReactionView };

export interface CommentServiceDeps {
  repo: Repo;
  policy: PolicyService;
  broker: Broker;
  /** Optional connected-agent registry so named `@<handle>` mentions set `sent_to_agent`. */
  agents?: AgentRegistry | undefined;
  /** EM-2 opt-in comment notifications (metadata only). */
  email?: EmailService | undefined;
  /** Zero-SMTP deployments forward the same notice through the identity plugin. */
  identityPlugin?: CurioIdentityPlugin | null | undefined;
  logger?: Logger | undefined;
  /** Public origin used to build artifact links. */
  baseUrl?: string | undefined;
  /** AGENT_COMMENT_HOURLY_CAP (default 60). */
  agentCommentHourlyCap: number;
  /** Injectable clock for cap tests. */
  now?: () => number;
  /** Optional secret-scan mode override; defaults to policy/config SECRET_SCAN_MODE. */
  secretScan?: { mode: SecretScanMode } | undefined;
}

export interface MentionView {
  principal_kind: 'email' | 'group';
  principal: string;
}

/** A resolved `@mention` principal, before it is bound to a comment row. */
type MentionPrincipal = { principalKind: 'email' | 'group'; principal: string };

function sameMention(a: MentionPrincipal, b: MentionPrincipal): boolean {
  return a.principalKind === b.principalKind && a.principal === b.principal;
}

export interface CommentView {
  id: string;
  author_email: string | null;
  /** Human-readable attribution: agents render as `agent via <email>` (CO-4). */
  author_label: string | null;
  author_via: string;
  /** Structured named-agent handle when authored by an agent (null for humans). */
  agent_name: string | null;
  body: string;
  parent_id: string | null;
  version: number;
  sent_to_agent: boolean;
  created_at: number;
  resolved_at: number | null;
  anchor_kind: string | null;
  anchor: CommentAnchor | null;
  /** M25: allowlisted emoji reactions, aggregated per emoji. */
  reactions: ReactionView[];
  /** M25: resolved `@mention` principals (metadata only). */
  mentions: MentionView[];
  /** Latest persisted run summary per agent handle that worked on this comment. */
  agent_runs: AgentRunView[];
}

export interface AgentRunView {
  handle: string;
  status: 'done' | 'error' | 'cancelled';
  started_at: number;
  ended_at: number;
  duration_ms: number;
  step_count: number;
  error: string | null;
  /** Model identifier the runner reported for this run (null when it reported none). */
  model: string | null;
  /** Token telemetry the runner reported (null when it reported none); metadata only. */
  input_tokens: number | null;
  output_tokens: number | null;
  cache_read_tokens: number | null;
}

const AGENT_MENTION = /(^|[\s(])@(agent|pi)(?=$|[^a-zA-Z0-9._@-])/i;
const HANDLE_MENTION = /(?:^|[\s(])@([a-zA-Z0-9._-]+)(?=$|[^a-zA-Z0-9._@-])/g;
/** Legacy agent replies carry their handle as a `[@handle]` body prefix (see `formatReply`). */
const AGENT_REPLY_PREFIX = /^\[@([a-zA-Z0-9._-]+)\]/;

function extractHandleMentions(body: string): string[] {
  const handles: string[] = [];
  for (const match of body.matchAll(HANDLE_MENTION)) {
    if (match[1]) handles.push(match[1].toLowerCase());
  }
  return handles;
}

/**
 * Lowercased, de-duplicated `@handle` mentions in `body`, as published on `comment_created`
 * inbox events so a daemon can skip comments that name none of its agents.
 */
export function mentionedHandles(body: string): string[] {
  return [...new Set(extractHandleMentions(body))];
}

/** Uniform `access_denied` for an agent handle the comment does not address (no existence hints). */
/** Wire shape of a persisted run summary (no ids beyond the handle; the transcript is never stored). */
export function toAgentRunView(run: AgentRun): AgentRunView {
  return {
    handle: run.handle,
    status: run.status,
    started_at: run.startedAt,
    ended_at: run.endedAt,
    duration_ms: run.durationMs,
    step_count: run.stepCount,
    error: run.error,
    model: run.model ?? null,
    input_tokens: run.inputTokens ?? null,
    output_tokens: run.outputTokens ?? null,
    cache_read_tokens: run.cacheReadTokens ?? null,
  };
}

function agentNotTargeted(message: string): ServiceError {
  return new ServiceError(403, 'access_denied', message);
}

function parseAnchor(json: string | null): CommentAnchor | null {
  if (!json) return null;
  try {
    return JSON.parse(json) as CommentAnchor;
  } catch {
    return null;
  }
}

export function allowedKindsForType(type: string): readonly CommentAnchor['kind'][] {
  switch (type) {
    case MIME.MARKDOWN:
      return ['markdown_range', 'region'];
    case MIME.SLIDES:
      return ['slide', 'region'];
    case MIME.CSV:
      return ['csv_cell', 'region'];
    case MIME.EXCALIDRAW:
      return ['excalidraw_element', 'region'];
    case MIME.BOARD:
      return ['board_card', 'region'];
    case MIME.CODE:
    case MIME.HTML:
    case MIME.REACT:
    case MIME.JSON:
    case MIME.PLAIN:
    case MIME.SVG:
    case MIME.MERMAID:
      return ['code_line', 'region'];
    default:
      return ['code_line', 'region'];
  }
}

function validateRegionAnchor(
  type: string,
  currentVersion: ArtifactVersion,
  anchor: Extract<CommentAnchor, { kind: 'region' }>,
): void {
  const EPSILON = 0.001;
  if (anchor.x + anchor.width > 1 + EPSILON) {
    throw new ServiceError(
      400,
      'anchor_out_of_range',
      `Region anchor x + width (${(anchor.x + anchor.width).toFixed(4)}) exceeds 1.`,
      { x: anchor.x, width: anchor.width, max: 1 },
    );
  }
  if (anchor.y + anchor.height > 1 + EPSILON) {
    throw new ServiceError(
      400,
      'anchor_out_of_range',
      `Region anchor y + height (${(anchor.y + anchor.height).toFixed(4)}) exceeds 1.`,
      { y: anchor.y, height: anchor.height, max: 1 },
    );
  }
  if (anchor.target) {
    if (anchor.target.offsetX + anchor.target.offsetW > 1 + EPSILON) {
      throw new ServiceError(
        400,
        'anchor_out_of_range',
        `Region target offsetX + offsetW (${(anchor.target.offsetX + anchor.target.offsetW).toFixed(4)}) exceeds 1.`,
        { offsetX: anchor.target.offsetX, offsetW: anchor.target.offsetW, max: 1 },
      );
    }
    if (anchor.target.offsetY + anchor.target.offsetH > 1 + EPSILON) {
      throw new ServiceError(
        400,
        'anchor_out_of_range',
        `Region target offsetY + offsetH (${(anchor.target.offsetY + anchor.target.offsetH).toFixed(4)}) exceeds 1.`,
        { offsetY: anchor.target.offsetY, offsetH: anchor.target.offsetH, max: 1 },
      );
    }
  }
  if (type === MIME.SLIDES && anchor.slideIndex !== undefined) {
    const slideCount = splitSlides(currentVersion.content ?? '').length;
    if (anchor.slideIndex < 1 || anchor.slideIndex > slideCount) {
      throw new ServiceError(
        400,
        'anchor_out_of_range',
        `Region slideIndex ${anchor.slideIndex} is out of range (valid slides: 1..${slideCount}).`,
        { slideIndex: anchor.slideIndex, slide_count: slideCount, min: 1, max: slideCount },
      );
    }
  }
}

function validateCommentAnchor(type: string, currentVersion: ArtifactVersion, anchor: CommentAnchor): void {
  const allowedKinds = allowedKindsForType(type);
  if (!allowedKinds.includes(anchor.kind)) {
    throw new ServiceError(
      400,
      'anchor_type_mismatch',
      `Anchor kind "${anchor.kind}" is not valid for artifact type "${type}". Allowed anchor kind(s): ${allowedKinds.join(', ')}.`,
      {
        artifact_type: type,
        anchor_kind: anchor.kind,
        allowed_kinds: allowedKinds,
      },
    );
  }

  switch (anchor.kind) {
    case 'markdown_range': {
      const lineCount = (currentVersion.content ?? '').split('\n').length;
      if (anchor.start !== undefined && anchor.start < 1) {
        throw new ServiceError(
          400,
          'anchor_out_of_range',
          `Markdown anchor start (${anchor.start}) must be >= 1 (valid lines: 1..${lineCount}).`,
          { start: anchor.start, min: 1, max: lineCount },
        );
      }
      if (anchor.end !== undefined && anchor.end < 1) {
        throw new ServiceError(
          400,
          'anchor_out_of_range',
          `Markdown anchor end (${anchor.end}) must be >= 1 (valid lines: 1..${lineCount}).`,
          { end: anchor.end, min: 1, max: lineCount },
        );
      }
      if (anchor.start !== undefined && anchor.end !== undefined && anchor.start > anchor.end) {
        throw new ServiceError(
          400,
          'anchor_out_of_range',
          `Markdown anchor start (${anchor.start}) must be <= end (${anchor.end}) (valid lines: 1..${lineCount}).`,
          { start: anchor.start, end: anchor.end, min: 1, max: lineCount },
        );
      }
      if (anchor.start !== undefined && anchor.start > lineCount) {
        throw new ServiceError(
          400,
          'anchor_out_of_range',
          `Markdown anchor start (${anchor.start}) exceeds line count (${lineCount}).`,
          { start: anchor.start, min: 1, max: lineCount },
        );
      }
      if (anchor.end !== undefined && anchor.end > lineCount) {
        throw new ServiceError(
          400,
          'anchor_out_of_range',
          `Markdown anchor end (${anchor.end}) exceeds line count (${lineCount}).`,
          { end: anchor.end, min: 1, max: lineCount },
        );
      }
      break;
    }
    case 'code_line': {
      let targetText = currentVersion.content ?? '';
      if (currentVersion.files !== null) {
        const availableFiles = Object.keys(currentVersion.files);
        if (!anchor.file) {
          throw new ServiceError(
            400,
            'anchor_out_of_range',
            `Bundle code_line anchors require "file". Available files: ${availableFiles.join(', ')}.`,
            { available_files: availableFiles },
          );
        }
        if (!Object.prototype.hasOwnProperty.call(currentVersion.files, anchor.file)) {
          throw new ServiceError(
            400,
            'anchor_out_of_range',
            `File "${anchor.file}" does not exist in this bundle. Available files: ${availableFiles.join(', ')}.`,
            { file: anchor.file, available_files: availableFiles },
          );
        }
        targetText = currentVersion.files[anchor.file]!;
      }
      const lineCount = targetText.split('\n').length;
      if (anchor.startLine < 1) {
        throw new ServiceError(
          400,
          'anchor_out_of_range',
          `code_line startLine (${anchor.startLine}) must be >= 1 (valid lines: 1..${lineCount}).`,
          { startLine: anchor.startLine, min: 1, max: lineCount },
        );
      }
      if (anchor.endLine !== undefined && anchor.endLine < anchor.startLine) {
        throw new ServiceError(
          400,
          'anchor_out_of_range',
          `code_line endLine (${anchor.endLine}) must be >= startLine (${anchor.startLine}) (valid lines: 1..${lineCount}).`,
          { startLine: anchor.startLine, endLine: anchor.endLine, min: 1, max: lineCount },
        );
      }
      if (anchor.startLine > lineCount) {
        throw new ServiceError(
          400,
          'anchor_out_of_range',
          `code_line startLine (${anchor.startLine}) exceeds line count (${lineCount}).`,
          { startLine: anchor.startLine, min: 1, max: lineCount },
        );
      }
      if (anchor.endLine !== undefined && anchor.endLine > lineCount) {
        throw new ServiceError(
          400,
          'anchor_out_of_range',
          `code_line endLine (${anchor.endLine}) exceeds line count (${lineCount}).`,
          { endLine: anchor.endLine, min: 1, max: lineCount },
        );
      }
      break;
    }
    case 'slide': {
      const slideCount = splitSlides(currentVersion.content ?? '').length;
      if (anchor.index < 1 || anchor.index > slideCount) {
        throw new ServiceError(
          400,
          'anchor_out_of_range',
          `Slide index ${anchor.index} is out of range (valid slides: 1..${slideCount}).`,
          { index: anchor.index, slide_count: slideCount, min: 1, max: slideCount },
        );
      }
      break;
    }
    case 'board_card': {
      if (currentVersion.content) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(currentVersion.content);
        } catch {
          parsed = null;
        }
        if (
          typeof parsed === 'object' &&
          parsed !== null &&
          Array.isArray((parsed as { cards?: unknown }).cards)
        ) {
          const cards = (parsed as { cards: unknown[] }).cards;
          const found = cards.some(
            (card) => typeof card === 'object' && card !== null && (card as { id?: unknown }).id === anchor.cardId,
          );
          if (!found) {
            throw new ServiceError(
              400,
              'anchor_out_of_range',
              `Board card "${anchor.cardId}" does not exist in the current version (${cards.length} card(s)).`,
              { card_id: anchor.cardId, card_count: cards.length },
            );
          }
        }
      }
      break;
    }
    case 'csv_cell': {
      const raw = (currentVersion.content ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
      const rows = raw.split('\n').filter((line, idx, arr) => !(idx === arr.length - 1 && line === ''));
      const rowCount = rows.length;
      if (anchor.row < 0 || anchor.row >= rowCount) {
        throw new ServiceError(
          400,
          'anchor_out_of_range',
          `CSV anchor row (${anchor.row}) is out of range (valid rows: 0..${Math.max(0, rowCount - 1)}).`,
          { row: anchor.row, row_count: rowCount },
        );
      }
      const targetRow = rows[anchor.row] ?? '';
      const colCount = targetRow.split(',').length;
      if (anchor.col < 0 || anchor.col >= colCount) {
        throw new ServiceError(
          400,
          'anchor_out_of_range',
          `CSV anchor col (${anchor.col}) is out of range for row ${anchor.row} (valid cols: 0..${Math.max(0, colCount - 1)}).`,
          { row: anchor.row, col: anchor.col, col_count: colCount },
        );
      }
      break;
    }
    case 'excalidraw_element': {
      if (currentVersion.content) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(currentVersion.content);
        } catch {
          parsed = null;
        }
        if (
          typeof parsed === 'object' &&
          parsed !== null &&
          Array.isArray((parsed as { elements?: unknown }).elements)
        ) {
          const elements = (parsed as { elements: unknown[] }).elements;
          const found = elements.some(
            (el) => typeof el === 'object' && el !== null && (el as { id?: unknown }).id === anchor.elementId,
          );
          if (!found) {
            throw new ServiceError(
              400,
              'anchor_out_of_range',
              `Excalidraw element "${anchor.elementId}" does not exist in the current version (${elements.length} element(s)).`,
              { element_id: anchor.elementId, element_count: elements.length },
            );
          }
        }
      }
      break;
    }
    case 'region': {
      validateRegionAnchor(type, currentVersion, anchor);
      break;
    }
  }
}

export class CommentService {
  private readonly idempotency: IdempotencyService;

  constructor(private readonly deps: CommentServiceDeps) {
    this.idempotency = new IdempotencyService(deps.repo);
  }

  private lastCommentTs = 0;

  private clock(): number {
    return this.deps.now?.() ?? Date.now();
  }

  /**
   * Comment lists order by `(created_at, id)`; two comments created in the same millisecond would
   * otherwise sort by random UUID. Keep timestamps strictly increasing within a process (an
   * injected test clock is left untouched).
   */
  private nextCommentTimestamp(): number {
    const now = this.clock();
    if (this.deps.now) return now;
    const next = Math.max(now, this.lastCommentTs + 1);
    this.lastCommentTs = next;
    return next;
  }

  /**
   * Users whose registered always-on agent is `@mentioned` in `body` and who can actually reach
   * this artifact (owner, active email/folder/group grantees). The comment author and artifact
   * owner are always eligible; any other registrant must appear in the authorized email set so a
   * handle collision never leaks an inbox event to an outsider (AC-8).
   */
  private async mentionedAgentOwners(
    body: string,
    artifact: { id: string; ownerId: string; folderId: string | null },
    alwaysEligible: string[],
    now: number,
    /** Handle to ignore (an agent mentioning itself is never a hand-off). */
    excludeHandle?: string | null,
  ): Promise<Set<string>> {
    const owners = new Set<string>();
    const registry = this.deps.agents;
    if (!registry) return owners;
    const self = excludeHandle?.trim().toLowerCase() ?? '';
    const mentioned = extractHandleMentions(body).filter((handle) => handle !== self);
    if (mentioned.length === 0) return owners;
    const byUser = await registry.ownersForHandles(mentioned, now);
    if (byUser.size === 0) return owners;
    const eligible = new Set(alwaysEligible);
    const candidates = [...byUser.keys()].filter((userId) => !eligible.has(userId));
    if (candidates.length > 0) {
      const authorizedEmails = await this.authorizedArtifactEmails(artifact, now);
      const [users, aliases] = await Promise.all([
        this.deps.repo.findUsersByIds(candidates),
        this.deps.repo.listAliasesForUsers(candidates),
      ]);
      for (const user of users) {
        if (authorizedEmails.has(user.email.toLowerCase())) eligible.add(user.id);
      }
      for (const alias of aliases) {
        if (authorizedEmails.has(alias.email.toLowerCase())) eligible.add(alias.userId);
      }
    }
    for (const userId of byUser.keys()) {
      if (eligible.has(userId)) owners.add(userId);
    }
    return owners;
  }

  /**
   * `agentRuns` may be supplied by `list()`, which already fetched every run for the page in
   * one query; callers that pass none (single-comment paths) get one query of their own.
   */
  /** Single-comment view (add/edit/react paths); shares the batched hydration of `list`. */
  private async view(comment: Comment, viewerId: string | null = null): Promise<CommentView> {
    const [first] = await this.views([comment], viewerId);
    return first!;
  }

  /**
   * Hydrate a page of comments with one query per related table (authors, reactions,
   * mentions + their group names, agent runs) instead of one round trip per comment.
   */
  private async views(comments: Comment[], viewerId: string | null): Promise<CommentView[]> {
    if (comments.length === 0) return [];
    const commentIds = comments.map((comment) => comment.id);
    const [authors, reactions, mentions, agentRuns] = await Promise.all([
      this.deps.repo.findUsersByIds([...new Set(comments.map((comment) => comment.authorId))]),
      this.deps.repo.listReactions(commentIds),
      this.deps.repo.listMentionsForComments(commentIds),
      this.deps.repo.listAgentRuns(commentIds),
    ]);
    // Group mentions store group ids; surface the human name.
    const groupIds = [...new Set(mentions.flatMap((m) => (m.principalKind === 'group' ? [m.principal] : [])))];
    const groupNames = new Map(
      (await this.deps.repo.findGroupsByIds(groupIds)).map((group) => [group.id, group.name]),
    );
    const authorEmails = new Map(authors.map((user) => [user.id, user.email]));
    const reactionsByComment = new Map<string, typeof reactions>();
    for (const reaction of reactions) {
      const bucket = reactionsByComment.get(reaction.commentId);
      if (bucket) bucket.push(reaction);
      else reactionsByComment.set(reaction.commentId, [reaction]);
    }
    const mentionsByComment = new Map<string, MentionView[]>();
    for (const mention of mentions) {
      const view: MentionView =
        mention.principalKind === 'group'
          ? { principal_kind: 'group', principal: groupNames.get(mention.principal) ?? mention.principal }
          : { principal_kind: 'email', principal: mention.principal };
      const bucket = mentionsByComment.get(mention.commentId);
      if (bucket) bucket.push(view);
      else mentionsByComment.set(mention.commentId, [view]);
    }
    const runsByComment = new Map<string, AgentRun[]>();
    for (const run of agentRuns) {
      const bucket = runsByComment.get(run.commentId);
      if (bucket) bucket.push(run);
      else runsByComment.set(run.commentId, [run]);
    }
    return comments.map((comment) => {
      const email = authorEmails.get(comment.authorId) ?? null;
      return {
        id: comment.id,
        author_email: email,
        author_label: email ? (comment.authorVia === 'agent' ? `agent via ${email}` : email) : comment.authorVia,
        author_via: comment.authorVia,
        agent_name: comment.agentName,
        body: comment.body,
        parent_id: comment.parentId,
        version: comment.version,
        sent_to_agent: comment.sentToAgent,
        created_at: comment.createdAt,
        resolved_at: comment.resolvedAt,
        anchor_kind: comment.anchorKind,
        anchor: parseAnchor(comment.anchorJson),
        reactions: aggregateReactions(reactionsByComment.get(comment.id) ?? [], viewerId),
        mentions: mentionsByComment.get(comment.id) ?? [],
        agent_runs: (runsByComment.get(comment.id) ?? []).map(toAgentRunView),
      };
    });
  }

  /** First page (or the page at `options.cursor`) of an artifact's comments. */
  async list(
    actor: Actor,
    slug: string,
    options: { includeResolved?: boolean; limit?: number | undefined; cursor?: string | undefined } = {},
  ): Promise<CommentView[]> {
    return (await this.listPage(actor, slug, options)).comments;
  }

  /**
   * Bounded, cursor-paginated comment listing: at most `limit` rows (default 500, max 2000)
   * and the cursor of the following page. Public-link artifacts never expose comments (CO-3).
   */
  async listPage(
    actor: Actor,
    slug: string,
    options: { includeResolved?: boolean; limit?: number | undefined; cursor?: string | undefined } = {},
  ): Promise<{ comments: CommentView[]; next_cursor: string | null }> {
    const policy = await this.deps.policy.get();
    const access = await resolveAccess(this.deps.repo, actor, slug, { policy });
    if (access.artifact.public) throw accessDenied();
    assertCan(access, 'read_comments', policy);
    const page = await this.deps.repo.listCommentsPage(access.artifact.id, {
      includeResolved: options.includeResolved !== false,
      limit: options.limit,
      cursor: options.cursor,
    });
    return { comments: await this.views(page.items, actor.userId), next_cursor: page.nextCursor };
  }

  /**
   * Exact, authorized read of one comment and its ancestor chain (root first), so an inbox
   * or notification can open a thread that sits beyond the first comments page. Same
   * authorization as listing: the artifact must be readable, comments must be enabled (CO-3:
   * never while an artifact has a public link), and the comment must belong to `slug` — a
   * comment id from another artifact answers the same `404` as a missing one. Resolved
   * comments are included, because the chain is what the caller asked to see exactly.
   */
  async thread(actor: Actor, slug: string, commentId: string): Promise<{ comments: CommentView[] }> {
    const policy = await this.deps.policy.get();
    const access = await resolveAccess(this.deps.repo, actor, slug, { policy });
    if (access.artifact.public) throw accessDenied();
    assertCan(access, 'read_comments', policy);
    const target = await this.deps.repo.findComment(commentId);
    if (!target || target.artifactId !== access.artifact.id) throw notFound('Comment not found.');
    const chain: Comment[] = [];
    const seen = new Set<string>();
    let cursor: Comment | undefined = target;
    while (cursor && seen.size < 16 && !seen.has(cursor.id)) {
      seen.add(cursor.id);
      chain.unshift(cursor);
      // Stop before an unnecessary 17th read (depth cap) or a parent already visited (cycle).
      if (seen.size >= 16 || !cursor.parentId || seen.has(cursor.parentId)) break;
      // A parent on another artifact is corrupt data; the chain simply stops there.
      const parent: Comment | undefined = await this.deps.repo.findComment(cursor.parentId);
      cursor = parent && parent.artifactId === access.artifact.id ? parent : undefined;
    }
    return { comments: await this.views(chain, actor.userId) };
  }

  private resolveSecretScanMode(policy: PolicyValues): SecretScanMode {
    if (this.deps.secretScan?.mode) return this.deps.secretScan.mode;
    const policyObj: object = policy;
    if ('SECRET_SCAN_MODE' in policyObj) {
      const mode = policyObj.SECRET_SCAN_MODE;
      if (mode === 'block' || mode === 'warn' || mode === 'off') return mode;
    }
    const holder: object = this.deps.policy;
    if ('config' in holder && holder.config && typeof holder.config === 'object' && 'SECRET_SCAN_MODE' in holder.config) {
      const mode = holder.config.SECRET_SCAN_MODE;
      if (mode === 'block' || mode === 'warn' || mode === 'off') return mode;
    }
    return 'block';
  }

  /**
   * CM-8: scan comment text before persisting so raw secrets never enter the comments table
   * or logs/audit rows. Mirrors `ArtifactService.scanSecrets`.
   */
  private async scanCommentSecrets(
    actor: Actor,
    artifactId: string,
    slug: string,
    body: string,
    policy: PolicyValues,
  ): Promise<void> {
    const mode = this.resolveSecretScanMode(policy);
    if (mode === 'off') return;
    const findings = scanText(body, null);
    if (findings.length === 0) return;
    await recordAudit(this.deps.repo, {
      ts: this.clock(),
      actorType: actor.via === 'agent' ? 'agent' : 'human',
      actorId: actor.userId,
      action: mode === 'block' ? 'secret.blocked' : 'secret.detected',
      artifactId,
      ip: actor.ip,
      userAgent: actor.userAgent,
      sessionId: actor.sessionId,
      details: {
        mode,
        surface: 'comment',
        slug,
        count: findings.length,
        findings: findings.slice(0, 10).map((finding) => ({
          rule: finding.rule,
          file: finding.file,
          line: finding.line,
          column: finding.column,
          redacted_match: finding.redacted_match,
        })),
      },
    });
    if (mode === 'block') {
      throw new ServiceError(422, 'secret_detected', describeFindings(findings, 'Comment submission'), {
        findings,
      });
    }
    this.deps.logger?.warn('secret_detected_comment', { slug, rule: findings[0]?.rule, count: findings.length });
  }

  /** CO-4: hard server-side cap on agent replies per artifact per hour. */
  /**
   * `AGENT_COMMENT_HOURLY_CAP` applies per artifact *and* agent handle (`X-Curio-Client`, falling
   * back to the token name), so a board worked by several agents gives each its own budget. An
   * agent with no identifiable handle shares the artifact-wide count as before.
   */
  private async enforceAgentCap(actor: Actor, artifactId: string, slug: string): Promise<void> {
    const cap = this.deps.agentCommentHourlyCap;
    const since = this.clock() - 60 * 60 * 1000;
    const handle = actor.clientName?.trim() || null;
    const used = await this.deps.repo.countAgentCommentsSince(artifactId, since, handle);
    if (used < cap) return;
    await recordAudit(this.deps.repo, {
      ts: this.clock(),
      actorType: 'agent',
      actorId: actor.userId,
      action: 'comment.rate_limited',
      artifactId,
      ip: actor.ip,
      details: { slug, limit: cap, used, window: '1h', handle },
    });
    const who = handle ? `@${handle} already has` : 'this artifact already has';
    throw new ServiceError(
      429,
      'agent_comment_cap',
      `Agent comment cap reached: ${who} ${used} agent replies on this artifact in the last hour (limit ${cap} per AGENT_COMMENT_HOURLY_CAP, per agent handle). Stop the loop or wait for the window to roll over.`,
      { limit: cap, used, window_seconds: 3600, ...(handle ? { handle } : {}) },
    );
  }

  async add(
    actor: Actor,
    slug: string,
    input: {
      body: string;
      parent_id?: string | undefined;
      anchor?: CommentAnchor | undefined;
      sendToAgent?: boolean | undefined;
    },
    idempotencyKey?: string,
  ): Promise<CommentView> {
    if (!actor.userId) throw accessDenied();
    const idempotency = {
      principalId: actor.userId,
      operation: 'comment.add',
      key: idempotencyKey,
      target: slug,
      input: {
        body: input.body,
        parent_id: input.parent_id ?? null,
        anchor: input.anchor ?? null,
        sendToAgent: input.sendToAgent ?? null,
      },
    };
    // Retries return the committed comment without repeating broker, mention or email fan-out.
    const replayed = await this.idempotency.replay<Comment>(idempotency, (reference) =>
      this.replayComment(actor, slug, reference),
    );
    if (replayed !== null) return this.view(replayed, actor.userId);

    const policy = await this.deps.policy.get();
    const access = await resolveAccess(this.deps.repo, actor, slug, { policy });
    if (access.artifact.public) {
      throw invalidRequest('Comments are disabled while an artifact has a public link.');
    }
    assertCan(access, 'comment', policy);
    // CM-5/REST-8: same encoding gate as artifact bodies, run on the caller's exact text so the
    // reported line/column are not shifted by trimming. Covers REST POST and curio_comment_add.
    assertValidText(input.body, 'Comment body');
    const body = input.body.trim();
    if (body.length === 0) throw invalidRequest('Comment body is required.');
    if (body.length > 10_000) throw invalidRequest('Comment body exceeds 10000 characters.');
    if (input.anchor) {
      const currentVersion = await loadVersion(this.deps.repo, access.artifact, access.artifact.currentVersion, policy);
      validateCommentAnchor(access.artifact.type, currentVersion, input.anchor);
    }
    await this.scanCommentSecrets(actor, access.artifact.id, slug, body, policy);
    if (actor.via === 'agent') await this.enforceAgentCap(actor, access.artifact.id, slug);

    let parentId: string | null = null;
    let parentAuthorVia: string | null = null;
    let inheritedAnchorKind: string | null = null;
    let inheritedAnchorJson: string | null = null;
    if (input.parent_id) {
      const parent = await this.deps.repo.findComment(input.parent_id);
      if (!parent || parent.artifactId !== access.artifact.id) throw notFound('Comment not found.');
      parentAuthorVia = parent.authorVia;
      if (!input.anchor && parent.anchorKind === 'board_card' && parent.anchorJson) {
        inheritedAnchorKind = parent.anchorKind;
        inheritedAnchorJson = parent.anchorJson;
      }
      // Preserve true nested parent_id so replies to replies form a hierarchy (bounded depth).
      let depth = 1;
      let cursor: string | null = parent.parentId;
      while (cursor && depth < 16) {
        const ancestor = await this.deps.repo.findComment(cursor);
        cursor = ancestor?.parentId ?? null;
        depth += 1;
      }
      parentId = parent.id;
    }

    const now = this.nextCommentTimestamp();
    const replyToAgent = parentAuthorVia === 'agent';
    const agentOwners = await this.mentionedAgentOwners(
      body,
      access.artifact,
      [actor.userId, access.artifact.ownerId],
      now,
      actor.via === 'agent' ? actor.clientName : null,
    );
    // Humans trigger agents by mention, reply-to-agent, generic @agent, or Send to agent. An agent
    // triggers another agent only by explicitly @mentioning a registered handle other than its own
    // (hand-off); daemons enforce a hop budget so two agents can never ping-pong forever.
    const sentToAgent =
      actor.via === 'web'
        ? input.sendToAgent === true || AGENT_MENTION.test(body) || replyToAgent || agentOwners.size > 0
        : agentOwners.size > 0;
    const comment: Comment = {
      id: uuid(),
      artifactId: access.artifact.id,
      anchorKind: input.anchor?.kind ?? inheritedAnchorKind,
      anchorJson: input.anchor ? JSON.stringify(input.anchor) : inheritedAnchorJson,
      version: access.artifact.currentVersion,
      authorId: actor.userId,
      authorVia: actor.via === 'agent' ? 'agent' : 'web',
      agentName: actor.via === 'agent' ? actor.clientName : null,
      parentId,
      body,
      sentToAgent,
      createdAt: now,
      resolvedAt: null,
    };
    const outcome = await this.idempotency.commit<Comment>(
      idempotency,
      async (tx) => {
        await tx.insertComment(comment);
        return {
          result: comment,
          reference: {
            comment_id: comment.id,
            artifact_id: comment.artifactId,
            version: comment.version,
            created_at: comment.createdAt,
          },
        };
      },
      (reference) => this.replayComment(actor, slug, reference),
    );
    if (outcome.replayed) return this.view(outcome.result, actor.userId);

    await recordAudit(this.deps.repo, {
      ts: now,
      actorType: actor.via === 'agent' ? 'agent' : 'human',
      actorId: actor.userId,
      action: 'comment.created',
      artifactId: access.artifact.id,
      ip: actor.ip,
      userAgent: actor.userAgent,
      sessionId: actor.sessionId,
      details: {
        slug,
        version: comment.version,
        reply: parentId !== null,
        anchor_kind: comment.anchorKind,
        client: actor.clientName,
      },
    });
    this.deps.broker.publish(access.artifact.id, {
      type: 'version_updated',
      version: access.artifact.currentVersion,
      updated_at: now,
      author_via: comment.authorVia,
    });
    // CO-4: wake subscribed MCP clients when a human starts an agent turn.
    if (sentToAgent) {
      this.deps.broker.publish(access.artifact.id, { type: 'resource_updated', reason: 'comment' });
    }
    const inboxEvent: UserInboxEvent = {
      type: 'agent_inbox',
      event_id: `comment:${comment.id}`,
      kind: 'comment_created',
      artifact_slug: access.artifact.slug,
      artifact_id: access.artifact.id,
      comment_id: comment.id,
      author_email: actor.email ?? actor.user?.email ?? null,
      author_via: comment.authorVia,
      parent_id: comment.parentId,
      sent_to_agent: comment.sentToAgent,
      mentioned_handles: mentionedHandles(comment.body),
      ts: now,
    };
    // Owner + author always; plus any collaborator whose registered agent was @mentioned, so a
    // shared-on user's daemon wakes in real time instead of waiting for its reconcile sweep.
    for (const recipientId of new Set<string>([access.artifact.ownerId, actor.userId, ...agentOwners])) {
      this.deps.broker.publishUser(recipientId, inboxEvent);
    }
    const mentions = await this.resolveCommentMentions(actor, access.artifact, comment.body);
    await this.storeMentions(actor, access.artifact, comment.id, mentions);
    await this.notifyOptedIn(actor, access.artifact, comment);
    await this.notifyMentioned(actor, access.artifact, comment, mentions);
    return this.view(comment, actor.userId);
  }

  /**
   * Reauthorize a comment replay: the artifact must still be readable and commentable (never
   * public), the caller must stay inside any artifact scope, and the stored comment must still
   * belong to that artifact. Returns the row so the caller can rebuild the view.
   */
  private async replayComment(
    actor: Actor,
    slug: string,
    reference: Record<string, unknown>,
  ): Promise<Comment> {
    const commentId = typeof reference.comment_id === 'string' ? reference.comment_id : '';
    const artifactId = typeof reference.artifact_id === 'string' ? reference.artifact_id : '';
    if (!commentId || !artifactId) {
      throw new ServiceError(
        500,
        'idempotency_corrupt',
        'The stored idempotency result could not be replayed. Retry with a new idempotency key.',
      );
    }
    this.assertArtifactScope(actor, slug);
    const policy = await this.deps.policy.get();
    const access = await resolveAccess(this.deps.repo, actor, slug, { policy });
    if (access.artifact.public) {
      throw invalidRequest('Comments are disabled while an artifact has a public link.');
    }
    assertCan(access, 'read_comments', policy);
    if (access.artifact.id !== artifactId) throw accessDenied();
    const comment = await this.deps.repo.findComment(commentId);
    if (!comment || comment.artifactId !== artifactId) throw notFound('Comment not found.');
    return comment;
  }

  /**
   * Emails that genuinely have active access to this artifact (owner, direct active email
   * grants, folder grants, and members of active group grants). Never leaks outsiders (AC-8).
   */
  private async authorizedArtifactEmails(
    artifact: { id: string; ownerId: string; folderId: string | null },
    now: number,
  ): Promise<Set<string>> {
    const targets = await mentionTargets(this.deps.repo, artifact, now);
    const emails = new Set<string>(targets.emails);
    const groupIds = new Set([...targets.groups.values()].map((group) => group.id));

    if (artifact.folderId) {
      for (const grant of await this.deps.repo.listFolderGrants(artifact.folderId)) {
        if (grant.status !== 'active') continue;
        if (grant.expiresAt !== null && grant.expiresAt <= now) continue;
        if (grant.principalKind === 'group') groupIds.add(grant.principal);
        else emails.add(grant.principal.toLowerCase());
      }
    }

    for (const email of await this.groupMemberEmails([...groupIds])) emails.add(email);
    return emails;
  }

  /** Every address (primary + verified aliases, lowercased) of every member of `groupIds`. */
  private async groupMemberEmails(groupIds: string[]): Promise<Set<string>> {
    const userIds = [
      ...new Set((await this.deps.repo.listGroupMembersForGroups(groupIds)).map((member) => member.userId)),
    ];
    const [users, aliases] = await Promise.all([
      this.deps.repo.findUsersByIds(userIds),
      this.deps.repo.listAliasesForUsers(userIds),
    ]);
    const emails = new Set<string>();
    for (const user of users) emails.add(user.email.toLowerCase());
    for (const alias of aliases) emails.add(alias.email.toLowerCase());
    return emails;
  }

  private async connectedAgentHandles(
    userIds: (string | null)[],
    now: number,
  ): Promise<Map<string, string>> {
    const handles = new Map<string, string>();
    if (!this.deps.agents) return handles;
    for (const userId of new Set(userIds.filter((id): id is string => Boolean(id)))) {
      for (const agent of await this.deps.agents.listForUser(userId, now)) {
        const lower = agent.handle.toLowerCase();
        if (!handles.has(lower)) handles.set(lower, agent.handle);
      }
    }
    return handles;
  }

  private async resolveSingleEmailByLocalPart(candidates: string[]): Promise<string | null> {
    if (candidates.length === 1) return candidates[0]!;
    const ownerIds = new Set<string>();
    let primaryEmail: string | null = null;
    for (const candidate of candidates) {
      const user = await this.deps.repo.findUserByAnyEmail(candidate);
      if (user) {
        ownerIds.add(user.id);
        primaryEmail = user.email;
      }
    }
    return ownerIds.size === 1 ? primaryEmail : null;
  }

  /**
   * M25: resolve `@mentions` in `body` to principals that can reach this artifact. Shared by
   * `add` and `edit` so human and agent-authored comments resolve identically. Only the owner,
   * active email/group/folder grantees, and connected agent handles are addressable (AC-8).
   */
  private async resolveCommentMentions(
    actor: Actor,
    artifact: { id: string; ownerId: string; folderId: string | null },
    body: string,
  ): Promise<MentionPrincipal[]> {
    const now = this.clock();
    const resolved = await resolveMentions(this.deps.repo, artifact, body, now);
    const deduped = new Map<string, MentionPrincipal>();
    const addResolved = (entry: MentionPrincipal): void => {
      const key = `${entry.principalKind}:${entry.principal.toLowerCase()}`;
      if (!deduped.has(key)) {
        deduped.set(key, entry);
      }
    };

    for (const mention of resolved) {
      addResolved({ principalKind: mention.principalKind, principal: mention.principal });
    }

    const groupIds = [...new Set(resolved.flatMap((m) => (m.principalKind === 'group' ? [m.principal] : [])))];
    const matchedGroupNames = new Set(
      (await this.deps.repo.findGroupsByIds(groupIds)).map((group) => group.name.toLowerCase()),
    );

    const handles = extractHandleMentions(body);
    const emailTokens = extractMentions(body).filter((token) => token.kind === 'email');

    if (handles.length > 0 || emailTokens.length > 0) {
      const authorizedEmails = await this.authorizedArtifactEmails(artifact, now);

      for (const token of emailTokens) {
        if (authorizedEmails.has(token.value)) {
          addResolved({ principalKind: 'email', principal: token.value });
        }
      }

      if (handles.length > 0) {
        const connectedAgents = await this.connectedAgentHandles([actor.userId, artifact.ownerId], now);
        const emailsByLocalPart = new Map<string, string[]>();
        for (const email of authorizedEmails) {
          const at = email.indexOf('@');
          if (at <= 0) continue;
          const local = email.slice(0, at).toLowerCase();
          const bucket = emailsByLocalPart.get(local);
          if (bucket) bucket.push(email);
          else emailsByLocalPart.set(local, [email]);
        }

        for (const handle of handles) {
          if (matchedGroupNames.has(handle)) continue;
          const agentHandle = connectedAgents.get(handle);
          if (agentHandle) {
            addResolved({ principalKind: 'email', principal: agentHandle });
            continue;
          }
          const matchingEmails = emailsByLocalPart.get(handle);
          if (!matchingEmails || matchingEmails.length === 0) continue;
          const resolvedEmail = await this.resolveSingleEmailByLocalPart(matchingEmails);
          if (resolvedEmail) addResolved({ principalKind: 'email', principal: resolvedEmail });
        }
      }
    }

    return [...deduped.values()];
  }

  /** Insert freshly resolved mention rows and audit who was addressed. */
  private async storeMentions(
    actor: Actor,
    artifact: { id: string; slug: string },
    commentId: string,
    mentions: MentionPrincipal[],
  ): Promise<void> {
    for (const mention of mentions) {
      await this.deps.repo.insertMention({ commentId, ...mention });
    }
    await this.auditMentions(actor, artifact, commentId, mentions, false);
  }

  /** `comment.mentioned` audit entry; the comment body never enters the audit log (AC-8). */
  private async auditMentions(
    actor: Actor,
    artifact: { id: string; slug: string },
    commentId: string,
    mentions: MentionPrincipal[],
    edited: boolean,
  ): Promise<void> {
    if (mentions.length === 0) return;
    await recordAudit(this.deps.repo, {
      ts: this.clock(),
      actorType: actor.via === 'agent' ? 'agent' : 'human',
      actorId: actor.userId,
      action: 'comment.mentioned',
      artifactId: artifact.id,
      ip: actor.ip,
      // Who was mentioned is metadata; the comment body never enters the audit log.
      details: {
        slug: artifact.slug,
        comment_id: commentId,
        count: mentions.length,
        groups: mentions.filter((mention) => mention.principalKind === 'group').length,
        ...(edited ? { edited: true } : {}),
      },
    });
  }

  /**
   * M25 `@mention` delivery: metadata only (mentioner, artifact title, role, canonical link).
   * The comment body is never included (EM-3).
   */
  private async notifyMentioned(
    actor: Actor,
    artifact: { id: string; ownerId: string; slug: string; title: string },
    comment: Comment,
    mentions: { principalKind: 'email' | 'group'; principal: string }[],
  ): Promise<void> {
    const email = this.deps.email;
    if (!email || mentions.length === 0) return;
    // One query per mention kind (group rosters, email grantees), then one for the rosters' users.
    const [members, mentionedByEmail] = await Promise.all([
      this.deps.repo.listGroupMembersForGroups(
        mentions.flatMap((m) => (m.principalKind === 'group' ? [m.principal] : [])),
      ),
      this.deps.repo.findUsersByAnyEmails(
        mentions.flatMap((m) => (m.principalKind === 'email' && m.principal.includes('@') ? [m.principal] : [])),
      ),
    ]);
    const recipients = new Map<string, User>(mentionedByEmail.map((user) => [user.id, user]));
    for (const user of await this.deps.repo.findUsersByIds(members.map((member) => member.userId))) {
      recipients.set(user.id, user);
    }
    const baseUrl = this.deps.baseUrl ?? '';
    const artifactUrl = `${baseUrl}/a/${artifact.slug}`;
    const role = await this.roleLabel(artifact, comment.authorId);
    for (const [userId, user] of recipients) {
      if (userId === comment.authorId) continue;
      if (!user.commentNotifications) continue;
      this.deps.logger?.info('mention_notification', {
        to: user.email,
        slug: artifact.slug,
        mentioner: actor.email ?? null,
        transport: email.enabled ? 'smtp' : 'local_sink',
      });
      try {
        await email.send(
          email.mentionNotification({
            to: user.email,
            title: artifact.title,
            slug: artifact.slug,
            mentionerEmail: actor.email ?? 'A teammate',
            role,
            artifactUrl,
          }),
        );
      } catch (error) {
        this.deps.logger?.warn('mention_notification_failed', { message: (error as Error).message });
      }
      if (!email.enabled && this.deps.identityPlugin?.notify) {
        try {
          await this.deps.identityPlugin.notify({
            kind: 'sharing_changed',
            toEmail: user.email,
            subject: `${actor.email ?? 'A teammate'} mentioned you in "${artifact.title}"`,
            summary: `You were mentioned in a comment on "${artifact.title}". Open Curio to read it.`,
            url: artifactUrl,
          });
        } catch (error) {
          this.deps.logger?.warn('mention_notification_failed', { message: (error as Error).message });
        }
      }
    }
  }

  /** Role label used in mention metadata (owner/editor/...), or null for non-grantees. */
  private async roleLabel(
    artifact: { id: string; ownerId: string },
    userId: string,
  ): Promise<string | null> {
    if (artifact.ownerId === userId) return 'owner';
    const emails = await this.deps.repo.allEmailsForUser(userId);
    let best: string | null = null;
    const rank: Record<string, number> = { viewer: 1, contributor: 2, editor: 3, owner: 4 };
    for (const grant of await this.deps.repo.listGrants(artifact.id)) {
      if (grant.principalKind !== 'email' || !emails.includes(grant.principal)) continue;
      if ((rank[grant.role] ?? 0) > (rank[best ?? ''] ?? 0)) best = grant.role;
    }
    return best;
  }

  /**
   * EM-2: opt-in comment notification email to the artifact owner and the parent comment's
   * author. Metadata only — the body never leaves Curio (EM-3).
   */
  private async notifyOptedIn(
    actor: Actor,
    artifact: { id: string; slug: string; title: string; ownerId: string },
    comment: Comment,
  ): Promise<void> {
    const email = this.deps.email;
    if (!email) return;
    const recipients = new Map<string, User>();
    const owner = await this.deps.repo.findUserById(artifact.ownerId);
    if (owner) recipients.set(owner.id, owner);
    if (comment.parentId) {
      const parent = await this.deps.repo.findComment(comment.parentId);
      const author = parent ? await this.deps.repo.findUserById(parent.authorId) : undefined;
      if (author) recipients.set(author.id, author);
    }
    const baseUrl = this.deps.baseUrl ?? '';
    const artifactUrl = `${baseUrl}/a/${artifact.slug}`;
    for (const [userId, user] of recipients) {
      // Never notify the author about their own comment, and only when they opted in.
      if (userId === comment.authorId || !user.commentNotifications) continue;
      const address = user.email;
      this.deps.logger?.info('comment_notification', {
        to: address,
        slug: artifact.slug,
        version: comment.version,
        transport: email.enabled ? 'smtp' : 'local_sink',
      });
      try {
        await email.send(
          email.commentNotification({
            to: address,
            title: artifact.title,
            slug: artifact.slug,
            authorEmail: actor.email ?? 'A teammate',
            version: comment.version,
            reply: comment.parentId !== null,
            anchorKind: comment.anchorKind,
            artifactUrl,
          }),
        );
      } catch (error) {
        this.deps.logger?.warn('comment_notification_failed', { message: (error as Error).message });
      }
      if (!email.enabled && this.deps.identityPlugin?.notify) {
        try {
          await this.deps.identityPlugin.notify({
            kind: 'sharing_changed',
            toEmail: address,
            subject: `New comment on "${artifact.title}"`,
            summary: `${actor.email ?? 'A teammate'} commented on version ${comment.version}. Open Curio to read it.`,
            url: artifactUrl,
          });
        } catch (error) {
          this.deps.logger?.warn('comment_notification_failed', { message: (error as Error).message });
        }
      }
    }
  }

  /* ------------------------------ edit & delete ------------------------- */

  /** Edit a comment's body. Only the original author may edit their own comment. */
  async edit(
    actor: Actor,
    slug: string,
    commentId: string,
    rawBody: string,
  ): Promise<CommentView> {
    const policy = await this.deps.policy.get();
    const access = await resolveAccess(this.deps.repo, actor, slug, { policy });
    if (access.artifact.public) {
      throw invalidRequest('Comments are disabled while an artifact has a public link.');
    }
    assertCan(access, 'read', policy);
    if (!actor.userId) throw accessDenied();
    assertValidText(rawBody, 'Comment body');
    const body = rawBody.trim();
    if (body.length === 0) throw invalidRequest('Comment body is required.');
    if (body.length > 10_000) throw invalidRequest('Comment body exceeds 10000 characters.');
    const comment = await this.deps.repo.findComment(commentId);
    if (!comment || comment.artifactId !== access.artifact.id) throw notFound('Comment not found.');
    if (comment.authorId !== actor.userId) {
      throw accessDenied();
    }
    await this.scanCommentSecrets(actor, access.artifact.id, slug, body, policy);
    await this.deps.repo.updateCommentBody(access.artifact.id, comment.id, body);
    // Re-resolve `@mentions` against the edited body so the view never lists stale principals,
    // and only people newly addressed by the edit receive a notification.
    const previous = await this.deps.repo.listMentions(comment.id);
    const resolved = await this.resolveCommentMentions(actor, access.artifact, body);
    const added = resolved.filter((mention) => !previous.some((row) => sameMention(row, mention)));
    // Same principals as before: leave the rows alone. Anything else swaps the whole set.
    if (added.length > 0 || previous.length !== resolved.length) {
      await this.deps.repo.replaceMentions(
        comment.id,
        resolved.map((mention) => ({ commentId: comment.id, ...mention })),
      );
    }
    if (added.length > 0) {
      await this.auditMentions(actor, access.artifact, comment.id, added, true);
      await this.notifyMentioned(actor, access.artifact, { ...comment, body }, added);
    }
    const now = this.clock();
    await recordAudit(this.deps.repo, {
      ts: now,
      actorType: actor.via === 'agent' ? 'agent' : 'human',
      actorId: actor.userId,
      action: 'comment.updated',
      artifactId: access.artifact.id,
      ip: actor.ip,
      userAgent: actor.userAgent,
      sessionId: actor.sessionId,
      details: { slug, comment_id: comment.id },
    });
    this.deps.broker.publish(access.artifact.id, {
      type: 'version_updated',
      version: access.artifact.currentVersion,
      updated_at: now,
      author_via: actor.via === 'agent' ? 'agent' : 'web',
    });
    return this.view({ ...comment, body }, actor.userId);
  }

  /** Delete a comment (and its nested replies). Allowed for the author or artifact owner. */
  async remove(
    actor: Actor,
    slug: string,
    commentId: string,
  ): Promise<{ deleted: true; deleted_count: number }> {
    const policy = await this.deps.policy.get();
    const access = await resolveAccess(this.deps.repo, actor, slug, { policy });
    if (access.artifact.public) {
      throw invalidRequest('Comments are disabled while an artifact has a public link.');
    }
    assertCan(access, 'read', policy);
    if (!actor.userId) throw accessDenied();
    const comment = await this.deps.repo.findComment(commentId);
    if (!comment || comment.artifactId !== access.artifact.id) throw notFound('Comment not found.');
    if (comment.authorId !== actor.userId && !hasRole(access.role, 'owner')) {
      throw accessDenied();
    }
    const deletedCount = await this.deps.repo.deleteCommentTree(access.artifact.id, comment.id);
    const now = this.clock();
    await recordAudit(this.deps.repo, {
      ts: now,
      actorType: actor.via === 'agent' ? 'agent' : 'human',
      actorId: actor.userId,
      action: 'comment.deleted',
      artifactId: access.artifact.id,
      ip: actor.ip,
      userAgent: actor.userAgent,
      sessionId: actor.sessionId,
      details: { slug, comment_id: comment.id, deleted_count: deletedCount },
    });
    this.deps.broker.publish(access.artifact.id, {
      type: 'version_updated',
      version: access.artifact.currentVersion,
      updated_at: now,
      author_via: actor.via === 'agent' ? 'agent' : 'web',
    });
    return { deleted: true, deleted_count: deletedCount };
  }

  /* ------------------------------ reactions ------------------------------ */

  /**
   * M25: add an allowlisted reaction; repeating it is idempotent. 🚫 doubles as the "Cancel run"
   * control for the agent working on `comment`, so only the humans who may stop that run can
   * add it (`assertMayCancel`).
   */
  async react(
    actor: Actor,
    slug: string,
    commentId: string,
    emoji: ReactionEmoji,
  ): Promise<{ comment_id: string; reactions: ReactionView[] }> {
    const { access, comment } = await this.reactionTarget(actor, slug, commentId);
    if (!actor.userId) throw accessDenied();
    this.assertMayCancel(actor, access, comment, emoji);
    const now = this.clock();
    const added = await this.deps.repo.addReaction(comment.id, actor.userId, emoji, now);
    if (added) {
      this.deps.broker.publish(access.artifact.id, {
        type: 'comment_activity',
        comment_id: comment.id,
        updated_at: now,
      });
      await recordAudit(this.deps.repo, {
        ts: now,
        actorType: actor.via === 'agent' ? 'agent' : 'human',
        actorId: actor.userId,
        action: 'comment.reaction_added',
        artifactId: access.artifact.id,
        ip: actor.ip,
        details: { slug, comment_id: comment.id, emoji },
      });
      if (emoji === '🚫' || emoji === '❌') {
        const inboxEvent: UserInboxEvent = {
          type: 'agent_inbox',
          event_id: `reaction:${comment.id}:${emoji}:${now}`,
          kind: 'reaction_added',
          artifact_slug: access.artifact.slug,
          artifact_id: access.artifact.id,
          comment_id: comment.id,
          emoji,
          author_email: actor.email ?? actor.user?.email ?? null,
          author_via: actor.via === 'agent' ? 'agent' : 'web',
          ts: now,
        };
        for (const recipientId of new Set<string>([access.artifact.ownerId, actor.userId, comment.authorId])) {
          this.deps.broker.publishUser(recipientId, inboxEvent);
        }
      }
    }
    const reactions = await this.deps.repo.listReactions([comment.id]);
    return { comment_id: comment.id, reactions: aggregateReactions(reactions, actor.userId) };
  }

  /** M25: remove your own reaction; missing rows are a no-op. */
  async unreact(
    actor: Actor,
    slug: string,
    commentId: string,
    emoji: ReactionEmoji,
  ): Promise<{ comment_id: string; reactions: ReactionView[] }> {
    const { access, comment } = await this.reactionTarget(actor, slug, commentId);
    if (!actor.userId) throw accessDenied();
    const removed = await this.deps.repo.removeReaction(comment.id, actor.userId, emoji);
    if (removed) {
      this.deps.broker.publish(access.artifact.id, {
        type: 'comment_activity',
        comment_id: comment.id,
        updated_at: this.clock(),
      });
      await recordAudit(this.deps.repo, {
        ts: this.clock(),
        actorType: actor.via === 'agent' ? 'agent' : 'human',
        actorId: actor.userId,
        action: 'comment.reaction_removed',
        artifactId: access.artifact.id,
        ip: actor.ip,
        details: { slug, comment_id: comment.id, emoji },
      });
    }
    const reactions = await this.deps.repo.listReactions([comment.id]);
    return { comment_id: comment.id, reactions: aggregateReactions(reactions, actor.userId) };
  }

  /**
   * 🚫 cancels the agent run working on `comment`, so it carries the authority to stop that run:
   * a signed-in human who is the artifact owner, an editor (or co-owner), or the author of the
   * triggering comment. Agent tokens are refused even when the token belongs to the owner, because
   * cancelling a run is a person's decision and no agent can post cancel signals. Everyone else
   * keeps the general reactions (👍 and the rest of the allowlist), and the daemon's 👀/✅/❌
   * status markers are untouched.
   */
  private assertMayCancel(
    actor: Actor,
    access: { role: Role | null },
    comment: Comment,
    emoji: ReactionEmoji,
  ): void {
    if (emoji !== '🚫') return;
    if (actor.via === 'agent') throw accessDenied();
    if (comment.authorId !== actor.userId && !hasRole(access.role, 'editor')) throw accessDenied();
  }

  /** Reactions share the comment authorization rules; public links never get them (CO-3). */
  private async reactionTarget(
    actor: Actor,
    slug: string,
    commentId: string,
  ): Promise<{ access: Awaited<ReturnType<typeof resolveAccess>>; comment: Comment }> {
    const policy = await this.deps.policy.get();
    const access = await resolveAccess(this.deps.repo, actor, slug, { policy });
    if (access.artifact.public) {
      throw invalidRequest('Reactions are disabled while an artifact has a public link.');
    }
    assertCan(access, 'read_comments', policy);
    const comment = await this.deps.repo.findComment(commentId);
    if (!comment || comment.artifactId !== access.artifact.id) throw notFound('Comment not found.');
    return { access, comment };
  }

  /** M25 `@` autocomplete: principals a viewer may mention on this artifact. */
  async mentionables(actor: Actor, slug: string): Promise<{ emails: string[]; groups: string[] }> {
    const policy = await this.deps.policy.get();
    const access = await resolveAccess(this.deps.repo, actor, slug, { policy });
    if (access.anonymous) throw accessDenied();
    assertCan(access, 'read_comments', policy);
    const targets = await mentionTargets(this.deps.repo, access.artifact, this.clock());
    return {
      emails: [...targets.emails].sort(),
      groups: [...targets.groups.values()].map((group) => group.name).sort(),
    };
  }

  async resolve(actor: Actor, slug: string, commentId: string): Promise<{ ok: true }> {
    const policy = await this.deps.policy.get();
    const access = await resolveAccess(this.deps.repo, actor, slug, { policy });
    if (access.artifact.public) throw accessDenied();
    assertCan(access, 'comment', policy);
    const comment = await this.deps.repo.findComment(commentId);
    if (!comment || comment.artifactId !== access.artifact.id) throw notFound('Comment not found.');
    const resolved = await this.deps.repo.resolveComment(commentId, this.clock());
    if (!resolved) return { ok: true };
    await recordAudit(this.deps.repo, {
      ts: this.clock(),
      actorType: actor.via === 'agent' ? 'agent' : 'human',
      actorId: actor.userId,
      action: 'comment.resolved',
      artifactId: access.artifact.id,
      ip: actor.ip,
    });
    return { ok: true };
  }

  /** Role the caller holds, used by the UI to enable the composer. */
  async roleFor(actor: Actor, slug: string): Promise<Role | null> {
    const policy = await this.deps.policy.get();
    const access = await resolveAccess(this.deps.repo, actor, slug, { policy });
    return access.role;
  }

  /* ------------------------------ agent progress ------------------------- */

  /**
   * Ephemeral `agent_progress` fanout for an always-on agent working on a comment. Nothing is
   * persisted and the broker only delivers to signed-in subscribers, but the comment must exist
   * on `slug` and actually address this agent, so a scoped token cannot paint arbitrary progress
   * indicators onto other agents' threads.
   */
  async publishAgentProgress(actor: Actor, input: AgentProgressInput): Promise<{ ok: true; ts: number }> {
    this.assertArtifactScope(actor, input.slug);
    const policy = await this.deps.policy.get();
    const access = await resolveAccess(this.deps.repo, actor, input.slug, { policy });
    assertCan(access, 'comment', policy);

    const comment = await this.deps.repo.findComment(input.comment_id);
    if (!comment || comment.artifactId !== access.artifact.id) throw notFound('Comment not found.');
    await this.assertAgentTargeted(actor, access.artifact, comment, input.handle);

    const ts = this.clock();
    this.deps.broker.publish(access.artifact.id, {
      type: 'agent_progress',
      comment_id: comment.id,
      handle: input.handle,
      phase: input.phase,
      detail: input.detail ?? null,
      ts,
    });
    return { ok: true, ts };
  }

  /**
   * Persist the outcome of a daemon run on a comment (duration, step count, status, error) so the
   * ✅/❌ reaction stays explainable after the ephemeral step feed is gone. Same targeting rules as
   * `publishAgentProgress`; one summary per (comment, handle), the latest run wins.
   */
  async recordAgentRun(actor: Actor, input: AgentRunInput): Promise<{ ok: true; ts: number }> {
    this.assertArtifactScope(actor, input.slug);
    const policy = await this.deps.policy.get();
    const access = await resolveAccess(this.deps.repo, actor, input.slug, { policy });
    assertCan(access, 'comment', policy);

    const comment = await this.deps.repo.findComment(input.comment_id);
    if (!comment || comment.artifactId !== access.artifact.id) throw notFound('Comment not found.');
    await this.assertAgentTargeted(actor, access.artifact, comment, input.handle);

    // The stored span comes from the server-side timestamps, never the client's `duration_ms`
    // alone: a zero-length run is a 0 ms run, and a longer claim is clamped to the real span.
    const endedAt = input.ended_at;
    const startedAt = Math.min(input.started_at, endedAt);
    const span = Math.max(0, endedAt - startedAt);
    const durationMs = span === 0 ? 0 : Math.min(input.duration_ms, span);
    await this.deps.repo.upsertAgentRun({
      id: uuid(),
      artifactId: access.artifact.id,
      commentId: comment.id,
      handle: input.handle,
      status: input.status,
      startedAt,
      endedAt,
      durationMs,
      stepCount: input.step_count,
      // Never store a failure reason for a successful run; keep the raw transcript out either way.
      error: input.status === 'error' ? (input.error?.trim() || 'Run failed.') : null,
      // Run telemetry is metadata the runner reports; a run that reports none clears the previous
      // summary's values, because one row per (comment, handle) always describes the latest run.
      model: input.model?.trim() || null,
      inputTokens: input.input_tokens ?? null,
      outputTokens: input.output_tokens ?? null,
      cacheReadTokens: input.cache_read_tokens ?? null,
    });
    const now = this.clock();
    await recordAudit(this.deps.repo, {
      ts: now,
      actorType: actor.via === 'agent' ? 'agent' : 'human',
      actorId: actor.userId,
      action: 'agent.run.recorded',
      artifactId: access.artifact.id,
      ip: actor.ip,
      userAgent: actor.userAgent,
      sessionId: actor.sessionId,
      // Metadata only: the failure reason and the transcript never enter the audit log (AC-8).
      details: {
        slug: access.artifact.slug,
        comment_id: comment.id,
        handle: input.handle,
        status: input.status,
        duration_ms: durationMs,
        step_count: input.step_count,
      },
    });
    return { ok: true, ts: now };
  }

  /* ------------------------------ run retry ------------------------------ */

  /**
   * Human-only retry of the agent run on `comment` ("Retry" on a failed or cancelled run).
   * Carries the 🚫 cancel authority: a signed-in human who owns the artifact, holds editor or
   * above, or authored the comment. Clears the ❌ failure marker and any 🚫 cancel signal on the
   * comment, then re-dispatches it to agents as a `comment_created` inbox event flagged
   * `retry: true`, so a daemon re-runs instead of treating the comment as already handled.
   * Recipients are the artifact owner and the owners of `@mentioned` agents who can reach the
   * artifact, plus the requester when they run connected agents of their own.
   */
  async retryAgentRun(
    actor: Actor,
    slug: string,
    commentId: string,
  ): Promise<{ ok: true; comment_id: string; retried: true; ts: number }> {
    // No agent may request a retry: re-running a run is a person's decision (same rule as 🚫).
    if (actor.via === 'agent') throw accessDenied();
    const policy = await this.deps.policy.get();
    const access = await resolveAccess(this.deps.repo, actor, slug, { policy });
    // Comments never leave an artifact that has a public link, retried runs included (CO-3).
    if (access.artifact.public) throw accessDenied();
    assertCan(access, 'read_comments', policy);
    if (!actor.userId) throw accessDenied();
    const comment = await this.deps.repo.findComment(commentId);
    if (!comment || comment.artifactId !== access.artifact.id) throw notFound('Comment not found.');
    if (comment.authorId !== actor.userId && !hasRole(access.role, 'editor')) throw accessDenied();

    const now = this.clock();
    const cleared = await this.deps.repo.clearReactionsForComment(comment.id, ['❌', '🚫']);
    await recordAudit(this.deps.repo, {
      ts: now,
      actorType: 'human',
      actorId: actor.userId,
      action: 'agent.run.retried',
      artifactId: access.artifact.id,
      ip: actor.ip,
      userAgent: actor.userAgent,
      sessionId: actor.sessionId,
      // Metadata only: the comment body never enters the audit log (AC-8).
      details: { slug: access.artifact.slug, comment_id: comment.id },
    });
    if (cleared > 0) {
      this.deps.broker.publish(access.artifact.id, {
        type: 'comment_activity',
        comment_id: comment.id,
        updated_at: now,
      });
    }
    // CO-4: a retry starts a new agent turn, so subscribed MCP clients refresh the thread.
    this.deps.broker.publish(access.artifact.id, { type: 'resource_updated', reason: 'comment' });

    const agentOwners = await this.mentionedAgentOwners(
      comment.body,
      access.artifact,
      [actor.userId, access.artifact.ownerId],
      now,
    );
    const recipients = new Set<string>([access.artifact.ownerId, ...agentOwners]);
    // The requester's own daemons are woken only when they actually run one.
    if ((await this.connectedAgentHandles([actor.userId], now)).size > 0) recipients.add(actor.userId);
    const author = await this.deps.repo.findUserById(comment.authorId);
    const inboxEvent: UserInboxEvent = {
      type: 'agent_inbox',
      // Stamped per retry and distinct from the comment's own event id, so a daemon never
      // de-duplicates the retry as the original comment.
      event_id: `comment:${comment.id}:retry:${now}`,
      kind: 'comment_created',
      artifact_slug: access.artifact.slug,
      artifact_id: access.artifact.id,
      comment_id: comment.id,
      author_email: author?.email ?? null,
      author_via: comment.authorVia,
      parent_id: comment.parentId,
      sent_to_agent: true,
      mentioned_handles: mentionedHandles(comment.body),
      retry: true,
      ts: now,
    };
    for (const recipientId of recipients) this.deps.broker.publishUser(recipientId, inboxEvent);
    return { ok: true, comment_id: comment.id, retried: true, ts: now };
  }

  /**
   * AI-3 artifact-scoped sub-tokens: the REST middleware can only check slugs in the path, so a
   * slug carried in the body (`/api/v1/agents/*`) is checked here against the token allowlist.
   */
  private assertArtifactScope(actor: Actor, slug: string): void {
    if (actor.artifactScope && !actor.artifactScope.includes(slug)) {
      throw new ServiceError(
        403,
        'artifact_scope_violation',
        `This token is scoped to ${actor.artifactScope.join(', ')} and cannot access "${slug}".`,
        { allowed: actor.artifactScope },
      );
    }
  }

  /**
   * Supervisor-equivalent targeting (`shouldAgentHandleComment` in `curio-mcp`): the handle must
   * be directly mentioned, be the agent whose comment is being replied to, or be a registered
   * `catch_all` agent responding to a generic trigger, and another specific agent must not have
   * been addressed instead.
   */
  private async assertAgentTargeted(
    actor: Actor,
    artifact: { id: string; ownerId: string },
    comment: Comment,
    rawHandle: string,
  ): Promise<void> {
    const handleLower = rawHandle.trim().toLowerCase();
    const body = comment.body ?? '';
    const mentionedHandles = extractHandleMentions(body);

    // 1. Direct `@handle` mention (case-insensitive).
    if (mentionedHandles.includes(handleLower)) return;

    // 2. Another specific agent was addressed, so this handle stays out of the thread.
    const isCatchAll = await this.registeredCatchAll([actor.userId, artifact.ownerId], handleLower);
    const hasOtherSpecificMention = mentionedHandles.some(
      (mention) => mention !== handleLower && mention !== 'agent' && mention !== 'pi',
    );
    if (hasOtherSpecificMention) throw agentNotTargeted('Agent handle is not targeted by this comment.');

    // 3. Replying to an agent's comment: only that agent continues the thread. When the parent
    //    carries no specific handle, a registered `catch_all` agent may pick it up instead.
    if (comment.parentId) {
      const parent = await this.deps.repo.findComment(comment.parentId);
      if (parent && parent.artifactId === artifact.id && parent.authorVia === 'agent') {
        const parentHandle =
          parent.agentName?.trim().toLowerCase() ||
          AGENT_REPLY_PREFIX.exec(parent.body.trim())?.[1]?.toLowerCase() ||
          null;
        const allowed = parentHandle ? parentHandle === handleLower : isCatchAll;
        if (!allowed) throw agentNotTargeted('Agent handle is not targeted by this comment.');
        return;
      }
    }

    // 4. Registered `catch_all` agents also pick up "Send to agent" and generic `@agent`/`@pi`.
    if (isCatchAll && (comment.sentToAgent || AGENT_MENTION.test(body))) return;
    throw agentNotTargeted('Agent handle was not mentioned or targeted by this comment.');
  }

  /** True when `handleLower` is a connected agent registered with `catch_all` by the caller or the artifact owner. */
  private async registeredCatchAll(userIds: (string | null)[], handleLower: string): Promise<boolean> {
    const registry = this.deps.agents;
    if (!registry) return false;
    const now = this.clock();
    for (const userId of new Set(userIds.filter((id): id is string => Boolean(id)))) {
      for (const agent of await registry.listForUser(userId, now)) {
        if (agent.handle.toLowerCase() === handleLower && agent.catch_all === true) return true;
      }
    }
    return false;
  }
}
