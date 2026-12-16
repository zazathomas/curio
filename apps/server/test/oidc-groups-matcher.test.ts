import { describe, expect, it } from 'vitest';
import { groupCreateSchema, groupSourceSchema } from '@curio/shared';
import {
  compileOidcGroupPattern,
  compileOidcGroupPatterns,
  extractOidcGroupClaim,
  filterOidcGroupNames,
  resolveOidcScopes,
  splitOidcGroupPatterns,
} from '../src/services/oidcGroups.js';

const missingClaim = { found: false, values: [], invalidType: false, skippedNonString: 0 };

describe('OIDC group source schema', () => {
  it('accepts oidc as a group source without loosening group names', () => {
    expect(groupSourceSchema.parse('oidc')).toBe('oidc');
    expect(groupCreateSchema.parse({ name: 'Engineering', source: 'oidc' })).toEqual({
      name: 'Engineering',
      source: 'oidc',
    });
    expect(groupCreateSchema.safeParse({ name: '-bad', source: 'oidc' }).success).toBe(false);
    expect(groupCreateSchema.safeParse({ name: 'Engineering', source: 'other' }).success).toBe(false);
  });
});

describe('splitOidcGroupPatterns', () => {
  it('splits on commas and newlines outside regex literals and trims empties', () => {
    expect(
      splitOidcGroupPatterns(
        ' eng-*, /^team-[a-z]{1,3}$/i\n /foo\\/bar/ ,, /^a,b$/ \r\nplain ',
      ),
    ).toEqual(['eng-*', '/^team-[a-z]{1,3}$/i', '/foo\\/bar/', '/^a,b$/', 'plain']);
  });

  it('keeps commas inside unclosed regex literals so compilation reports the whole entry', () => {
    expect(splitOidcGroupPatterns('/abc,def')).toEqual(['/abc,def']);
    expect(splitOidcGroupPatterns('')).toEqual([]);
  });
});

describe('compileOidcGroupPattern', () => {
  it('compiles case-insensitive full-string globs with escaped regex characters', () => {
    const pattern = compileOidcGroupPattern('eng-*');
    expect(pattern.kind).toBe('glob');
    expect(pattern.raw).toBe('eng-*');
    expect(pattern.matches('ENG-core')).toBe(true);
    expect(pattern.matches('x-eng-core')).toBe(false);
    expect(pattern.matches('eng-core-extra')).toBe(true);

    const single = compileOidcGroupPattern('team-?');
    expect(single.matches('team-a')).toBe(true);
    expect(single.matches('team-ab')).toBe(false);

    const literal = compileOidcGroupPattern('eng.team+');
    expect(literal.matches('eng.team+')).toBe(true);
    expect(literal.matches('engXteam+')).toBe(false);
  });

  it('compiles /regex/[i] patterns with optional case-insensitive flag', () => {
    const insensitive = compileOidcGroupPattern('/^eng-[a-z]+$/i');
    expect(insensitive.kind).toBe('regex');
    expect(insensitive.matches('ENG-core')).toBe(true);
    expect(insensitive.matches('other')).toBe(false);

    const sensitive = compileOidcGroupPattern('/^eng-[a-z]+$/');
    expect(sensitive.matches('eng-core')).toBe(true);
    expect(sensitive.matches('ENG-core')).toBe(false);

    const escapedSlash = compileOidcGroupPattern('/^team\\/core$/i');
    expect(escapedSlash.matches('TEAM/core')).toBe(true);
  });

  it('rejects malformed, oversized, stateful, and catastrophic patterns with the entry named', () => {
    const invalid = [
      '',
      '   ',
      `/a${'a'.repeat(256)}/`,
      '/unclosed',
      '//',
      '/abc/g',
      '/abc/y',
      '/abc/m',
      '/abc/ii',
      '/[/',
      '/(a+)+$/',
      '/(a*)*$/',
      '/(?:a+){1,}$/',
      '/(a+){2}/',
      '/(a|aa)+$/',
      '/([a-z]|[a-z0-9])+$/',
      '/(?:foo|foobar)*/',
      '/((a|b))+$/',
      '/(.+)\\1+$/',
      '/(?<g>a)\\k<g>+$/',
      '/.*a.*a.*a.*a.*a.*b/',
    ];
    for (const entry of invalid) {
      expect(() => compileOidcGroupPattern(entry), entry).toThrow(/Invalid OIDC group pattern/);
      if (entry.trim().length > 0) {
        expect(() => compileOidcGroupPattern(entry), entry).toThrow(JSON.stringify(entry.trim()));
      }
    }
  });

  it('allows bounded nesting and optional groups that are not catastrophic', () => {
    const pattern = compileOidcGroupPattern('/^(\\d{1,3}\\.){3}$/');
    expect(pattern.matches('12.34.56.')).toBe(true);
    expect(pattern.matches('12.34.56')).toBe(false);

    const optional = compileOidcGroupPattern('/^eng(?:-[a-z]+)?$/i');
    expect(optional.matches('ENG')).toBe(true);
    expect(optional.matches('eng-core')).toBe(true);
    expect(optional.matches('eng-core-extra')).toBe(false);

    const alternation = compileOidcGroupPattern('/^(eng|ops)-[a-z0-9-]+$/i');
    expect(alternation.matches('eng-core')).toBe(true);
    expect(alternation.matches('OPS-sec')).toBe(true);
    expect(alternation.matches('sales-core')).toBe(false);

    const optionalAlternation = compileOidcGroupPattern('/^(?:eng|ops)?-team$/i');
    expect(optionalAlternation.matches('eng-team')).toBe(true);
    expect(optionalAlternation.matches('-team')).toBe(true);

    // Multi-wildcard globs evaluate in linear time even on long non-matching strings.
    const multiStarGlob = compileOidcGroupPattern('*a*a*a*a*a*a*a*a*b');
    const started = performance.now();
    expect(multiStarGlob.matches(`${'a'.repeat(255)}!`)).toBe(false);
    expect(performance.now() - started).toBeLessThan(20);
    expect(multiStarGlob.matches('aaaaaaaaab')).toBe(true);
    expect(multiStarGlob.matches('aaaaaaaaa\nb')).toBe(false);
  });

  it('compiles pattern lists and treats unset/blank as empty', () => {
    expect(compileOidcGroupPatterns(undefined)).toEqual([]);
    expect(compileOidcGroupPatterns('  , \n ')).toEqual([]);
    const patterns = compileOidcGroupPatterns('eng-*, /^ops-[0-9]+$/i');
    expect(patterns.map((pattern) => [pattern.raw, pattern.kind])).toEqual([
      ['eng-*', 'glob'],
      ['/^ops-[0-9]+$/i', 'regex'],
    ]);
  });
});

describe('resolveOidcScopes', () => {
  it('defaults based on whether group patterns are enabled', () => {
    expect(resolveOidcScopes(undefined, false)).toBe('openid email profile');
    expect(resolveOidcScopes(undefined, true)).toBe('openid email profile groups');
    expect(resolveOidcScopes('   ', true)).toBe('openid email profile groups');
  });

  it('normalizes explicit scopes without auto-adding groups', () => {
    expect(resolveOidcScopes('openid, email  openid, profile', true)).toBe('openid email profile');
    expect(resolveOidcScopes('openid\ngroups', false)).toBe('openid groups');
  });

  it('rejects explicit scopes without openid', () => {
    expect(() => resolveOidcScopes('email profile', false)).toThrow(/openid/);
    expect(() => resolveOidcScopes(',', false)).toThrow(/openid/);
  });
});

describe('extractOidcGroupClaim', () => {
  const claims: Record<string, unknown> = {
    'cognito:groups': ['eng', 'ops'],
    cognito: { groups: ['nested'] },
    realm_access: { roles: ['admin', 42, null, 'ops'] },
    scalar: 'team',
    num: 42,
    flag: true,
    empty: undefined,
    nil: null,
    'a.b': ['exact'],
    a: { b: ['nested-path'] },
  };

  it('prefers exact own claim keys before dot-separated traversal', () => {
    expect(extractOidcGroupClaim(claims, 'cognito:groups')).toEqual({
      found: true,
      values: ['eng', 'ops'],
      invalidType: false,
      skippedNonString: 0,
    });
    expect(extractOidcGroupClaim(claims, 'a.b').values).toEqual(['exact']);
  });

  it('walks nested dot paths through plain objects', () => {
    expect(extractOidcGroupClaim(claims, 'cognito.groups').values).toEqual(['nested']);
    expect(extractOidcGroupClaim(claims, 'realm_access.roles')).toEqual({
      found: true,
      values: ['admin', 'ops'],
      invalidType: false,
      skippedNonString: 2,
    });
  });

  it('accepts scalar strings and flags non-string non-array types', () => {
    expect(extractOidcGroupClaim(claims, 'scalar')).toEqual({
      found: true,
      values: ['team'],
      invalidType: false,
      skippedNonString: 0,
    });
    expect(extractOidcGroupClaim(claims, 'num')).toEqual({
      found: true,
      values: [],
      invalidType: true,
      skippedNonString: 0,
    });
    expect(extractOidcGroupClaim(claims, 'flag')).toEqual({
      found: true,
      values: [],
      invalidType: true,
      skippedNonString: 0,
    });
    expect(extractOidcGroupClaim(claims, 'missing')).toEqual(missingClaim);
    expect(extractOidcGroupClaim(claims, 'empty')).toEqual(missingClaim);
    expect(extractOidcGroupClaim(claims, 'nil')).toEqual(missingClaim);
  });

  it('blocks prototype traversal keys and non-own/non-plain intermediates', () => {
    const dangerous = JSON.parse(
      '{"__proto__":{"polluted":["x"]},"constructor":{"prototype":{"roles":["y"]}}}',
    ) as Record<string, unknown>;
    expect(extractOidcGroupClaim(dangerous, '__proto__')).toEqual(missingClaim);
    expect(extractOidcGroupClaim(dangerous, 'constructor')).toEqual(missingClaim);
    expect(extractOidcGroupClaim({ prototype: ['x'] }, 'prototype')).toEqual(missingClaim);
    expect(extractOidcGroupClaim(dangerous, '__proto__.polluted')).toEqual(missingClaim);
    expect(extractOidcGroupClaim(dangerous, 'constructor.prototype.roles')).toEqual(missingClaim);
    expect(extractOidcGroupClaim(claims, 'a.__proto__.b')).toEqual(missingClaim);
    expect(extractOidcGroupClaim({ nested: Object.create({ inherited: ['x'] }) }, 'nested.inherited')).toEqual(
      missingClaim,
    );
    expect(extractOidcGroupClaim({ list: [{ groups: ['x'] }] }, 'list.0.groups')).toEqual(missingClaim);
  });
});

describe('filterOidcGroupNames', () => {
  it('matches patterns, validates group names, and deduplicates case-insensitively', () => {
    const patterns = compileOidcGroupPatterns('eng-*, /^ops-[0-9]+$/i');
    const result = filterOidcGroupNames(
      [
        '  Eng-Core  ',
        'eng-core',
        'eng-!bad',
        'ops-42',
        'ops-x',
        '',
        '   ',
        `eng-${'a'.repeat(70)}`,
        `eng-${'a'.repeat(300)}`,
      ],
      patterns,
    );
    expect(result.matched).toEqual(['Eng-Core', 'ops-42']);
    expect(result.skippedInvalid).toBe(3);
    expect(result.skippedUnmatched).toBe(1);
  });

  it('checks patterns before group-name validity and keeps the first dedup spelling', () => {
    const patterns = compileOidcGroupPatterns('*');
    expect(filterOidcGroupNames(['-bad', 'good'], patterns)).toEqual({
      matched: ['good'],
      skippedInvalid: 1,
      skippedUnmatched: 0,
    });

    const narrowed = compileOidcGroupPatterns('eng-*');
    expect(filterOidcGroupNames(['-bad'], narrowed)).toEqual({
      matched: [],
      skippedInvalid: 0,
      skippedUnmatched: 1,
    });

    expect(filterOidcGroupNames(['Engineering', 'engineering'], patterns).matched).toEqual([
      'Engineering',
    ]);
  });
});
