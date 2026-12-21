import { describe, expect, it } from 'vitest';
import {
  canPerform,
  diffBundles,
  diffSingleFile,
  generateConfirmationCode,
  generateSlug,
  hasRole,
  isValidSlug,
  maxRole,
  parseScopesJson,
  TOOL_ANNOTATIONS,
  TOOL_SCOPES,
  visibleTools,
} from '@curio/shared';

describe('roles (AC-2)', () => {
  it('orders roles monotonically', () => {
    expect(hasRole('owner', 'editor')).toBe(true);
    expect(hasRole('editor', 'contributor')).toBe(true);
    expect(hasRole('contributor', 'viewer')).toBe(true);
    expect(hasRole('viewer', 'contributor')).toBe(false);
    expect(hasRole(null, 'viewer')).toBe(false);
    expect(maxRole('viewer', 'editor')).toBe('editor');
  });

  it('enforces the AC-2 capability matrix', () => {
    // viewer: read everything, but no comment/download/edit/invite/delete.
    expect(canPerform('viewer', 'read')).toBe(true);
    expect(canPerform('viewer', 'read_history')).toBe(true);
    expect(canPerform('viewer', 'read_comments')).toBe(true);
    expect(canPerform('viewer', 'storage_read')).toBe(true);
    expect(canPerform('viewer', 'storage_write_personal')).toBe(true);
    expect(canPerform('viewer', 'comment')).toBe(false);
    expect(canPerform('viewer', 'download')).toBe(false);
    expect(canPerform('viewer', 'edit')).toBe(false);
    expect(canPerform('viewer', 'invite')).toBe(false);
    expect(canPerform('viewer', 'delete')).toBe(false);

    // contributor: comment, download, shared storage write; no editing.
    expect(canPerform('contributor', 'comment')).toBe(true);
    expect(canPerform('contributor', 'download')).toBe(true);
    expect(canPerform('contributor', 'storage_write_shared')).toBe(true);
    expect(canPerform('contributor', 'edit')).toBe(false);
    expect(canPerform('contributor', 'invite')).toBe(false);

    // editor: editing + inviting, but no owner-only actions.
    expect(canPerform('editor', 'edit')).toBe(true);
    expect(canPerform('editor', 'invite')).toBe(true);
    expect(canPerform('editor', 'invoice' as never)).toBe(false);
    expect(canPerform('editor', 'delete')).toBe(false);
    expect(canPerform('editor', 'public_link')).toBe(false);
    expect(canPerform('editor', 'manage_capabilities')).toBe(false);
    expect(canPerform('editor', 'share_lock')).toBe(false);

    // owner: everything.
    expect(canPerform('owner', 'delete')).toBe(true);
    expect(canPerform('owner', 'public_link')).toBe(true);
    expect(canPerform('owner', 'manage_capabilities')).toBe(true);
    expect(canPerform('owner', 'share_lock')).toBe(true);
  });

  it('respects POLICY_EDITORS_CAN_INVITE=false', () => {
    expect(canPerform('editor', 'invite', { editorsCanInvite: false })).toBe(false);
    expect(canPerform('owner', 'invite', { editorsCanInvite: false })).toBe(true);
  });

  it('never grants anonymous visitors more than current-version reads (AC-4)', () => {
    expect(canPerform('viewer', 'read', {}, { anonymous: true })).toBe(true);
    expect(canPerform('viewer', 'read_comments', {}, { anonymous: true })).toBe(false);
    expect(canPerform('owner', 'download', {}, { anonymous: true })).toBe(false);
  });
});

describe('scopes (AI-3)', () => {
  it('hides tools whose scope is missing from tools/list', () => {
    const defaultScopes = ['curio:read', 'curio:write', 'curio:export'];
    const tools = visibleTools(defaultScopes);
    expect(tools).toHaveLength(19);
    expect(tools).not.toContain('curio_delete');
    expect(tools).not.toContain('curio_share');
    expect(tools).not.toContain('curio_revoke');
    expect(tools).toContain('curio_storage_read');
    expect(tools).toContain('curio_restore');
    expect(tools).not.toContain('curio_storage_write');
    expect(tools).not.toContain('curio_comment_add');

    const full = visibleTools([
      ...defaultScopes,
      'curio:share',
      'curio:delete',
      'curio:comment',
      'curio:storage_write',
    ]);
    expect(full).toHaveLength(25);
    expect(full).toContain('curio_set_governance');
    // Governance needs curio:share; a read/write-only credential never sees it.
    expect(visibleTools([...defaultScopes, 'curio:comment'])).not.toContain('curio_set_governance');
    expect(visibleTools([])).toEqual([]);
    expect(visibleTools(null)).toEqual([]);
  });

  it('maps every Phase 1, 2, 4 and governance tool to a scope and annotation set', () => {
    expect(Object.keys(TOOL_SCOPES)).toHaveLength(26);
    expect(TOOL_SCOPES.curio_set_governance).toBe('curio:share');
    expect(TOOL_SCOPES.curio_inspect).toBe('curio:inspect');
    expect(TOOL_SCOPES.curio_patch).toBe('curio:write');
    expect(TOOL_SCOPES.curio_share).toBe('curio:share');
    for (const [tool, annotations] of Object.entries(TOOL_ANNOTATIONS)) {
      expect(annotations.openWorldHint, `${tool} openWorldHint`).toBe(false);
    }
    expect(TOOL_ANNOTATIONS.curio_get.readOnlyHint).toBe(true);
    expect(TOOL_ANNOTATIONS.curio_delete.destructiveHint).toBe(true);
    expect(TOOL_ANNOTATIONS.curio_create.destructiveHint).toBe(false);
    expect(TOOL_SCOPES.curio_storage_write).toBe('curio:storage_write');
    expect(TOOL_SCOPES.curio_export).toBe('curio:export');
    // M24: proposals are a write scope tool; listing them is a read.
    expect(TOOL_SCOPES.curio_propose).toBe('curio:write');
    expect(TOOL_SCOPES.curio_proposals_list).toBe('curio:read');
    expect(TOOL_SCOPES.curio_proposal_merge).toBe('curio:write');
    expect(TOOL_SCOPES.curio_proposal_reject).toBe('curio:write');
    expect(TOOL_ANNOTATIONS.curio_proposal_merge.destructiveHint).toBe(true);
    expect(TOOL_ANNOTATIONS.curio_proposal_reject.destructiveHint).toBe(true);
    expect(TOOL_ANNOTATIONS.curio_propose.destructiveHint).toBe(false);
    expect(TOOL_ANNOTATIONS.curio_proposals_list.readOnlyHint).toBe(true);
    expect(TOOL_ANNOTATIONS.curio_storage_read.readOnlyHint).toBe(true);
    expect(TOOL_ANNOTATIONS.curio_storage_write.destructiveHint).toBe(true);
    expect(TOOL_ANNOTATIONS.curio_restore.destructiveHint).toBe(true);
    expect(TOOL_ANNOTATIONS.curio_fork.destructiveHint).toBe(true);
  });

  it('parses scopes_json defensively', () => {
    expect(parseScopesJson('["curio:read","bogus","curio:read"]')).toEqual(['curio:read']);
    expect(parseScopesJson('not json')).toEqual([]);
    expect(parseScopesJson(null)).toEqual([]);
  });
});

describe('diff', () => {
  it('produces a unified diff for a single file', () => {
    const result = diffSingleFile('a\nb\nc\n', 'a\nB\nc\n', 'doc.md');
    expect(result.patch).toContain('--- a/doc.md');
    expect(result.patch).toContain('+++ b/doc.md');
    expect(result.patch).toContain('-b');
    expect(result.patch).toContain('+B');
    expect(result.additions).toBe(1);
    expect(result.deletions).toBe(1);
  });

  it('handles added/removed/modified files in bundles with sorted keys', () => {
    const result = diffBundles(
      { 'index.html': '<p>a</p>', 'old.js': 'x' },
      { 'index.html': '<p>b</p>', 'new.js': 'y' },
    );
    expect(result.files.map((f) => f.file)).toEqual(['index.html', 'new.js', 'old.js']);
    expect(result.files[0]?.status).toBe('modified');
    expect(result.files[1]?.status).toBe('added');
    expect(result.files[2]?.status).toBe('removed');
  });
});

describe('slug', () => {
  it('generates URL-safe slugs', () => {
    for (let i = 0; i < 50; i++) {
      const slug = generateSlug();
      expect(isValidSlug(slug)).toBe(true);
      expect(slug).toMatch(/^[a-z]+-[a-z]+-[0-9a-f]{6}$/);
    }
    expect(isValidSlug('Bad Slug')).toBe(false);
  });

  it('generates readable confirmation codes', () => {
    const code = generateConfirmationCode();
    expect(code).toMatch(/^[A-Z2-9]{3}-[A-Z2-9]{3}$/);
  });
});
