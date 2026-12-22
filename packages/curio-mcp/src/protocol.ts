/**
 * Era classification and 2026-07-28 header helpers for the stdio connector.
 *
 * The connector stays a message-level proxy: these helpers only read the host's own message
 * and derive the per-request Streamable HTTP headers the spec requires. No runtime dependency
 * is added (Node 18 globals only).
 */

export interface ProtocolMessageLike {
  method?: string;
  params?: Record<string, unknown>;
  id?: string | number | null;
}

/** `_meta` keys of the 2026-07-28 per-request envelope. */
export const PROTOCOL_VERSION_META_KEY = 'io.modelcontextprotocol/protocolVersion';
export const CLIENT_INFO_META_KEY = 'io.modelcontextprotocol/clientInfo';
export const CLIENT_CAPABILITIES_META_KEY = 'io.modelcontextprotocol/clientCapabilities';
export const MODERN_PROTOCOL_VERSION = '2026-07-28';

const BASE64_SENTINEL_PREFIX = '=?base64?';
const BASE64_SENTINEL_SUFFIX = '?=';

/**
 * Methods whose body value the `Mcp-Name` header mirrors (SEP-2243 core rows plus the
 * SEP-2663 `tasks/*` and SEP-3415 `events/*` routing rows the server's SDK also accepts).
 */
const MCP_NAME_SOURCE: Record<string, string> = {
  'tools/call': 'name',
  'prompts/get': 'name',
  'resources/read': 'uri',
  'tasks/get': 'taskId',
  'tasks/update': 'taskId',
  'tasks/cancel': 'taskId',
  'events/poll': 'name',
  'events/stream': 'name',
  'events/subscribe': 'name',
  'events/unsubscribe': 'name',
};

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * A message is modern when `params._meta` carries the reserved protocol-version key.
 * Presence is the era claim, exactly like the server SDK's envelope predicate; envelope
 * shape validation stays the server's job.
 */
export function isModernMessage(message: ProtocolMessageLike): boolean {
  const meta = message.params?._meta;
  return isRecord(meta) && PROTOCOL_VERSION_META_KEY in meta;
}

/** Protocol-version envelope string, or null when the claim is present but not a string. */
export function modernProtocolVersionClaim(message: ProtocolMessageLike): string | null {
  const meta = message.params?._meta;
  if (!isRecord(meta)) return null;
  const value = meta[PROTOCOL_VERSION_META_KEY];
  return typeof value === 'string' ? value : null;
}

/** Envelope `clientInfo.name`, capped at 64 chars like Curio's client-name limit. */
export function envelopeClientName(message: ProtocolMessageLike): string | null {
  const meta = message.params?._meta;
  if (!isRecord(meta)) return null;
  const info = meta[CLIENT_INFO_META_KEY];
  if (!isRecord(info) || typeof info.name !== 'string' || info.name.length === 0) return null;
  return info.name.slice(0, 64);
}

/**
 * Whether `value` is safe as a plain HTTP field value (RFC 9110: visible ASCII, space, HTAB)
 * without leading or trailing whitespace (HTTP field parsing strips OWS). CR, LF, NUL, other
 * control characters and non-ASCII are refused so host input can never inject a header.
 */
export function isSafeHeaderValue(value: string): boolean {
  if (value.length === 0) return false;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code === 9 || (code >= 32 && code <= 126)) continue;
    return false;
  }
  return value.trim() === value;
}

/**
 * True when a value cannot be carried as a plain ASCII header value: empty, non-ASCII or
 * control bytes, leading/trailing whitespace, or already matching the Base64 sentinel.
 */
export function needsBase64HeaderEncoding(value: string): boolean {
  if (value.length === 0) return true;
  if (value.startsWith(BASE64_SENTINEL_PREFIX) && value.endsWith(BASE64_SENTINEL_SUFFIX)) return true;
  if (value.trim() !== value) return true;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.codePointAt(index);
    if (code === undefined) break;
    if (code === 9 || (code >= 32 && code <= 126)) continue;
    return true;
  }
  return false;
}

/** Encode an `Mcp-Name` value per the spec's Base64 sentinel format when plain ASCII is unsafe. */
export function encodeMcpHeaderValue(value: string): string {
  if (!needsBase64HeaderEncoding(value)) return value;
  const bytes = new TextEncoder().encode(value);
  let binary = '';
  for (const byte of bytes) binary += String.fromCodePoint(byte);
  return `${BASE64_SENTINEL_PREFIX}${btoa(binary)}${BASE64_SENTINEL_SUFFIX}`;
}

/** Body field mirrored into `Mcp-Name` for `method`, or undefined when none applies. */
export function mcpNameField(method: string): string | undefined {
  return Object.hasOwn(MCP_NAME_SOURCE, method) ? MCP_NAME_SOURCE[method] : undefined;
}

/** String value of the `Mcp-Name` source field, or undefined when absent/non-string. */
export function mcpNameValue(
  method: string,
  params: Record<string, unknown> | undefined,
): string | undefined {
  const field = mcpNameField(method);
  if (field === undefined || !isRecord(params)) return undefined;
  const value = params[field];
  return typeof value === 'string' ? value : undefined;
}
