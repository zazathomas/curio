/**
 * Opaque, URL-safe artifact slugs (CM-1). Example: `quiet-harbor-4f2a`.
 */

import { randomBytes } from 'node:crypto';

const ADJECTIVES = [
  'quiet',
  'bright',
  'amber',
  'brave',
  'calm',
  'clever',
  'crisp',
  'eager',
  'faint',
  'gentle',
  'golden',
  'happy',
  'hidden',
  'humble',
  'jazzy',
  'keen',
  'lively',
  'lucky',
  'mellow',
  'nimble',
  'noble',
  'polar',
  'quiet',
  'rapid',
  'silent',
  'solar',
  'steady',
  'sunny',
  'swift',
  'tidy',
  'vivid',
  'warm',
];

const NOUNS = [
  'harbor',
  'anchor',
  'beacon',
  'bridge',
  'canyon',
  'cedar',
  'comet',
  'delta',
  'ember',
  'forest',
  'garden',
  'glacier',
  'harbor',
  'island',
  'jungle',
  'kettle',
  'lagoon',
  'meadow',
  'nebula',
  'orbit',
  'pebble',
  'quartz',
  'ridge',
  'river',
  'summit',
  'tundra',
  'valley',
  'willow',
  'yacht',
  'zephyr',
];

function pick<T>(list: readonly T[]): T {
  const idx = randomBytes(2).readUInt16BE(0) % list.length;
  return list[idx] as T;
}

/** Generate an opaque slug with ~24 bits of randomness beyond the word pair. */
export function generateSlug(): string {
  const bytes = randomBytes(3);
  const suffix = bytes.toString('hex');
  return `${pick(ADJECTIVES)}-${pick(NOUNS)}-${suffix}`;
}

const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export function isValidSlug(slug: string): boolean {
  return typeof slug === 'string' && slug.length > 0 && slug.length <= 128 && SLUG_RE.test(slug);
}

/** Short human-readable confirmation code (HL-2), e.g. `K7F3-QP`. */
export function generateConfirmationCode(): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = randomBytes(6);
  let out = '';
  for (let i = 0; i < 6; i++) {
    out += alphabet[(bytes[i] as number) % alphabet.length];
    if (i === 2) out += '-';
  }
  return out;
}
