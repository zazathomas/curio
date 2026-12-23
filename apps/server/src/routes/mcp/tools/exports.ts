/**
 * Export tool. Binary output travels as an embedded MCP resource; responses larger than the
 * 8 MiB MCP cap fail with an actionable pointer to the authenticated REST export endpoint.
 */

import { z } from 'zod';
import { pdfExportOptionsSchema } from '@curio/shared';
import { ServiceError } from '../../../services/errors.js';
import { failure, takeIdempotencyKey } from '../results.js';
import { slugFrom } from '../uri.js';
import type { McpToolName, ToolHandler } from '../contracts.js';

const MAX_MCP_EXPORT_BYTES = 8 * 1024 * 1024;

export const exportHandlers: Partial<Record<McpToolName, ToolHandler>> = {
  async curio_export(ctx, args) {
    const { idempotencyKey, rest } = takeIdempotencyKey(args);
    const input = z
      .object({
        artifact: z.string(),
        format: z.enum(['pdf', 'docx', 'pptx', 'xlsx', 'png', 'zip', 'html', 'raw']),
        version: z.number().int().positive().optional(),
        pdf: pdfExportOptionsSchema.optional(),
      })
      .parse(rest);
    const slug = slugFrom(input.artifact);
    const result = await ctx.deps.exports.exportArtifact(ctx.actor, slug, {
      format: input.format,
      ...(input.version === undefined ? {} : { version: input.version }),
      ...(input.pdf === undefined ? {} : { pdf: input.pdf }),
    }, idempotencyKey);
    if (result.body.byteLength > MAX_MCP_EXPORT_BYTES) {
      return failure(
        new ServiceError(
          413,
          'export_too_large',
          `The export is ${result.body.byteLength} bytes; MCP responses cap at 8 MiB. Use POST /api/v1/artifacts/${slug}/export with a token that has curio:export.`,
          { bytes: result.body.byteLength, limit: MAX_MCP_EXPORT_BYTES, endpoint: `/api/v1/artifacts/${slug}/export` },
        ),
      );
    }
    const metadata = {
      slug,
      filename: result.filename,
      mime: result.contentType,
      bytes: result.body.byteLength,
      format: result.format,
      version: result.version,
      url: `/api/v1/artifacts/${slug}/export`,
      // Some hosts show the model only structuredContent. Unlike a screenshot, base64 file bytes
      // are useless to a model, so the metadata stays and says how to get the file instead.
      delivery_note: `The file is attached to this result as an MCP resource. If your host did not save or show it, POST {"format":"${result.format}","version":${result.version}} to ${ctx.deps.config.baseUrl}/api/v1/artifacts/${slug}/export with a curio:export token, or export it from the artifact page.`,
    };
    const base64 = Buffer.from(result.body).toString('base64');
    return {
      content: [
        { type: 'text', text: JSON.stringify(metadata) },
        {
          type: 'resource',
          // SAFETY: the MCP CallToolResult resource content accepts a base64 `blob`
          // alongside `uri` and `mimeType`; the SDK's inline union only narrows text.
          resource: {
            uri: `curio://${slug}/export/${result.format}`,
            mimeType: result.contentType,
            blob: base64,
          },
        } as never,
      ],
      structuredContent: metadata,
    };
  },
};
