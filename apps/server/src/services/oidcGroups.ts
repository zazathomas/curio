/**
 * OIDC group claim matching and filtering (pure, no I/O).
 *
 * Operators configure an allowlist of glob or `/regex/[i]` patterns. Claim values are
 * matched against those patterns, then validated with the same strict group-name rules
 * as locally managed groups so OIDC cannot smuggle arbitrary strings into grant
 * principals.
 */

import { groupNameSchema } from '@curio/shared';

export const MAX_OIDC_GROUP_PATTERN_LENGTH = 256;
export const MAX_OIDC_GROUP_VALUE_LENGTH = 256;

const FORBIDDEN_CLAIM_SEGMENTS = new Set(['__proto__', 'constructor', 'prototype']);

export interface OidcGroupPattern {
  raw: string;
  kind: 'glob' | 'regex';
  matches(value: string): boolean;
}

function invalidPattern(raw: string, reason: string): Error {
  return new Error(`Invalid OIDC group pattern ${JSON.stringify(raw)}: ${reason}`);
}

/**
 * Split a comma/newline-separated pattern list without splitting inside `/.../`
 * regex literals (including commas in quantifiers like `{1,3}` and escaped `\/`).
 */
export function splitOidcGroupPatterns(raw: string): string[] {
  const result: string[] = [];
  let current = '';
  let inRegex = false;
  let escaped = false;
  let atPatternStart = true;

  const push = () => {
    const trimmed = current.trim();
    if (trimmed.length > 0) result.push(trimmed);
    current = '';
    atPatternStart = true;
  };

  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i] as string;
    if (inRegex) {
      current += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '/') {
        inRegex = false;
      }
      continue;
    }
    if (ch === ',' || ch === '\n' || ch === '\r') {
      push();
      continue;
    }
    current += ch;
    if (atPatternStart) {
      if (ch === '/') {
        inRegex = true;
        escaped = false;
        atPatternStart = false;
      } else if (ch.trim().length > 0) {
        atPatternStart = false;
      }
    }
  }
  push();
  return result;
}

function parseQuantifier(
  source: string,
  index: number,
): { end: number; unbounded: boolean; repeatable: boolean } | null {
  const ch = source[index];
  if (ch === '*' || ch === '+' || ch === '?') {
    let end = index + 1;
    if (source[end] === '?') end += 1;
    return { end, unbounded: ch === '*' || ch === '+', repeatable: ch === '*' || ch === '+' };
  }
  if (ch === '{') {
    const match = /^\{(\d+)(?:,(\d*))?\}/.exec(source.slice(index));
    if (!match) return null;
    let end = index + match[0].length;
    if (source[end] === '?') end += 1;
    const hasComma = match[2] !== undefined;
    const unbounded = hasComma && match[2] === '';
    let repeatable = true;
    if (!unbounded) {
      const upperBound = hasComma ? match[2] : match[1];
      repeatable = Number(upperBound) >= 2;
    }
    return { end, unbounded, repeatable };
  }
  return null;
}

/**
 * Conservative catastrophic-backtracking guard for the nested-quantifier shape
 * `(a+)+`, `(a*)*`, `(?:a+){2,}`, etc. Bounded nesting such as `(\d{1,3}\.){3}` is allowed.
 */
function hasCatastrophicNestedQuantifier(source: string): boolean {
  interface Frame {
    hasQuantifier: boolean;
    hasUnboundedQuantifier: boolean;
  }
  interface Atom {
    kind: 'char' | 'group';
    hasQuantifier: boolean;
    hasUnboundedQuantifier: boolean;
  }

  const stack: Frame[] = [{ hasQuantifier: false, hasUnboundedQuantifier: false }];
  let lastAtom: Atom | null = null;
  let i = 0;
  const n = source.length;

  while (i < n) {
    const ch = source[i] as string;
    if (ch === '\\') {
      i += 2;
      lastAtom = { kind: 'char', hasQuantifier: false, hasUnboundedQuantifier: false };
      continue;
    }
    if (ch === '[') {
      i += 1;
      if (source[i] === '^') i += 1;
      if (source[i] === ']') i += 1;
      while (i < n) {
        if (source[i] === '\\') {
          i += 2;
        } else if (source[i] === ']') {
          i += 1;
          break;
        } else {
          i += 1;
        }
      }
      lastAtom = { kind: 'char', hasQuantifier: false, hasUnboundedQuantifier: false };
      continue;
    }
    if (ch === '(') {
      i += 1;
      if (source[i] === '?') {
        const next = source[i + 1];
        if (next === ':' || next === '=' || next === '!') {
          i += 2;
        } else if (next === '<') {
          const third = source[i + 2];
          if (third === '=' || third === '!') {
            i += 3;
          } else {
            const close = source.indexOf('>', i + 2);
            i = close === -1 ? n : close + 1;
          }
        }
      }
      stack.push({ hasQuantifier: false, hasUnboundedQuantifier: false });
      lastAtom = null;
      continue;
    }
    if (ch === ')') {
      const popped = stack.length > 1 ? (stack.pop() as Frame) : (stack[0] as Frame);
      const parent = stack[stack.length - 1] as Frame;
      if (popped.hasQuantifier) parent.hasQuantifier = true;
      if (popped.hasUnboundedQuantifier) parent.hasUnboundedQuantifier = true;
      lastAtom = {
        kind: 'group',
        hasQuantifier: popped.hasQuantifier,
        hasUnboundedQuantifier: popped.hasUnboundedQuantifier,
      };
      i += 1;
      continue;
    }
    if (ch === '*' || ch === '+' || ch === '?' || ch === '{') {
      const quantifier = parseQuantifier(source, i);
      if (quantifier && lastAtom) {
        if (
          lastAtom.kind === 'group' &&
          ((lastAtom.hasQuantifier && quantifier.unbounded) ||
            (quantifier.repeatable && lastAtom.hasUnboundedQuantifier))
        ) {
          return true;
        }
        const frame = stack[stack.length - 1] as Frame;
        frame.hasQuantifier = true;
        if (quantifier.unbounded) frame.hasUnboundedQuantifier = true;
        i = quantifier.end;
        lastAtom = null;
        continue;
      }
    }
    if (ch === '|') {
      lastAtom = null;
      i += 1;
      continue;
    }
    if (ch === '^' || ch === '$') {
      lastAtom = null;
      i += 1;
      continue;
    }
    lastAtom = { kind: 'char', hasQuantifier: false, hasUnboundedQuantifier: false };
    i += 1;
  }
  return false;
}

/** Compile one allowlist entry; throws an actionable startup error when invalid. */
export function compileOidcGroupPattern(raw: string): OidcGroupPattern {
  const entry = raw.trim();
  if (entry.length === 0) {
    throw invalidPattern(raw, 'pattern must not be empty');
  }
  if (entry.length > MAX_OIDC_GROUP_PATTERN_LENGTH) {
    throw invalidPattern(
      entry,
      `pattern exceeds ${MAX_OIDC_GROUP_PATTERN_LENGTH} characters (got ${entry.length})`,
    );
  }

  if (entry.startsWith('/')) {
    let closingSlash = -1;
    for (let i = 1; i < entry.length; i++) {
      const ch = entry[i] as string;
      if (ch === '\\') {
        i += 1;
        continue;
      }
      if (ch === '/') {
        closingSlash = i;
        break;
      }
    }
    if (closingSlash === -1) {
      throw invalidPattern(entry, 'unclosed regex literal; expected /pattern/ or /pattern/i');
    }
    const source = entry.slice(1, closingSlash);
    const flags = entry.slice(closingSlash + 1);
    if (source.length === 0) {
      throw invalidPattern(entry, 'regex source must not be empty');
    }
    if (flags !== '' && flags !== 'i') {
      throw invalidPattern(entry, `regex flags must be empty or "i" (got ${JSON.stringify(flags)})`);
    }
    let regex: RegExp;
    try {
      regex = new RegExp(source, flags);
    } catch (error) {
      throw invalidPattern(entry, `invalid regular expression: ${(error as Error).message}`);
    }
    if (hasCatastrophicNestedQuantifier(source)) {
      throw invalidPattern(entry, 'pattern contains a catastrophic nested quantifier');
    }
    return {
      raw: entry,
      kind: 'regex',
      matches: (value: string) => regex.test(value),
    };
  }

  let glob = '^';
  for (const ch of entry) {
    if (ch === '*') glob += '.*';
    else if (ch === '?') glob += '.';
    else glob += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }
  glob += '$';
  const regex = new RegExp(glob, 'i');
  return {
    raw: entry,
    kind: 'glob',
    matches: (value: string) => regex.test(value),
  };
}

export function compileOidcGroupPatterns(raw: string | undefined): OidcGroupPattern[] {
  if (raw === undefined) return [];
  return splitOidcGroupPatterns(raw).map((entry) => compileOidcGroupPattern(entry));
}

/** Default scopes auto-request `groups` only when group patterns are configured. */
export function resolveOidcScopes(explicitScopes: string | undefined, groupsEnabled: boolean): string {
  const trimmed = explicitScopes?.trim();
  if (!trimmed) {
    return groupsEnabled ? 'openid email profile groups' : 'openid email profile';
  }
  const scopes: string[] = [];
  const seen = new Set<string>();
  for (const token of trimmed.split(/[\s,]+/)) {
    if (token.length === 0 || seen.has(token)) continue;
    seen.add(token);
    scopes.push(token);
  }
  if (!seen.has('openid')) {
    throw new Error('OIDC_SCOPES must include the "openid" scope.');
  }
  return scopes.join(' ');
}

export interface ExtractedOidcGroupClaim {
  found: boolean;
  values: string[];
  invalidType: boolean;
  skippedNonString: number;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

const MISSING_CLAIM: ExtractedOidcGroupClaim = {
  found: false,
  values: [],
  invalidType: false,
  skippedNonString: 0,
};

/**
 * Resolve an exact claim key first (e.g. `cognito:groups`), then a dot-separated path
 * through plain objects (`realm_access.roles`), refusing prototype traversal keys.
 */
export function extractOidcGroupClaim(
  claims: Record<string, unknown>,
  claimPath: string,
): ExtractedOidcGroupClaim {
  if (FORBIDDEN_CLAIM_SEGMENTS.has(claimPath)) {
    return { ...MISSING_CLAIM, values: [] };
  }
  let value: unknown;
  if (Object.prototype.hasOwnProperty.call(claims, claimPath)) {
    value = claims[claimPath];
  } else {
    const segments = claimPath.split('.');
    if (segments.some((segment) => FORBIDDEN_CLAIM_SEGMENTS.has(segment))) {
      return { ...MISSING_CLAIM, values: [] };
    }
    let current: unknown = claims;
    for (const segment of segments) {
      if (!isPlainObject(current) || !Object.prototype.hasOwnProperty.call(current, segment)) {
        current = undefined;
        break;
      }
      current = current[segment];
    }
    value = current;
  }
  if (value === undefined || value === null) {
    return { ...MISSING_CLAIM, values: [] };
  }
  if (typeof value === 'string') {
    return { found: true, values: [value], invalidType: false, skippedNonString: 0 };
  }
  if (Array.isArray(value)) {
    const values: string[] = [];
    let skippedNonString = 0;
    for (const item of value) {
      if (typeof item === 'string') values.push(item);
      else skippedNonString += 1;
    }
    return { found: true, values, invalidType: false, skippedNonString };
  }
  return { found: true, values: [], invalidType: true, skippedNonString: 0 };
}

export interface FilteredOidcGroups {
  matched: string[];
  skippedInvalid: number;
  skippedUnmatched: number;
}

/**
 * Filter raw claim values through the allowlist patterns, enforce strict Curio group
 * names, and deduplicate case-insensitively (keeping the first spelling).
 */
export function filterOidcGroupNames(
  rawValues: readonly string[],
  patterns: readonly OidcGroupPattern[],
): FilteredOidcGroups {
  const matched: string[] = [];
  const seen = new Set<string>();
  let skippedInvalid = 0;
  let skippedUnmatched = 0;

  for (const raw of rawValues) {
    const name = raw.trim();
    if (name.length === 0) continue;
    if (name.length > MAX_OIDC_GROUP_VALUE_LENGTH) {
      skippedInvalid += 1;
      continue;
    }
    if (!patterns.some((pattern) => pattern.matches(name))) {
      skippedUnmatched += 1;
      continue;
    }
    if (!groupNameSchema.safeParse(name).success) {
      skippedInvalid += 1;
      continue;
    }
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    matched.push(name);
  }
  return { matched, skippedInvalid, skippedUnmatched };
}
