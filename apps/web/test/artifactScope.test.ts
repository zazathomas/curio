import { describe, expect, it } from 'vitest';
import { parseArtifactScopeInput, slugFromReference } from '../src/lib/artifactScope';

/**
 * AI-3: the Settings token form accepts artifact references in the shapes a user is
 * likely to paste and turns them into the slug list POST /api/v1/tokens expects.
 */
describe('slugFromReference', () => {
  it('accepts bare slugs, curio:// URIs, and artifact URLs', () => {
    expect(slugFromReference('quiet-harbor-4f2a')).toBe('quiet-harbor-4f2a');
    expect(slugFromReference('  quiet-harbor-4f2a ')).toBe('quiet-harbor-4f2a');
    expect(slugFromReference('curio://quiet-harbor-4f2a')).toBe('quiet-harbor-4f2a');
    expect(slugFromReference('curio://quiet-harbor-4f2a/v/3')).toBe('quiet-harbor-4f2a');
    expect(slugFromReference('https://curio.example.com/a/quiet-harbor-4f2a')).toBe('quiet-harbor-4f2a');
    expect(slugFromReference('https://curio.example.com/a/quiet-harbor-4f2a/versions?x=1#artifact=h')).toBe(
      'quiet-harbor-4f2a',
    );
    expect(slugFromReference('http://localhost:3000/a/quiet-harbor-4f2a')).toBe('quiet-harbor-4f2a');
  });

  it('rejects anything that is not a slug', () => {
    expect(slugFromReference('')).toBeNull();
    expect(slugFromReference('Quiet-Harbor')).toBeNull();
    expect(slugFromReference('quiet--harbor')).toBeNull();
    expect(slugFromReference('-quiet')).toBeNull();
    expect(slugFromReference('quiet_harbor')).toBeNull();
    expect(slugFromReference('https://curio.example.com/settings')).toBeNull();
    expect(slugFromReference('https://curio.example.com/a/')).toBeNull();
    expect(slugFromReference('curio://')).toBeNull();
    expect(slugFromReference('https://[bad')).toBeNull();
    expect(slugFromReference('a'.repeat(129))).toBeNull();
  });
});

describe('parseArtifactScopeInput', () => {
  it('splits on commas, whitespace, and newlines, dedupes, and keeps first-seen order', () => {
    const parsed = parseArtifactScopeInput(
      'beta-2, alpha-1\nhttps://curio.example.com/a/beta-2 curio://gamma-3,,  alpha-1',
    );
    expect(parsed).toEqual({ slugs: ['beta-2', 'alpha-1', 'gamma-3'], invalid: [] });
  });

  it('reports unrecognised entries as typed without dropping the valid ones', () => {
    const parsed = parseArtifactScopeInput('alpha-1, Not A Slug, https://curio.example.com/settings');
    expect(parsed.slugs).toEqual(['alpha-1']);
    expect(parsed.invalid).toEqual(['Not', 'A', 'Slug', 'https://curio.example.com/settings']);
  });

  it('treats an empty field as "no restriction"', () => {
    expect(parseArtifactScopeInput('')).toEqual({ slugs: [], invalid: [] });
    expect(parseArtifactScopeInput(' \n , ')).toEqual({ slugs: [], invalid: [] });
  });
});
