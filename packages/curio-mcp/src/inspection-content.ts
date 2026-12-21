/**
 * Multimodal inspection content helpers for Curio clients.
 *
 * The stdio connector and Streamable HTTP transport are transparent: they forward
 * MCP `content` arrays verbatim, so native `text`/`image` blocks keep their order and
 * exact base64 bytes. Paths that cannot display images (human-readable text output,
 * supervised runner transcripts/comments) must never receive image bytes and must
 * say explicitly that visual verification is unavailable instead of implying a pass.
 */

/** Contract bound for the total decoded image payload of one inspection result (4 MiB). */
export const MAX_INSPECTION_IMAGE_BYTES = 4 * 1024 * 1024;
/** Base64 overhead for the contract bound (4 chars per 3 bytes, plus padding). */
export const MAX_INSPECTION_IMAGE_BASE64_CHARS = Math.ceil(MAX_INSPECTION_IMAGE_BYTES / 3) * 4;

export const TEXT_ONLY_VISUAL_NOTICE =
  '[Visual verification unavailable: this text-only path cannot display image content, so no visual pass can be claimed.]';

export const OVERSIZED_IMAGE_NOTICE =
  '[Visual verification unavailable: image content exceeded the inspection size limit and was omitted, so no visual pass can be claimed.]';

export const MALFORMED_IMAGE_NOTICE =
  '[Visual verification unavailable: malformed image content was omitted, so no visual pass can be claimed.]';

const DEFAULT_MAX_TEXT_BYTES = 512 * 1024;

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

/** Decoded byte estimate of a base64 image payload without allocating decoded memory. */
export function inspectImageBlockBytes(block: unknown): number | null {
  const rec = asRecord(block);
  if (!rec || rec.type !== 'image') return null;
  const data = asString(rec.data);
  if (data === undefined) return null;
  const trimmed = data.replace(/\s+/g, '');
  if (trimmed.length === 0) return 0;
  // Every valid base64 quartet encodes at most 3 bytes. Reject non-base64 data rather
  // than trying to decode attacker-controlled input on a text-only path.
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(trimmed) || trimmed.length % 4 !== 0) return null;
  const padding = trimmed.endsWith('==') ? 2 : trimmed.endsWith('=') ? 1 : 0;
  return (trimmed.length / 4) * 3 - padding;
}

export function isImageBlock(block: unknown): boolean {
  const rec = asRecord(block);
  return rec?.type === 'image';
}

/** MIME type of an image block (never its data), bounded for text diagnostics. */
export function imageBlockMimeType(block: unknown): string | null {
  const rec = asRecord(block);
  if (!rec || rec.type !== 'image') return null;
  const raw = asString(rec.mimeType) ?? asString(rec.mime_type) ?? '';
  const trimmed = raw.trim().toLowerCase();
  return /^image\/[a-z0-9.+-]{1,64}$/.test(trimmed) ? trimmed : null;
}

/**
 * Explicit text-only disclosure for one image block. The returned string never contains
 * image data, dimensions from untrusted input, or anything derived from base64 bytes.
 */
export function textOnlyImageNotice(block: unknown): string {
  const rec = asRecord(block);
  if (!rec || rec.type !== 'image') return TEXT_ONLY_VISUAL_NOTICE;
  const data = asString(rec.data);
  if (data === undefined) return MALFORMED_IMAGE_NOTICE;
  const bytes = inspectImageBlockBytes(block);
  if (bytes === null) return MALFORMED_IMAGE_NOTICE;
  if (bytes > MAX_INSPECTION_IMAGE_BYTES || data.replace(/\s+/g, '').length > MAX_INSPECTION_IMAGE_BASE64_CHARS) {
    return OVERSIZED_IMAGE_NOTICE;
  }
  return TEXT_ONLY_VISUAL_NOTICE;
}

function appendBounded(out: string, chunk: string, maxBytes: number): string {
  if (!chunk) return out;
  const current = Buffer.byteLength(out, 'utf8');
  if (current >= maxBytes) return out;
  const remaining = maxBytes - current;
  if (Buffer.byteLength(chunk, 'utf8') <= remaining) return out + chunk;
  return out + Buffer.from(chunk, 'utf8').subarray(0, remaining).toString('utf8');
}

/**
 * Extract assistant/tool content for a text-only path, preserving block order. Text blocks
 * are kept verbatim (bounded); image blocks become an explicit unavailable disclosure.
 * No base64 image data is ever copied into the result.
 */
export function extractTextFromContent(content: unknown, maxBytes = DEFAULT_MAX_TEXT_BYTES): string {
  if (typeof content === 'string') return appendBounded('', content, maxBytes);
  if (!Array.isArray(content)) return '';
  let out = '';
  let sawOversized = false;
  for (const item of content) {
    if (Buffer.byteLength(out, 'utf8') >= maxBytes) break;
    const rec = asRecord(item);
    if (!rec) continue;
    if (rec.type === 'text' && typeof rec.text === 'string') {
      out = appendBounded(out, rec.text, maxBytes);
      continue;
    }
    if (rec.type === 'image') {
      const notice = textOnlyImageNotice(rec);
      if (notice === OVERSIZED_IMAGE_NOTICE) sawOversized = true;
      if (out.length > 0 && !out.endsWith('\n')) out = appendBounded(out, '\n', maxBytes);
      out = appendBounded(out, notice, maxBytes);
      out = appendBounded(out, '\n', maxBytes);
    }
  }
  if (sawOversized && !out.includes(OVERSIZED_IMAGE_NOTICE)) {
    out = appendBounded(out, `\n${OVERSIZED_IMAGE_NOTICE}`, maxBytes);
  }
  return out;
}

/** True when MCP content carries any image block, regardless of validity/size. */
export function hasImageContent(content: unknown): boolean {
  return Array.isArray(content) && content.some((item) => isImageBlock(item));
}
