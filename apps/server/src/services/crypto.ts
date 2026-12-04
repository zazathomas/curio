/**
 * Token hashing and random material helpers. Plaintext tokens are never stored or logged:
 * only SHA-256 hashes at rest, with a short prefix kept for identification.
 */

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

export function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

export function hashToken(token: string): string {
  return sha256(token);
}

/** 32-byte CSPRNG token, base64url encoded (AUTH-1). */
export function randomToken(bytes = 32): string {
  return randomBytes(bytes).toString('base64url');
}

/** Hex token/prefix material (safe alphabet for `curio_<prefix>_<secret>` framing). */
export function randomHex(bytes = 4): string {
  return randomBytes(bytes).toString('hex');
}

export function safeEqualHex(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

export function uuid(): string {
  return crypto.randomUUID();
}

/** Constant-time-ish comparison for short codes (HL-2 confirmation codes). */
export function codesMatch(a: string, b: string): boolean {
  return a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
}
