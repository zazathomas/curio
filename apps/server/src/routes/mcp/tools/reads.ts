/**
 * Read-only tools: `curio_get` (including bounded/conditional projections and MCP Apps
 * previews), `curio_diff`, `curio_list`, `curio_versions` and `curio_whoami`.
 */

import { z } from 'zod';
import {
  ABSOLUTE_MAX_VERSIONS_PER_ARTIFACT,
  DEFAULT_VERSIONS_PAGE_LIMIT,
  validateBundlePath,
} from '@curio/shared';
import { recordMcpCheck } from '../../../services/tokens.js';
import { ServiceError } from '../../../services/errors.js';
import {
  hasBoundedRead,
  parseReadCursor,
  summarizeDiff,
  unchangedReadPayload,
} from '../../../services/boundedReads.js';
import {
  appResultMeta,
  attachAppPreview,
  loadPreviewOnly,
} from '../../../services/mcpApp.js';
import {
  boundedResult,
  fenceUntrustedJson,
  normalizeArtifactTypeArgument,
  ok,
  untrusted,
  withUntrustedNotice,
} from '../results.js';
import { parseCurioGetArguments } from './curioGet.js';
import { VENDORED_LIBRARIES, visibleToolNames } from '../registry.js';
import { slugFrom } from '../uri.js';
import type { McpTextToolResult, McpToolName, ToolHandler } from '../contracts.js';

function readUntrustedKinds(payload: Record<string, unknown>): string[] {
  return Array.isArray(payload.untrusted_kinds)
    ? payload.untrusted_kinds.filter((kind): kind is string => typeof kind === 'string')
    : [];
}

function applyReadUntrusted(
  payload: Record<string, unknown>,
  kinds: readonly string[] = readUntrustedKinds(payload),
): Record<string, unknown> {
  return kinds.length > 0 ? withUntrustedNotice(payload, kinds, { includeKinds: true }) : payload;
}

/** Like full source reads: plain JSON (no escaped angle brackets) with the untrusted marker first. */
function diffResult(payload: Record<string, unknown>): McpTextToolResult {
  return ok(withUntrustedNotice(payload, ['artifact_diff'], { includeKinds: true }));
}

const ARTIFACT_METADATA_KIND = 'artifact_metadata';

export const readHandlers: Partial<Record<McpToolName, ToolHandler>> = {
  async curio_get(ctx, args) {
    const input = parseCurioGetArguments(args);
    const slug = slugFrom(input.artifact);
    const { manifest, file, lineStart, lineEnd, search, ifSha256, cursor } = input;
    const bounded = hasBoundedRead({ manifest, file, lineStart, lineEnd, search, cursor });
    // A bounded/conditional read is a source projection with a hard byte budget. Appending
    // comments, pending requests, or checks would reintroduce an unbounded payload, so the
    // combination is rejected explicitly instead of silently growing the response.
    const expansions = [
      input.includeComments ? 'include_comments' : null,
      input.includePending ? 'include_pending' : null,
      input.includeChecks ? 'include_checks' : null,
      input.includeInspection ? 'include_inspection' : null,
    ].filter((value): value is string => value !== null);
    if (expansions.length > 0 && (bounded || ifSha256 !== undefined)) {
      throw new ServiceError(
        400,
        'invalid_request',
        `${bounded ? 'Bounded' : 'Conditional'} reads return a source projection with a hard byte budget and cannot also append ${expansions.join(', ')}. Read the source with this call, then use curio_comments_list for comments, curio_get include_pending for pending edit requests, curio_get include_checks (without bounded arguments) for checks, or curio_get include_inspection for inspection summaries.`,
        { incompatible: expansions, bounded, conditional: ifSha256 !== undefined },
      );
    }
    // A continuation cursor pins the version that produced it: the caller does not
    // have to remember the version, and a newer current version never shifts it.
    const requestedVersion =
      input.version ?? (cursor ? parseReadCursor(cursor).version : undefined);
    const appHost = ctx.appHost;

    if (input.previewOnly) {
      if (
        bounded ||
        ifSha256 !== undefined ||
        expansions.length > 0 ||
        (input.includeContentProvided && input.includeContent)
      ) {
        throw new ServiceError(400, 'invalid_request', 'Use preview_only with artifact and optional version, without source, cursor or expansion arguments.');
      }
      const preview = await loadPreviewOnly(ctx.deps.artifacts, ctx.actor, slug, ctx.deps.config.baseUrl, {
        version: requestedVersion,
        includeText: appHost && input.includeContent,
      });
      const summary = untrusted('artifact_preview', preview.summary, [ARTIFACT_METADATA_KIND]);
      return appHost ? { ...summary, _meta: preview.meta } : summary;
    }

    if (ifSha256 !== undefined) {
      // Metadata-only projection: an unchanged payload is answered without ever
      // loading the content/bundle columns.
      const meta = await ctx.deps.artifacts.get(ctx.actor, slug, {
        version: requestedVersion,
        includeContent: false,
      });
      if (meta.version?.content_sha256 === ifSha256) {
        const normalizedMeta = { ...meta, url: new URL(meta.url, ctx.deps.config.baseUrl).toString() };
        const unchanged = ok(applyReadUntrusted(unchangedReadPayload(normalizedMeta, ifSha256)));
        // Metadata only: the source was never loaded, so the preview carries the pinned
        // title/version/link without an excerpt.
        return appHost
          ? attachAppPreview(unchanged, normalizedMeta, ctx.deps.config.baseUrl, { includeText: false })
          : unchanged;
      }
    }

    const view = await ctx.deps.artifacts.get(ctx.actor, slug, {
      version: requestedVersion,
      includeContent: bounded ? true : input.includeContent,
      includeComments: input.includeComments,
    });
    const normalizedView = {
      ...view,
      url: new URL(view.url, ctx.deps.config.baseUrl).toString(),
    };
    const hasComments = input.includeComments;
    const hasPending = input.includePending;
    // A trusted static preview is offered only to a host that negotiated MCP Apps.
    // The legacy `content`/`structuredContent` fields are never altered; preview data
    // lives in `_meta` and is pinned to the exact version returned by this call.
    const includePreviewText = input.includeContent;
    const withPreview = (result: McpTextToolResult, includeText: boolean): McpTextToolResult =>
      appHost
        ? attachAppPreview(result, normalizedView, ctx.deps.config.baseUrl, { includeText })
        : result;

    if (bounded) {
      // A bounded read must not add source outside its requested range, so it carries
      // only the pinned title/version/link, never an excerpt.
      const previewMeta = appHost
        ? appResultMeta(normalizedView, ctx.deps.config.baseUrl, { includeText: false }) ?? undefined
        : undefined;
      return boundedResult(
        normalizedView,
        { manifest, file, lineStart, lineEnd, search, cursor },
        ctx.requestId,
        previewMeta,
        ctx.modern === true,
      );
    }

    const payload: Record<string, unknown> = { ...normalizedView };
    // Legacy shape stays parseable JSON, but source and declared connector refs are
    // classified as untrusted in both the text JSON and structuredContent; title,
    // description and tags stay marked as metadata in every branch.
    const untrustedKinds: string[] = [];
    const version = normalizedView.version;
    if (input.includeContent && version !== null && (version.content !== null || version.files !== null)) {
      untrustedKinds.push('artifact_source');
    }
    if (normalizedView.connector_tools.length > 0) untrustedKinds.push('connector_tools');
    untrustedKinds.push(ARTIFACT_METADATA_KIND);
    if (input.includeChecks && normalizedView.version) {
      // Same service as REST `GET /checks`: server-sanitized enums and positions, so no fencing is needed.
      const checks = await ctx.deps.checks.list(ctx.actor, slug, { version: normalizedView.version.version });
      payload.checks = checks;
    }
    if (input.includeInspection && normalizedView.version) {
      // Authorized exact-version summaries (requires curio:inspect); service rechecks live actor
      // and artifact permissions on every call, including after revocation.
      const inspection = await ctx.deps.inspection.summaries(ctx.actor, slug, {
        version: requestedVersion,
        expected: {
          artifactId: normalizedView.id, version: normalizedView.version.version,
          contentSha256: normalizedView.version.content_sha256,
        },
      });
      payload.inspection = inspection;
    }
    if (!hasComments && !hasPending && (input.includeChecks || input.includeInspection)) {
      return withPreview(ok(applyReadUntrusted(payload, untrustedKinds)), includePreviewText);
    }
    if (hasComments || hasPending) {
      const { comments, ...safeView } = normalizedView;
      const fencedBlocks: string[] = [];
      const summaryMeta: Record<string, unknown> = {
        ...safeView,
        ...(payload.checks ? { checks: payload.checks } : {}),
        ...(payload.inspection ? { inspection: payload.inspection } : {}),
      };
      const summaryKinds = [
        ...untrustedKinds,
        ...(hasComments ? ['comments'] : []),
        ...(hasPending ? ['pending_edit_requests'] : []),
      ];
      if (hasComments) {
        const commentList = comments ?? [];
        fencedBlocks.push(fenceUntrustedJson('comments', commentList));
        summaryMeta.comment_count = commentList.length;
        payload.comment_count = commentList.length;
      }
      if (hasPending) {
        const pending = await ctx.deps.pendingEdits.list(ctx.actor, slug, { status: 'open' });
        const requests = pending.requests.map((request) => ({
          id: request.id,
          anchor: request.anchor,
          excerpt: request.excerpt,
          instruction: request.instruction,
          created_by: request.created_by_email,
          created_at: request.created_at,
        }));
        payload.pending_edit_requests = requests;
        fencedBlocks.push(fenceUntrustedJson('pending_edit_requests', requests));
        summaryMeta.pending_edit_request_count = requests.length;
        payload.pending_edit_request_count = requests.length;
      }
      // CO-4 / ED-4 / ST-6: fence user-entered comments and pending edit requests.
      return withPreview(
        {
          content: [
            {
              type: 'text',
              text: `${fencedBlocks.join('\n')}\n${JSON.stringify(
                withUntrustedNotice(summaryMeta, summaryKinds, { includeKinds: true }),
              )}`,
            },
          ],
          structuredContent: withUntrustedNotice(payload, summaryKinds, { includeKinds: true }),
        },
        includePreviewText,
      );
    }
    return withPreview(ok(applyReadUntrusted(payload, untrustedKinds)), includePreviewText);
  },

  async curio_diff(ctx, args) {
    const input = z
      .object({
        artifact: z.string(),
        from_version: z.number().int().positive(),
        to_version: z.number().int().positive().optional(),
        summary: z.boolean().optional(),
        file: z.string().optional(),
      })
      // A diff is always forward in time: the older version must be `from_version`.
      .refine((value) => value.to_version === undefined || value.from_version <= value.to_version, {
        path: ['from_version'],
        message: 'from_version must be <= to_version; pass the older version as from_version.',
      })
      .parse(args);
    const result = await ctx.deps.artifacts.diff(
      ctx.actor,
      slugFrom(input.artifact),
      input.from_version,
      input.to_version,
    );
    let files = result.files;
    if (input.file !== undefined) {
      const pathCheck = validateBundlePath(input.file);
      if (!pathCheck.ok) {
        throw new ServiceError(400, 'invalid_request', pathCheck.message, {
          path: input.file,
          reason: pathCheck.code,
        });
      }
      files = files.filter((entry) => entry.file === input.file);
      if (files.length === 0) {
        throw new ServiceError(
          400,
          'invalid_request',
          `"${input.file}" is not part of this diff. Files: ${result.files.map((entry) => entry.file).join(', ') || 'none'}.`,
          { available_files: result.files.map((entry) => entry.file) },
        );
      }
    }
    const summary = summarizeDiff(files);
    if (input.summary === true) {
      return diffResult({
        from: result.from.version,
        to: result.to.version,
        summary: true,
        files: summary.files,
        additions: summary.additions,
        deletions: summary.deletions,
        file_count: files.length,
        unchanged_count: files.filter((entry) => entry.status === 'unchanged').length,
        note: 'The unified hunk text was omitted; call curio_diff without "summary" (optionally with "file") for the full patch.',
      });
    }
    return diffResult({
      from: result.from.version,
      to: result.to.version,
      unified: input.file === undefined ? result.unified : files.map((entry) => entry.patch).join(''),
      files,
      additions: summary.additions,
      deletions: summary.deletions,
    });
  },

  async curio_list(ctx, args) {
    const input = z
      .object({
        scope: z
          .enum(['mine', 'shared', 'public', 'session', 'folder', 'templates'])
          .default('mine'),
        query: z.string().optional(),
        type: z.string().optional(),
        folder_id: z.string().optional(),
        tag: z.string().optional(),
        /** M27: category filter when scope is "templates". */
        category: z.string().optional(),
        starred: z.boolean().optional(),
        limit: z.number().int().min(1).max(100).optional(),
        cursor: z.string().optional(),
      })
      .parse(args);
    const normalizedType = normalizeArtifactTypeArgument(input.type, ['type']);
    // Modern (2026-07-28) requests carry no MCP session, so `session` has nothing to list.
    // The scope enum and schema stay unchanged for the legacy era.
    if (input.scope === 'session' && ctx.modern === true) {
      throw new ServiceError(
        400,
        'invalid_request',
        'Modern (2026-07-28) MCP requests have no session, so scope "session" cannot list anything. Use scope "mine", which is sorted by most recent.',
        { scope: 'session', suggested_scope: 'mine' },
      );
    }
    const result = await ctx.deps.artifacts.list(ctx.actor, {
      scope: input.scope,
      query: input.query,
      type: normalizedType,
      limit: input.limit ?? 20,
      cursor: input.cursor,
      folder_id: input.folder_id,
      tag: input.tag,
      ...(input.category ? { category: input.category } : {}),
      starred: input.starred,
    } as never);
    const payload = {
      artifacts: result.items.map((item) => ({
        slug: item.slug,
        title: item.title,
        type: item.type,
        current_version: item.currentVersion,
        updated_at: item.updatedAt,
        role: item.role,
        folder_id: item.folderId,
        tags: item.tags ?? [],
        starred: item.starred ?? false,
        url: `${ctx.deps.config.baseUrl}/a/${item.slug}`,
      })),
      next_cursor: result.nextCursor,
    };
    return result.items.length > 0
      ? ok(withUntrustedNotice(payload, [ARTIFACT_METADATA_KIND], { includeKinds: true }))
      : ok(payload);
  },

  async curio_versions(ctx, args) {
    const input = z
      .object({
        artifact: z.string(),
        limit: z.number().int().min(1).max(ABSOLUTE_MAX_VERSIONS_PER_ARTIFACT).optional(),
      })
      .parse(args);
    const result = await ctx.deps.artifacts.versions(ctx.actor, slugFrom(input.artifact));
    const limit = input.limit ?? DEFAULT_VERSIONS_PAGE_LIMIT;
    const total = result.versions.length;
    const page = result.versions.slice(0, limit);
    const payload = {
      slug: result.artifact.slug,
      current_version: result.artifact.currentVersion,
      versions: page.map((version) => ({
        version: version.version,
        author_id: version.author_id,
        author_email: version.author_email,
        client: version.client,
        session_id: version.session_id,
        created_at: version.created_at,
        change_note: version.change_note,
        content_sha256: version.content_sha256,
        byte_size: version.byte_size,
      })),
      total_versions: total,
      more_available: total > page.length,
      ...(total > page.length
        ? {
            hint: `Showing the ${page.length} most recent of ${total} retained versions. Pass limit (up to ${ABSOLUTE_MAX_VERSIONS_PER_ARTIFACT}) to list more.`,
          }
        : {}),
    };
    return page.length > 0
      ? ok(withUntrustedNotice(payload, ['version_notes'], { includeKinds: true }))
      : ok(payload);
  },

  async curio_whoami(ctx) {
    const policy = await ctx.deps.policy.get();
    await recordMcpCheck(ctx.deps.repo, ctx.actor);
    return ok({
      user: { id: ctx.actor.userId, email: ctx.actor.email },
      token: { id: ctx.actor.tokenId, name: ctx.actor.tokenName, scopes: ctx.actor.scopes },
      client: ctx.clientName,
      server_url: ctx.deps.config.baseUrl,
      mcp_endpoint: `${ctx.deps.config.baseUrl}/mcp`,
      capabilities_enabled: {
        downloads: policy.CAP_DOWNLOADS,
        storage: policy.CAP_STORAGE,
        'ai.complete': policy.CAP_AI_COMPLETE,
        connectors: policy.CAP_CONNECTORS,
      },
      public_links: policy.POLICY_PUBLIC_LINKS,
      limits: {
        max_content_bytes: policy.MAX_CONTENT_BYTES,
        max_rendered_bytes: policy.MAX_RENDERED_BYTES,
        max_bundle_files: policy.MAX_BUNDLE_FILES,
      },
      vendored_libraries: VENDORED_LIBRARIES,
      tools_visible: visibleToolNames(ctx.actor, {
        inspectionEnabled: ctx.deps.config.INSPECTION_ENABLED === true,
      }),
    });
  },
};
