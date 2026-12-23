/**
 * Opt-in visual inspection tool (`curio_inspect`).
 *
 * Input is validated with the same strict shared request schema as REST and the inspection
 * service. The result carries native MCP image blocks (bounded by the shared 4 MiB contract),
 * each preceded by a binding label naming the exact source, viewport, theme and step, plus
 * untrusted diagnostic fences. No base64 image bytes are duplicated into structuredContent.
 */

import {
  INSPECTABLE_MIME_TYPES,
  inspectCombinedResultSchema,
  inspectRequestSchema,
  resolveInspectViewport,
  type InspectCapture,
  type InspectCombinedResult,
  type InspectRequest,
  type InspectResult,
  type InspectSummary,
} from '@curio/shared';
import { ServiceError } from '../../../services/errors.js';
import { slugFrom } from '../uri.js';
import {
  fenceUntrustedJson,
  normalizeArtifactTypeArgument,
  withUntrustedNotice,
} from '../results.js';
import type { McpContentBlock, McpToolName, McpToolResult, ToolHandler } from '../contracts.js';

/** Hard ceiling for one MCP inspection response (well below the 12 MiB JSON-RPC body cap). */
export const MAX_MCP_INSPECT_RESPONSE_BYTES = 10 * 1024 * 1024;

function captureMetadata(capture: InspectCapture): Record<string, unknown> {
  return {
    id: capture.id,
    kind: capture.kind,
    mime: capture.mime,
    byte_length: capture.byte_length,
    width: capture.width,
    height: capture.height,
    geometry: capture.geometry,
    viewport: capture.viewport,
    theme: capture.theme,
    ...(capture.slide !== undefined ? { slide: capture.slide } : {}),
    ...(capture.step_index !== undefined ? { step_index: capture.step_index } : {}),
  };
}

function sourceLabel(result: InspectResult): string {
  const p = result.summary;
  if (p.source_kind === 'artifact') return `artifact:${p.artifact ?? 'unknown'}@v${p.version ?? '?'}`;
  if (p.source_kind === 'proposal') return `proposal:${p.artifact ?? 'unknown'}/${p.proposal_id ?? '?'}@${p.proposal_side ?? '?'}`;
  return `draft:${p.content_sha256.slice(0, 16)}`;
}

function resultMetadata(result: InspectResult): Record<string, unknown> {
  const base: Record<string, unknown> = {
    status: result.status,
    job_id: result.job_id,
    elapsed_ms: result.elapsed_ms,
    visual_judgment: result.visual_judgment,
    summary: result.summary as InspectSummary,
  };
  if (result.provenance !== undefined) base.provenance = result.provenance;
  if (result.status === 'ok') {
    base.comparison = result.comparison ?? null;
    base.capture_count = result.captures.length;
  } else {
    base.error = result.error;
  }
  return base;
}

function sanitizeResult(result: InspectResult): Record<string, unknown> {
  const base = resultMetadata(result);
  if (result.status === 'ok') {
    return {
      ...base,
      captures: result.captures.map(captureMetadata),
      diagnostics: result.diagnostics,
    };
  }
  return base;
}

function imageLabel(result: InspectResult, capture: InspectCapture, index: number): Record<string, unknown> {
  const summary = result.summary;
  return {
    type: 'inspection_image',
    label: `${sourceLabel(result)} viewport=${summary.viewport_kind}:${summary.viewport_width}x${summary.viewport_height}@${summary.device_scale_factor} theme=${summary.theme} step=${capture.step_index ?? 'initial'} capture=${capture.id}#${index}`,
    source_kind: summary.source_kind,
    artifact: summary.artifact,
    version: summary.version,
    proposal_id: summary.proposal_id,
    proposal_side: summary.proposal_side,
    base_version: summary.base_version,
    content_sha256: summary.content_sha256,
    compare_version: summary.compare_version,
    compare_content_sha256: summary.compare_content_sha256,
    job_id: result.job_id,
    id: capture.id,
    kind: capture.kind,
    capture_id: capture.id,
    capture_kind: capture.kind,
    viewport: capture.viewport,
    viewport_kind: summary.viewport_kind,
    viewport_width: summary.viewport_width,
    viewport_height: summary.viewport_height,
    device_scale_factor: summary.device_scale_factor,
    theme: capture.theme,
    ...(capture.slide !== undefined ? { slide: capture.slide } : {}),
    ...(capture.step_index !== undefined ? { step_index: capture.step_index } : {}),
    mime: capture.mime,
    byte_length: capture.byte_length,
    width: capture.width,
    height: capture.height,
    geometry: capture.geometry,
  };
}

export function formatInspectResult(result: InspectCombinedResult, id: string | number): McpToolResult {
  const content: McpContentBlock[] = [];
  const meta = {
    type: 'inspection_result',
    status: result.status,
    elapsed_ms: result.elapsed_ms,
    deadline_ms: result.deadline_ms,
    capture_count: result.capture_count,
    capture_bytes: result.capture_bytes,
    visual_judgment: result.visual_judgment,
    results: result.results.map(sanitizedSummaryForMeta),
  };
  content.push({ type: 'text', text: JSON.stringify(meta) });

  let imageIndex = 0;
  for (const child of result.results) {
    if (child.status === 'ok') {
      for (const capture of child.captures) {
        content.push({
          type: 'text',
          text: JSON.stringify(imageLabel(child, capture, imageIndex)),
        });
        content.push({ type: 'image', mimeType: capture.mime, data: capture.data_base64 });
        imageIndex += 1;
      }
      content.push({
        type: 'text',
        text: fenceUntrustedJson('inspection', {
          job_id: child.job_id,
          source: child.provenance,
          diagnostics: child.diagnostics,
        }),
      });
    } else {
      content.push({
        type: 'text',
        text: fenceUntrustedJson('inspection_error', {
          job_id: child.job_id,
          source: child.provenance ?? null,
          error: child.error,
        }),
      });
    }
  }

  const structuredFields: Record<string, unknown> = {
    status: result.status,
    elapsed_ms: result.elapsed_ms,
    deadline_ms: result.deadline_ms,
    capture_count: result.capture_count,
    capture_bytes: result.capture_bytes,
    visual_judgment: result.visual_judgment,
    results: result.results.map(sanitizeResult),
  };
  const untrustedKinds =
    result.status === 'ok'
      ? ['inspection_diagnostics']
      : ['inspection_diagnostics', 'inspection_error'];
  // Claude Code drops text blocks whenever structuredContent exists, and some hosts drop image
  // blocks too. Whenever the result carries media, omit structuredContent so every host
  // receives the text labels, untrusted fences and native blocks.
  const hasMedia = content.some((block) => block.type !== 'text');
  const envelope: { content: McpContentBlock[]; structuredContent?: Record<string, unknown> } = { content };
  if (!hasMedia) {
    envelope.structuredContent = withUntrustedNotice(structuredFields, untrustedKinds, {
      includeKinds: true,
    });
  }
  // Bound the actual wire envelope before handing it to the transport.
  const observed = Buffer.byteLength(JSON.stringify({ jsonrpc: '2.0', id, result: envelope }));
  if (observed > MAX_MCP_INSPECT_RESPONSE_BYTES) {
    throw new ServiceError(
      413,
      'inspection_result_too_large',
      `The inspection result is ${observed} bytes, exceeding the MCP response limit of ${MAX_MCP_INSPECT_RESPONSE_BYTES} bytes. Request fewer viewports, steps or captures.`,
      { limit_bytes: MAX_MCP_INSPECT_RESPONSE_BYTES, observed_bytes: observed },
    );
  }
  return envelope;
}

function sanitizedSummaryForMeta(result: InspectResult): Record<string, unknown> {
  const base: Record<string, unknown> = {
    status: result.status,
    job_id: result.job_id,
    elapsed_ms: result.elapsed_ms,
    visual_judgment: result.visual_judgment,
    summary: result.summary,
  };
  if (result.provenance !== undefined) base.provenance = result.provenance;
  if (result.status === 'ok') {
    base.comparison = result.comparison ?? null;
    base.capture_count = result.captures.length;
  } else {
    base.error = { code: result.error.code };
  }
  return base;
}

function assertResultBinding(request: InspectRequest, result: InspectCombinedResult): void {
  const reject = (): never => {
    throw new ServiceError(
      502,
      'inspection_result_invalid',
      'The inspection result does not match the requested source, viewport, theme, slide or interaction steps.',
      { reason: 'invalid_payload' },
    );
  };
  if (result.results.length !== request.viewports.length) reject();
  result.results.forEach((child, index) => {
    const viewport = resolveInspectViewport(request.viewports[index]!);
    const summary = child.summary;
    if (
      summary.viewport_kind !== viewport.kind ||
      summary.viewport_width !== viewport.width ||
      summary.viewport_height !== viewport.height ||
      summary.device_scale_factor !== viewport.device_scale_factor ||
      summary.theme !== request.theme ||
      summary.slide !== request.slide ||
      summary.step_count !== request.steps.length
    ) {
      reject();
    }
    const source = request.source;
    if (source.kind === 'artifact') {
      if (summary.source_kind !== 'artifact' || summary.artifact !== source.artifact) reject();
      if (source.version !== undefined && summary.version !== source.version) reject();
    } else if (source.kind === 'proposal') {
      if (
        summary.source_kind !== 'proposal' ||
        summary.artifact !== source.artifact ||
        summary.proposal_id !== source.proposal_id ||
        summary.proposal_side !== (source.side ?? 'staged')
      ) {
        reject();
      }
    } else if (summary.source_kind !== 'draft') {
      reject();
    }
    if ((summary.compare_version ?? undefined) !== request.compare_version) reject();
    if (child.provenance !== undefined) {
      const p = child.provenance;
      if (p.source_kind !== summary.source_kind || p.content_sha256 !== summary.content_sha256) reject();
      if (source.kind !== 'draft' && p.artifact !== source.artifact) reject();
      if (source.kind === 'proposal') {
        if (p.proposal_id !== source.proposal_id || p.proposal_side !== (source.side ?? 'staged')) reject();
      }
      if (source.kind === 'artifact' && source.version !== undefined && p.version !== source.version) reject();
      if ((p.compare_version ?? undefined) !== request.compare_version) reject();
    }
    if (child.status === 'ok') {
      for (const capture of child.captures) {
        const resolved = resolveInspectViewport(capture.viewport);
        if (
          resolved.kind !== viewport.kind ||
          resolved.width !== viewport.width ||
          resolved.height !== viewport.height ||
          resolved.device_scale_factor !== viewport.device_scale_factor ||
          capture.theme !== request.theme ||
          capture.slide !== request.slide
        ) {
          reject();
        }
      }
    }
  });
}

export const inspectionHandlers: Partial<Record<McpToolName, ToolHandler>> = {
  async curio_inspect(ctx, args) {
    const source = args.source;
    if (source && typeof source === 'object' && !Array.isArray(source)) {
      const record = source as Record<string, unknown>;
      if ('artifact' in record && typeof record.artifact === 'string') {
        try {
          args = { ...args, source: { ...record, artifact: slugFrom(record.artifact) } };
        } catch {
          throw new ServiceError(400, 'validation_error', 'Invalid artifact reference.');
        }
      }
      if (record.kind === 'draft' && typeof record.type === 'string') {
        // MCP accepts short draft type names; REST and the shared schema stay canonical.
        const type = normalizeArtifactTypeArgument(record.type, ['source', 'type'], INSPECTABLE_MIME_TYPES);
        args = { ...args, source: { ...record, type } };
      }
    }
    const parsed = inspectRequestSchema.safeParse(args);
    if (!parsed.success) {
      // Never serialize Zod's union trees, unknown keys or entire invalid file paths. These
      // bounds keep even escaped control characters in both MCP representations below 8 KiB.
      const issue = parsed.error.issues[0];
      const path = issue?.path.join('.').slice(0, 96) ?? '';
      const message = issue?.message.slice(0, 240) || 'Invalid inspection request.';
      throw new ServiceError(400, 'validation_error', message, { path });
    }
    const request = parsed.data;
    const raw = await ctx.deps.inspection.inspect(ctx.actor, request);
    const result = inspectCombinedResultSchema.parse(raw);
    assertResultBinding(request, result);
    // Multimodal image blocks are valid MCP CallToolResult content alongside text blocks.
    return formatInspectResult(result, ctx.requestId);
  },
};
