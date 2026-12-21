import { describe, expect, it } from 'vitest';
import {
  ALL_SCOPES,
  ALL_TOOLS,
  DEFAULT_TOKEN_SCOPES,
  OPT_IN_SCOPES,
  PHASE5_TOOLS,
  SCOPE,
  TOOL_ANNOTATIONS,
  TOOL_SCOPES,
  hasScope,
  isScope,
  normalizeScopes,
  visibleTools,
} from '../src/scopes.js';

describe('scopes and opt-in curio:inspect', () => {
  it('registers curio:inspect as an explicit opt-in scope without expanding defaults', () => {
    expect(SCOPE.INSPECT).toBe('curio:inspect');
    expect(ALL_SCOPES).toContain('curio:inspect');
    expect(OPT_IN_SCOPES).toContain('curio:inspect');
    expect(DEFAULT_TOKEN_SCOPES).not.toContain('curio:inspect');
    expect(isScope('curio:inspect')).toBe(true);
    expect(normalizeScopes(['curio:inspect', 'curio:read', 'curio:inspect', 'bogus'])).toEqual([
      'curio:inspect',
      'curio:read',
    ]);
  });

  it('maps the dedicated curio_inspect tool to curio:inspect and hides it without the scope', () => {
    expect(PHASE5_TOOLS).toEqual(['curio_inspect']);
    expect(ALL_TOOLS).toContain('curio_inspect');
    expect(TOOL_SCOPES.curio_inspect).toBe(SCOPE.INSPECT);
    expect(TOOL_ANNOTATIONS.curio_inspect).toMatchObject({
      readOnlyHint: true,
      openWorldHint: false,
    });
    expect(hasScope(['curio:read', 'curio:write'], SCOPE.INSPECT)).toBe(false);
    expect(visibleTools(['curio:read', 'curio:write'])).not.toContain('curio_inspect');
    expect(visibleTools(['curio:read', 'curio:inspect'])).toContain('curio_inspect');
  });
});
