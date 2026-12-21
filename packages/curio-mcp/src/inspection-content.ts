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
  // Bound before copying/stripping whitespace: an oversized payload must never be copied
  // on a text-only path. A base64 payload with no whitespace over the cap is oversized;
  // whitespace-only padding beyond the cap is rejected too.
  if (data.length > MAX_INSPECTION_IMAGE_BASE64_CHARS + 1_024) return null;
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
  if (data.length > MAX_INSPECTION_IMAGE_BASE64_CHARS + 1_024) return OVERSIZED_IMAGE_NOTICE;
  const bytes = inspectImageBlockBytes(block);
  if (bytes === null) return MALFORMED_IMAGE_NOTICE;
  if (bytes > MAX_INSPECTION_IMAGE_BYTES) return OVERSIZED_IMAGE_NOTICE;
  return TEXT_ONLY_VISUAL_NOTICE;
}

/** UTF-8-safe prefix at most `maxBytes` without splitting a code point or emitting U+FFFD. */
function sliceUtf8(value: string, maxBytes: number): string {
  if (maxBytes <= 0 || !value) return '';
  const total = Buffer.byteLength(value, 'utf8');
  if (total <= maxBytes) return value;
  const bytes = Buffer.from(value, 'utf8');
  let end = Math.min(maxBytes, bytes.length);
  // If the cut lands on a continuation byte, back up to the start of that code point.
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end -= 1;
  return bytes.subarray(0, end).toString('utf8');
}

/** Bound on image disclosures emitted by a text-only extraction (contract captures <= 4). */
const MAX_TEXT_IMAGE_NOTICES = 16;

/**
 * Extract assistant/tool content for a text-only path, preserving block order. Text blocks
 * are kept verbatim (bounded); image blocks become an explicit unavailable disclosure.
 * Notice bytes are reserved before text so long leading text can never suppress the
 * disclosure, and all clipping is UTF-8 safe. No base64 image data is ever copied.
 */
export function extractTextFromContent(content: unknown, maxBytes = DEFAULT_MAX_TEXT_BYTES): string {
  if (maxBytes <= 0) return '';
  if (typeof content === 'string') return sliceUtf8(content, maxBytes);
  if (!Array.isArray(content)) return '';

  const notices: string[] = [];
  for (const item of content) {
    const rec = asRecord(item);
    if (!rec || rec.type !== 'image') continue;
    if (notices.length < MAX_TEXT_IMAGE_NOTICES) notices.push(textOnlyImageNotice(rec));
  }
  if (notices.length === 0) {
    let text = '';
    for (const item of content) {
      const rec = asRecord(item);
      if (!rec || rec.type !== 'text' || typeof rec.text !== 'string') continue;
      const remaining = maxBytes - Buffer.byteLength(text, 'utf8');
      if (remaining <= 0) break;
      text += sliceUtf8(rec.text, remaining);
    }
    return text;
  }

  // Reserve bytes for as many notices as fit; always keep at least one disclosure when an
  // image exists (even if maxBytes is smaller than the full notice).
  const usable: string[] = [];
  let reserved = 0;
  for (const notice of notices) {
    const need = Buffer.byteLength(notice, 'utf8') + 2;
    if (reserved + need > maxBytes) {
      if (usable.length === 0) {
        usable.push(notice);
        reserved = Math.min(maxBytes, need);
      }
      break;
    }
    usable.push(notice);
    reserved += need;
  }

  let out = '';
  let remainingReserved = reserved;
  let imageSeen = 0;
  const used = (): number => Buffer.byteLength(out, 'utf8');
  const appendUpTo = (chunk: string, limit: number): void => {
    const allowed = Math.max(0, limit - used());
    if (allowed <= 0 || !chunk) return;
    out += sliceUtf8(chunk, allowed);
  };

  for (const item of content) {
    const rec = asRecord(item);
    if (!rec) continue;
    if (rec.type === 'text' && typeof rec.text === 'string') {
      appendUpTo(rec.text, maxBytes - remainingReserved);
      continue;
    }
    if (rec.type !== 'image') continue;
    const index = imageSeen;
    imageSeen += 1;
    if (index >= usable.length) continue;
    const notice = usable[index]!;
    const reservedForThis = Buffer.byteLength(notice, 'utf8') + 2;
    remainingReserved = Math.max(0, remainingReserved - reservedForThis);
    const limit = maxBytes - remainingReserved;
    if (out && !out.endsWith('\n')) appendUpTo('\n', limit);
    appendUpTo(notice, limit);
    if (used() < limit) out += '\n';
  }
  return out;
}

/** True when MCP content carries any image block, regardless of validity/size. */
export function hasImageContent(content: unknown): boolean {
  return Array.isArray(content) && content.some((item) => isImageBlock(item));
}
