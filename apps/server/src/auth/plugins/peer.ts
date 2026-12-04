/**
 * Network peer helpers for identity plugins (AUTH-6).
 *
 * Plain identity headers are only trustworthy when the TCP peer is known: a loopback
 * socket, an operator-listed CIDR, or a Tailscale node carrying an allowed tag.
 */

export interface PeerInfo {
  /** Socket peer address (never `X-Forwarded-For`). */
  address: string | null;
  port: number | null;
}

export const NULL_PEER: PeerInfo = { address: null, port: null };

interface ParsedIp {
  family: 4 | 6;
  bytes: Uint8Array;
}

function parseIp(input: string): ParsedIp | null {
  let value = input.trim().toLowerCase();
  if (value.startsWith('[') && value.endsWith(']')) value = value.slice(1, -1);
  const zone = value.indexOf('%');
  if (zone !== -1) value = value.slice(0, zone);

  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(value)) {
    const parts = value.split('.').map(Number);
    if (parts.some((part) => part > 255)) return null;
    return { family: 4, bytes: new Uint8Array(parts) };
  }

  // IPv4-mapped IPv6 (`::ffff:127.0.0.1`) is reported by dual-stack listeners.
  const mapped = value.match(/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/);
  if (mapped?.[1]) return parseIp(mapped[1]);
  const mappedHex = value.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (mappedHex?.[1] && mappedHex[2]) {
    const hi = parseInt(mappedHex[1], 16);
    const lo = parseInt(mappedHex[2], 16);
    return { family: 4, bytes: new Uint8Array([hi >> 8, hi & 0xff, lo >> 8, lo & 0xff]) };
  }

  if (!value.includes(':')) return null;
  const [head, tail] = value.split('::') as [string, string | undefined];
  const headParts = head.length > 0 ? head.split(':') : [];
  const tailParts = tail !== undefined && tail.length > 0 ? tail.split(':') : [];
  const groups: string[] = [...headParts];
  if (tail !== undefined) {
    const missing = 8 - headParts.length - tailParts.length;
    if (missing < 0) return null;
    for (let i = 0; i < missing; i++) groups.push('0');
    groups.push(...tailParts);
  }
  if (groups.length !== 8) return null;
  const bytes = new Uint8Array(16);
  for (let i = 0; i < 8; i++) {
    const group = groups[i] ?? '';
    if (!/^[0-9a-f]{1,4}$/.test(group)) return null;
    const word = parseInt(group, 16);
    bytes[i * 2] = (word >> 8) & 0xff;
    bytes[i * 2 + 1] = word & 0xff;
  }
  return { family: 6, bytes };
}

/** Loopback means 127.0.0.0/8, ::1, or a Unix domain socket (`null` address). */
export function isLoopbackAddress(address: string | null | undefined): boolean {
  if (!address) return false;
  const parsed = parseIp(address);
  if (!parsed) return false;
  if (parsed.family === 4) return parsed.bytes[0] === 127;
  const b = parsed.bytes;
  const isV6Loopback = b.every((byte, index) => (index === 15 ? byte === 1 : byte === 0));
  return isV6Loopback;
}

/** Whether `address` falls inside a single CIDR block (or equals a bare address). */
export function ipInCidr(address: string, cidr: string): boolean {
  const parsed = parseIp(address);
  if (!parsed) return false;
  const [networkRaw, prefixRaw] = cidr.trim().split('/') as [string, string | undefined];
  const network = parseIp(networkRaw);
  if (!network || network.family !== parsed.family) return false;
  const maxBits = parsed.family === 4 ? 32 : 128;
  const prefix = prefixRaw === undefined ? maxBits : Number(prefixRaw);
  if (!Number.isInteger(prefix) || prefix < 0 || prefix > maxBits) return false;
  const fullBytes = Math.floor(prefix / 8);
  const remainder = prefix % 8;
  for (let i = 0; i < fullBytes; i++) {
    if (parsed.bytes[i] !== network.bytes[i]) return false;
  }
  if (remainder === 0) return true;
  const mask = (0xff << (8 - remainder)) & 0xff;
  return ((parsed.bytes[fullBytes] ?? 0) & mask) === ((network.bytes[fullBytes] ?? 0) & mask);
}

/** True when the socket peer matches any configured CIDR (`TRUSTED_PROXY_CIDRS`). */
export function isTrustedPeer(address: string | null | undefined, cidrs: readonly string[]): boolean {
  if (!address || cidrs.length === 0) return false;
  return cidrs.some((cidr) => ipInCidr(address, cidr));
}

/** Parse `ip:port` / `[v6]:port` into the `addr` query value Tailscale WhoIs expects. */
export function hostPort(address: string, port: number | null): string {
  const host = address.includes(':') ? `[${address}]` : address;
  return port === null ? host : `${host}:${port}`;
}
