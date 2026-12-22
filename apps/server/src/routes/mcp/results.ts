/**
 * MCP result shaping: success envelopes, untrusted-data fencing, byte-bounded reads,
 * confirmation payloads, argument helpers and actionable error translation (AI-7, ST-6).
 */

import { z } from 'zod';
import { SERVER_INFO_META_KEY } from '@modelcontextprotocol/server';
import { idempotencyKeySchema } from '@curio/shared';
import type { ArtifactView } from '../../services/artifacts.js';
import { ServiceError } from '../../services/errors.js';
import {
  MAX_BOUNDED_RESPONSE_BYTES,
  boundedReadPayload,
  boundedReadTextMeta,
  projectBoundedRead,
  type BoundedReadParams,
} from '../../services/boundedReads.js';
import { MCP_SERVER_INFO, type McpTextToolResult } from './contracts.js';

export function ok(payload: Record<string, unknown>): McpTextToolResult {
  return {
    content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
    structuredContent: payload,
  };
}

/**
 * Optional `idempotency_key` tool argument, validated with the same bounded schema REST's
 * `Idempotency-Key` header uses. Omitted keeps the unkeyed behavior; a malformed value fails
 * before the tool runs, so no mutation or replay record is written.
 */
export function takeIdempotencyKey(args: Record<string, unknown>): {
  idempotencyKey: string | undefined;
  rest: Record<string, unknown>;
} {
  const { idempotency_key: raw, ...rest } = args;
  return {
    idempotencyKey: raw === undefined ? undefined : idempotencyKeySchema.parse(raw),
    rest,
  };
}

/**
 * Prompt-injection fencing (ST-6, CO-4): user-entered data returned to an agent is wrapped
 * in explicit untrusted-content delimiters so the model can tell data from instructions.
 */
export function untrusted(kind: string, payload: unknown): McpTextToolResult {
  const structured: Record<string, unknown> =
    typeof payload === 'object' && payload !== null && !Array.isArray(payload)
      ? // SAFETY: the untrusted payload is always an object literal built in the route layer; the
        // spread only adds the `untrusted` marker.
        { ...(payload as Record<string, unknown>), untrusted: true }
      : { value: payload, untrusted: true };
  return {
    content: [{ type: 'text', text: fenceUntrustedJson(kind, payload) }],
    structuredContent: structured,
  };
}

/**
 * Serialize an untrusted payload inside `<untrusted_${kind}>` delimiters (MCP-1, SEC-11).
 *
 * Every `<` and `>` in the pretty-printed JSON is rewritten as the RFC 8259 `\u003c` /
 * `\u003e` string escape, which `JSON.parse` decodes back to the identical value. Angle
 * brackets can only ever occur inside JSON string literals, so the result stays valid JSON
 * while guaranteeing that no user-supplied value contains a literal `</untrusted_...>` tag
 * that would close the fence early and let the payload smuggle instructions past the model.
 * `kind` is reduced to `[a-z0-9_]+` so the tag itself is always a well-formed marker.
 */
export function fenceUntrustedJson(kind: string, payload: unknown): string {
  const safeKind = kind.toLowerCase().replace(/[^a-z0-9_]/g, '_');
  const safeJson = JSON.stringify(payload, null, 2).replace(/</g, '\\u003c').replace(/>/g, '\\u003e');
  return `<untrusted_${safeKind}>\n${safeJson}\n</untrusted_${safeKind}>`;
}

/**
 * Size the real envelope, including the request ID, JSON escaping in both representations and
 * the extra fields the 2026-07-28 wire codec adds (`resultType` and `_meta` serverInfo).
 */
export function boundedResult(
  view: ArtifactView,
  params: BoundedReadParams,
  id: string | number,
  meta?: Record<string, unknown>,
  modern = false,
): McpTextToolResult {
  let observed = 0;
  for (let divisor = 1; divisor <= 256; divisor *= 2) {
    const projection = projectBoundedRead(view, params, divisor);
    const payload = boundedReadPayload(view, projection);
    const textMeta = boundedReadTextMeta(payload);
    const blocks = [projection.text];
    if (view.connector_tools.length > 0) {
      blocks.push(fenceUntrustedJson('connector_tools', view.connector_tools));
      delete textMeta.connector_tools;
    }
    blocks.push(JSON.stringify(textMeta, null, 2));
    const result: McpTextToolResult = {
      content: [{ type: 'text', text: blocks.join('\n') }],
      structuredContent: payload,
      ...(meta ? { _meta: meta } : {}),
    };
    const wireResult = modern
      ? {
          ...result,
          resultType: 'complete',
          _meta: { ...(meta ?? {}), [SERVER_INFO_META_KEY]: MCP_SERVER_INFO },
        }
      : result;
    observed = Buffer.byteLength(JSON.stringify({ jsonrpc: '2.0', id, result: wireResult }));
    if (observed <= MAX_BOUNDED_RESPONSE_BYTES) return result;
  }
  throw new ServiceError(413, 'payload_too_large',
    `Even the smallest page is ${observed} bytes (limit ${MAX_BOUNDED_RESPONSE_BYTES}). Shorten the request ID or metadata.`,
    { limit: MAX_BOUNDED_RESPONSE_BYTES, observed });
}

/** HL-2 / RT-5: report a capability write that is waiting for human approval. */
export function pendingCapabilityPayload(result: {
  pending_confirmation?: true;
  confirmation_id?: string;
  confirmation_url?: string;
  code?: string;
  expires_at?: number;
}): Record<string, unknown> {
  if (!result.pending_confirmation) return {};
  return {
    status: 'pending_confirmation',
    confirmation_id: result.confirmation_id,
    confirmation_url: result.confirmation_url,
    code: result.code,
    expires_at: result.expires_at,
    message:
      'This artifact is shared with other people, so granting a new privileged capability needs human approval. Nothing was written yet; share the confirmation URL with the owner.',
  };
}

export function formatZodIssues(issues: readonly z.ZodIssue[]): string {
  const parts = issues.map((issue) => {
    const path = issue.path.join('.');
    return path ? `${path}: ${issue.message}` : issue.message;
  });
  return parts.join('; ') || 'Invalid tool arguments.';
}

export function failure(error: unknown): McpTextToolResult {
  if (error instanceof z.ZodError) {
    const details = {
      error: 'validation_error',
      message: formatZodIssues(error.issues),
      issues: error.issues,
    };
    return {
      isError: true,
      content: [{ type: 'text', text: JSON.stringify(details, null, 2) }],
      structuredContent: details,
    };
  }
  if (error instanceof ServiceError) {
    const details = { error: error.code, message: error.message, ...(error.details ?? {}) };
    return {
      isError: true,
      content: [{ type: 'text', text: JSON.stringify(details, null, 2) }],
      structuredContent: details,
    };
  }
  const message = error instanceof Error ? error.message : 'Unexpected error';
  return { isError: true, content: [{ type: 'text', text: JSON.stringify({ error: 'internal_error', message }) }] };
}
