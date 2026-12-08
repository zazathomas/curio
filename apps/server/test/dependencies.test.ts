/**
 * Explicit source pins (`artifact_dependencies`): an editor pins an exact, still-retained
 * source version behind source-history access; self pins are refused and the list is bounded.
 * Pins are independent of the inferred `curio://` backlink index. Listing hides every source
 * the caller cannot read right now — revoked, deleted, or outside an artifact-scoped
 * credential — with no slug, title, or count left behind (AC-8); anonymous visitors get
 * nothing; agents need both endpoints of an edge in scope; and a purge removes rows on
 * either side of the edge. A pin's exact `from`/`to` link keeps opening that diff after the
 * source moves on.
 */

import { sql } from 'drizzle-orm';
import { MAX_DEPENDENCIES_PER_ARTIFACT } from '@curio/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { createHarness, jsonRequest, type Harness } from './helpers.js';
import { agentRequest, createArtifact, grant, mintToken, signIn, webRequest, type Session } from './support.js';
import { hashToken } from '../src/services/crypto.js';

let harness: Harness | undefined;
afterEach(async () => {
  if (harness) await harness.close();
  harness = undefined;
});

interface DependencyBody {
  id: string;
  source: { slug: string; title: string; type: string; current_version: number };
  pinned_version: number;
  status: 'current' | 'changed';
  pinned_version_retained: boolean;
  diff_url: string | null;
  declared_by: string;
}

interface DependenciesBody {
  slug: string;
  dependencies: DependencyBody[];
  can_edit: boolean;
  limit: number;
}

async function publish(
  h: Harness,
  session: Session,
  slug: string,
  parent: number,
  content = `# Spec\n\nRevision ${parent + 1}.\n`,
): Promise<void> {
  const res = await webRequest(h, session, `/api/v1/artifacts/${slug}`, {
    method: 'PUT',
    body: { content, parent_version: parent, change_note: `rev ${parent + 1}` },
  });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
}

async function declare(
  h: Harness,
  session: Session,
  slug: string,
  body: Record<string, unknown>,
): Promise<Awaited<ReturnType<typeof webRequest>>> {
  return webRequest(h, session, `/api/v1/artifacts/${slug}/dependencies`, { method: 'PUT', body });
}

async function listPins(h: Harness, session: Session, slug: string): Promise<DependenciesBody> {
  const res = await webRequest(h, session, `/api/v1/artifacts/${slug}/dependencies`);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body as DependenciesBody;
}

async function pinRows(h: Harness, column: 'artifact_id' | 'source_artifact_id', artifactId: string): Promise<number> {
  const row = await h.db.get<Record<string, unknown>>(
    sql`SELECT COUNT(*) AS count FROM artifact_dependencies WHERE ${sql.raw(column)} = ${artifactId}`,
  );
  return Number(row?.count ?? 0);
}

/** AI-3 artifact-scoped agent token (see agent-authz.test.ts). */
async function mintScopedToken(
  h: Harness,
  userId: string,
  scopes: string[],
  artifactScope: string[],
): Promise<string> {
  const token = `curio_${Math.random().toString(16).slice(2, 10)}_${Math.random().toString(36).slice(2, 20)}`;
  await h.repo.insertToken({
    id: crypto.randomUUID(),
    userId,
    kind: 'static',
    name: 'dependencies',
    prefix: token.slice(6, 14),
    tokenHash: hashToken(token),
    scopes,
    artifactScopeJson: JSON.stringify(artifactScope),
    oauthClientId: null,
    createdAt: Date.now(),
    lastUsedAt: null,
    expiresAt: null,
    revokedAt: null,
  });
  return token;
}

async function sourceWithThreeVersions(h: Harness, owner: Session): Promise<{ slug: string; id: string }> {
  const source = await createArtifact(h, owner, { title: 'API spec', content: '# Spec\n\nRevision 1.\n' });
  await publish(h, owner, source.slug, 1);
  await publish(h, owner, source.slug, 2);
  return source;
}

describe('declared source pins', () => {
  it('declares, re-pins, and removes an exact source version and links that exact diff', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'dep-owner@example.com');
    const source = await sourceWithThreeVersions(harness, owner);
    const dependent = await createArtifact(harness, owner, { title: 'Dependent plan', content: '# Plan\n' });

    // Pin v2 while the source is at v3: the pin reports the change and names the exact diff.
    const declared = await declare(harness, owner, dependent.slug, { source: source.slug, version: 2 });
    expect(declared.status, JSON.stringify(declared.body)).toBe(200);
    expect(declared.body).toMatchObject({
      source: { slug: source.slug, title: 'API spec', type: 'text/markdown', current_version: 3 },
      pinned_version: 2,
      status: 'changed',
      pinned_version_retained: true,
      diff_url: `/a/${source.slug}/history?from=2&to=3`,
      declared_by: owner.userId,
    });
    expect((declared.body as DependencyBody).id).toMatch(/^[0-9a-f-]{36}$/);

    const listed = await listPins(harness, owner, dependent.slug);
    expect(listed).toMatchObject({ slug: dependent.slug, can_edit: true, limit: MAX_DEPENDENCIES_PER_ARTIFACT });
    expect(listed.dependencies.map((pin) => [pin.source.slug, pin.pinned_version, pin.status])).toEqual([
      [source.slug, 2, 'changed'],
    ]);

    // The exact diff link keeps resolving to v2 → v3 after the source publishes v4.
    await publish(harness, owner, source.slug, 3);
    const diff = await webRequest(harness, owner, `/api/v1/artifacts/${source.slug}/diff?from=2&to=3`);
    expect(diff.status).toBe(200);
    expect((diff.body as { from: { version: number }; to: { version: number } }).from.version).toBe(2);
    expect((diff.body as { to: { version: number } }).to.version).toBe(3);
    const moved = await listPins(harness, owner, dependent.slug);
    expect(moved.dependencies[0]).toMatchObject({ status: 'changed', diff_url: `/a/${source.slug}/history?from=2&to=4` });

    // Re-pinning moves the same row (same id) to another retained version; omitting the
    // version pins the source's current version.
    const repinned = await declare(harness, owner, dependent.slug, { source: source.slug, version: 3 });
    expect(repinned.status, JSON.stringify(repinned.body)).toBe(200);
    expect(repinned.body).toMatchObject({ id: (declared.body as DependencyBody).id, pinned_version: 3, status: 'changed' });
    const current = await declare(harness, owner, dependent.slug, { source: source.slug });
    expect(current.body).toMatchObject({ pinned_version: 4, status: 'current', diff_url: null, pinned_version_retained: true });
    expect((await listPins(harness, owner, dependent.slug)).dependencies).toHaveLength(1);

    // Pins are independent of inferred backlinks: nothing was linked, nothing was indexed.
    const backlinks = await webRequest(harness, owner, `/api/v1/artifacts/${source.slug}/backlinks`);
    expect((backlinks.body as { backlinks: unknown[] }).backlinks).toEqual([]);

    // Remove, then remove again: the second call answers 404.
    const removed = await webRequest(harness, owner, `/api/v1/artifacts/${dependent.slug}/dependencies/${source.slug}`, {
      method: 'DELETE',
    });
    expect(removed.status, JSON.stringify(removed.body)).toBe(200);
    expect(removed.body).toEqual({ deleted: true, source_slug: source.slug });
    expect((await listPins(harness, owner, dependent.slug)).dependencies).toEqual([]);
    const again = await webRequest(harness, owner, `/api/v1/artifacts/${dependent.slug}/dependencies/${source.slug}`, {
      method: 'DELETE',
    });
    expect(again.status).toBe(404);
    expect((again.body as { error: string }).error).toBe('not_found');

    // Each mutation is audited with metadata only.
    const actions = await harness.repo.query.all<{ action: string }>(
      sql`SELECT action FROM audit_log WHERE artifact_id = ${dependent.id} AND action LIKE 'artifact.dependency_%' ORDER BY id ASC`,
    );
    expect(actions.map((row) => row.action)).toEqual([
      'artifact.dependency_declared',
      'artifact.dependency_repinned',
      'artifact.dependency_repinned',
      'artifact.dependency_removed',
    ]);
  });

  it('refuses self pins, unretained versions, non-editors, and declarers without source access', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'dep-guard-owner@example.com');
    const source = await sourceWithThreeVersions(harness, owner);
    const dependent = await createArtifact(harness, owner);

    const self = await declare(harness, owner, dependent.slug, { source: dependent.slug, version: 1 });
    expect(self.status).toBe(400);
    expect((self.body as { error: string }).error).toBe('self_dependency');

    const missing = await declare(harness, owner, dependent.slug, { source: source.slug, version: 99 });
    expect(missing.status).toBe(404);
    expect((missing.body as { error: string }).error).toBe('not_found');

    // Prune v1 from the source; a declaration against it explains the retention window.
    const truncated = await webRequest(harness, owner, `/api/v1/artifacts/${source.slug}/max-versions`, {
      method: 'PUT',
      body: { max_versions: 2, truncate: true },
    });
    expect(truncated.status, JSON.stringify(truncated.body)).toBe(200);
    expect((truncated.body as { truncated_versions: number[] }).truncated_versions).toEqual([1]);
    const pruned = await declare(harness, owner, dependent.slug, { source: source.slug, version: 1 });
    expect(pruned.status).toBe(404);
    expect((pruned.body as { error: string }).error).toBe('version_pruned');
    expect((pruned.body as { retention_limit: number }).retention_limit).toBe(2);

    // A viewer of the dependent may list but never declare or remove.
    await grant(harness, dependent.id, 'dep-viewer@example.com', 'viewer');
    const viewer = await signIn(harness, 'dep-viewer@example.com');
    expect(await listPins(harness, viewer, dependent.slug)).toMatchObject({ dependencies: [], can_edit: false });
    const viewerDeclare = await declare(harness, viewer, dependent.slug, { source: source.slug, version: 2 });
    expect(viewerDeclare.status).toBe(403);
    const viewerRemove = await webRequest(harness, viewer, `/api/v1/artifacts/${dependent.slug}/dependencies/${source.slug}`, {
      method: 'DELETE',
    });
    expect(viewerRemove.status).toBe(403);

    // An editor of the dependent who cannot read the source is refused uniformly.
    const other = await signIn(harness, 'dep-other-owner@example.com');
    const privateSource = await createArtifact(harness, other, { title: 'Secret roadmap' });
    await grant(harness, dependent.id, 'dep-editor@example.com', 'editor');
    const editor = await signIn(harness, 'dep-editor@example.com');
    const blind = await declare(harness, editor, dependent.slug, { source: privateSource.slug, version: 1 });
    expect(blind.status).toBe(403);
    expect(JSON.stringify(blind.body)).not.toContain('Secret roadmap');
    expect(JSON.stringify(blind.body)).not.toContain(privateSource.slug);

    // Once the editor can read the source, the declaration goes through.
    await grant(harness, privateSource.id, 'dep-editor@example.com', 'viewer');
    const ok = await declare(harness, editor, dependent.slug, { source: privateSource.slug, version: 1 });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);

    // Anonymous visitors get nothing: not the pins, not whether any exist.
    const anonymous = await jsonRequest(harness.app, `/api/v1/artifacts/${dependent.slug}/dependencies`);
    expect(anonymous.status).toBe(403);
    expect(anonymous.text).not.toContain('dependencies');

    // Malformed bodies and path parameters answer 400 before any lookup.
    const badBody = await declare(harness, owner, dependent.slug, { source: 'Not A Slug', version: 1 });
    expect(badBody.status).toBe(400);
    const badPath = await webRequest(harness, owner, `/api/v1/artifacts/${dependent.slug}/dependencies/not%20a%20slug`, {
      method: 'DELETE',
    });
    expect(badPath.status).toBe(400);
  });

  it('enforces the cap atomically without revealing how many pins exist', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'dep-limit-owner@example.com');
    const dependent = await createArtifact(harness, owner);
    const sources: { slug: string; id: string }[] = [];
    for (let index = 0; index < MAX_DEPENDENCIES_PER_ARTIFACT - 1; index += 1) {
      sources.push(await createArtifact(harness, owner, { title: `Source ${index}` }));
    }
    for (const source of sources) {
      const res = await declare(harness, owner, dependent.slug, { source: source.slug });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
    }

    // Two declarations for different sources arrive at the cap together: the cap is checked
    // and the row written in one transaction, so exactly one of them lands.
    const [first, second] = [
      await createArtifact(harness, owner, { title: 'Racing source one' }),
      await createArtifact(harness, owner, { title: 'Racing source two' }),
    ];
    const results = await Promise.all([
      declare(harness, owner, dependent.slug, { source: first.slug }),
      declare(harness, owner, dependent.slug, { source: second.slug }),
    ]);
    expect(results.map((res) => res.status).sort()).toEqual([200, 400]);
    const refused = results.find((res) => res.status === 400)!;
    expect((refused.body as { error: string }).error).toBe('dependency_limit_reached');
    expect((refused.body as { limit: number }).limit).toBe(MAX_DEPENDENCIES_PER_ARTIFACT);
    expect((refused.body as { message: string }).message).toContain(`${MAX_DEPENDENCIES_PER_ARTIFACT}`);
    // No pin count comes back: some pins may be invisible to the caller.
    expect(JSON.stringify(refused.body)).not.toContain('count');
    expect((await listPins(harness, owner, dependent.slug)).dependencies).toHaveLength(MAX_DEPENDENCIES_PER_ARTIFACT);
    expect(await pinRows(harness, 'artifact_id', dependent.id)).toBe(MAX_DEPENDENCIES_PER_ARTIFACT);

    // Re-pinning an existing source never counts as a new pin, even at the cap.
    const repin = await declare(harness, owner, dependent.slug, { source: sources[0]!.slug, version: 1 });
    expect(repin.status).toBe(200);

    // A pin the caller cannot see still counts toward the cap, but the refusal stays generic:
    // an editor of the dependent who cannot read one source learns nothing about it.
    const other = await signIn(harness, 'dep-limit-other@example.com');
    const privateSource = await createArtifact(harness, other, { title: 'Hidden source' });
    await grant(harness, privateSource.id, 'dep-limit-owner@example.com', 'viewer');
    await grant(harness, dependent.id, 'dep-limit-editor@example.com', 'editor');
    // The editor can read every other source, so exactly one pin stays invisible to them.
    for (const visibleSource of [...sources, first, second]) {
      await grant(harness, visibleSource.id, 'dep-limit-editor@example.com', 'viewer');
    }
    const editor = await signIn(harness, 'dep-limit-editor@example.com');
    const dropped = await webRequest(harness, owner, `/api/v1/artifacts/${dependent.slug}/dependencies/${sources[1]!.slug}`, {
      method: 'DELETE',
    });
    expect(dropped.status).toBe(200);
    const hiddenPin = await declare(harness, owner, dependent.slug, { source: privateSource.slug });
    expect(hiddenPin.status, JSON.stringify(hiddenPin.body)).toBe(200);
    const visible = await listPins(harness, editor, dependent.slug);
    expect(visible.dependencies).toHaveLength(MAX_DEPENDENCIES_PER_ARTIFACT - 1);
    expect(JSON.stringify(visible)).not.toContain(privateSource.slug);
    expect(JSON.stringify(visible)).not.toContain('Hidden source');
    const editorRefused = await declare(harness, editor, dependent.slug, { source: sources[1]!.slug });
    expect(editorRefused.status).toBe(400);
    expect((editorRefused.body as { error: string }).error).toBe('dependency_limit_reached');
    expect(Object.keys(editorRefused.body as Record<string, unknown>).sort()).toEqual(['error', 'limit', 'message']);
    expect(JSON.stringify(editorRefused.body)).not.toContain(String(MAX_DEPENDENCIES_PER_ARTIFACT - 1));
    expect(JSON.stringify(editorRefused.body)).not.toContain(privateSource.slug);

    // Below the cap again, the same declaration succeeds for the same editor.
    const freed = await webRequest(harness, owner, `/api/v1/artifacts/${dependent.slug}/dependencies/${sources[2]!.slug}`, {
      method: 'DELETE',
    });
    expect(freed.status).toBe(200);
    expect((await declare(harness, editor, dependent.slug, { source: sources[1]!.slug })).status).toBe(200);
    expect(await pinRows(harness, 'artifact_id', dependent.id)).toBe(MAX_DEPENDENCIES_PER_ARTIFACT);
  });

  it('hides revoked, deleted, and out-of-scope sources without leaving metadata behind', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'dep-hide-owner@example.com');
    const source = await sourceWithThreeVersions(harness, owner);
    const dependent = await createArtifact(harness, owner, { title: 'Dependent plan' });
    const declared = await declare(harness, owner, dependent.slug, { source: source.slug, version: 3 });
    expect(declared.status, JSON.stringify(declared.body)).toBe(200);

    // A viewer of the dependent alone sees no pin and no trace of the source.
    await grant(harness, dependent.id, 'dep-hide-viewer@example.com', 'viewer');
    const viewer = await signIn(harness, 'dep-hide-viewer@example.com');
    const blind = await listPins(harness, viewer, dependent.slug);
    expect(blind.dependencies).toEqual([]);
    expect(JSON.stringify(blind)).not.toContain(source.slug);
    expect(JSON.stringify(blind)).not.toContain('API spec');

    // Granted on the source, the same viewer sees it.
    await grant(harness, source.id, 'dep-hide-viewer@example.com', 'viewer');
    const seeing = await listPins(harness, viewer, dependent.slug);
    expect(seeing.dependencies.map((pin) => [pin.source.slug, pin.status])).toEqual([[source.slug, 'current']]);

    // Revoked again: the pin is gone from the response — no slug, title, or count.
    await harness.repo.revokeGrant(source.id, 'dep-hide-viewer@example.com', Date.now());
    const revoked = await listPins(harness, viewer, dependent.slug);
    expect(revoked).toEqual({ slug: dependent.slug, dependencies: [], can_edit: false, limit: MAX_DEPENDENCIES_PER_ARTIFACT });
    expect(JSON.stringify(revoked)).not.toContain(source.slug);
    expect(JSON.stringify(revoked)).not.toContain('API spec');

    // The owner still sees the pin, so nothing was deleted — access is evaluated per caller.
    expect((await listPins(harness, owner, dependent.slug)).dependencies).toHaveLength(1);

    // A soft-deleted source is hidden for everyone; its pin stays in place (and counts toward
    // the cap) until the retention sweep purges the source, which removes rows on its side.
    const softDeleted = await webRequest(harness, owner, `/api/v1/artifacts/${source.slug}`, { method: 'DELETE' });
    expect(softDeleted.status, JSON.stringify(softDeleted.body)).toBe(200);
    expect((await listPins(harness, owner, dependent.slug)).dependencies).toEqual([]);
    expect(await pinRows(harness, 'source_artifact_id', source.id)).toBe(1);
    expect(await harness.repo.purgeArtifact(source.id)).toBe(true);
    expect(await pinRows(harness, 'source_artifact_id', source.id)).toBe(0);
  });

  it('refuses removal without source history access, uniformly for revoked, missing, and soft-deleted sources', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'dep-remove-owner@example.com');
    const source = await sourceWithThreeVersions(harness, owner);
    const dependent = await createArtifact(harness, owner);
    expect((await declare(harness, owner, dependent.slug, { source: source.slug, version: 3 })).status).toBe(200);
    await grant(harness, dependent.id, 'dep-remove-editor@example.com', 'editor');
    const editor = await signIn(harness, 'dep-remove-editor@example.com');
    const remove = (session: Session, sourceSlug: string): Promise<Awaited<ReturnType<typeof webRequest>>> =>
      webRequest(harness!, session, `/api/v1/artifacts/${dependent.slug}/dependencies/${sourceSlug}`, { method: 'DELETE' });

    // Revoked on the source: the editor of the dependent is refused, and the pin stays.
    await grant(harness, source.id, 'dep-remove-editor@example.com', 'viewer');
    await harness.repo.revokeGrant(source.id, 'dep-remove-editor@example.com', Date.now());
    const revoked = await remove(editor, source.slug);
    expect(revoked.status).toBe(403);
    expect((revoked.body as { error: string }).error).toBe('access_denied');
    expect(JSON.stringify(revoked.body)).not.toContain(source.slug);
    expect(await pinRows(harness, 'source_artifact_id', source.id)).toBe(1);

    // A slug that never existed answers byte-for-byte the same, so 200-vs-404 cannot be used
    // to confirm that a hidden pin on a guessed slug exists.
    const missing = await remove(editor, 'never-created-source');
    expect(missing.status).toBe(403);
    expect(missing.body).toEqual(revoked.body);

    // The owner still sees and holds the pin; nothing was deleted by the refused calls.
    expect((await listPins(harness, owner, dependent.slug)).dependencies).toHaveLength(1);

    // A soft-deleted source is unreadable for everyone, owner included: uniform denial, and
    // the row survives until the purge.
    await webRequest(harness, owner, `/api/v1/artifacts/${source.slug}`, { method: 'DELETE' });
    const softDeletedEditor = await remove(editor, source.slug);
    expect(softDeletedEditor.status).toBe(403);
    expect(softDeletedEditor.body).toEqual(revoked.body);
    const softDeletedOwner = await remove(owner, source.slug);
    expect(softDeletedOwner.status).toBe(403);
    expect(softDeletedOwner.body).toEqual(revoked.body);
    expect(await pinRows(harness, 'source_artifact_id', source.id)).toBe(1);

    // Restored, the source is readable again and the editor (still without a grant) is
    // refused the same way, while the owner — who can read it — removes the pin.
    await harness.repo.restoreArtifact(source.id, Date.now());
    expect((await remove(editor, source.slug)).body).toEqual(revoked.body);
    const removed = await remove(owner, source.slug);
    expect(removed.status, JSON.stringify(removed.body)).toBe(200);
    expect(await pinRows(harness, 'source_artifact_id', source.id)).toBe(0);
  });

  it('enforces both endpoints of an edge for artifact-scoped agent tokens', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'dep-agent-owner@example.com');
    const source = await sourceWithThreeVersions(harness, owner);
    const dependent = await createArtifact(harness, owner);

    // Read-only tokens cannot declare at all.
    const readOnly = await mintToken(harness, owner.userId, ['curio:read']);
    const denied = await agentRequest(harness, readOnly, `/api/v1/artifacts/${dependent.slug}/dependencies`, {
      method: 'PUT',
      body: { source: source.slug, version: 2 },
    });
    expect(denied.status).toBe(403);
    expect((denied.body as { error: string }).error).toBe('missing_scope');

    // An unrestricted write token declares and lists like an editor would.
    const writer = await mintToken(harness, owner.userId, ['curio:read', 'curio:write']);
    const declared = await agentRequest(harness, writer, `/api/v1/artifacts/${dependent.slug}/dependencies`, {
      method: 'PUT',
      body: { source: source.slug, version: 2 },
    });
    expect(declared.status, JSON.stringify(declared.body)).toBe(200);

    // Scoped to the dependent only: the source is out of scope for declare, remove, and listing.
    const dependentOnly = await mintScopedToken(harness, owner.userId, ['curio:read', 'curio:write'], [dependent.slug]);
    const outOfScope = await agentRequest(harness, dependentOnly, `/api/v1/artifacts/${dependent.slug}/dependencies`, {
      method: 'PUT',
      body: { source: source.slug, version: 3 },
    });
    expect(outOfScope.status).toBe(403);
    expect(outOfScope.body).toMatchObject({ error: 'artifact_scope_violation', allowed: [dependent.slug] });
    const scopedRemove = await agentRequest(
      harness,
      dependentOnly,
      `/api/v1/artifacts/${dependent.slug}/dependencies/${source.slug}`,
      { method: 'DELETE' },
    );
    expect(scopedRemove.status).toBe(403);
    expect((scopedRemove.body as { error: string }).error).toBe('artifact_scope_violation');
    const scopedList = await agentRequest(harness, dependentOnly, `/api/v1/artifacts/${dependent.slug}/dependencies`);
    expect(scopedList.status).toBe(200);
    expect((scopedList.body as DependenciesBody).dependencies).toEqual([]);
    expect(JSON.stringify(scopedList.body)).not.toContain(source.slug);
    expect(JSON.stringify(scopedList.body)).not.toContain('API spec');
    // The dependent's own slug is outside the token's reach as well.
    const wrongEndpoint = await agentRequest(harness, dependentOnly, `/api/v1/artifacts/${source.slug}/dependencies`);
    expect(wrongEndpoint.status).toBe(403);
    expect((wrongEndpoint.body as { error: string }).error).toBe('artifact_scope_violation');

    // Both endpoints in scope: the pin is listed and can be re-pinned or removed.
    const bothEnds = await mintScopedToken(harness, owner.userId, ['curio:read', 'curio:write'], [dependent.slug, source.slug]);
    const scoped = await agentRequest(harness, bothEnds, `/api/v1/artifacts/${dependent.slug}/dependencies`);
    expect((scoped.body as DependenciesBody).dependencies.map((pin) => pin.source.slug)).toEqual([source.slug]);
    const scopedRepin = await agentRequest(harness, bothEnds, `/api/v1/artifacts/${dependent.slug}/dependencies`, {
      method: 'PUT',
      body: { source: source.slug, version: 3 },
    });
    expect(scopedRepin.body).toMatchObject({ pinned_version: 3, status: 'current' });

    // Another user's agent with no grant on the dependent gets the uniform denial.
    const stranger = await signIn(harness, 'dep-stranger@example.com');
    const strangerToken = await mintToken(harness, stranger.userId, ['curio:read', 'curio:write']);
    const noGrant = await agentRequest(harness, strangerToken, `/api/v1/artifacts/${dependent.slug}/dependencies`, {
      method: 'PUT',
      body: { source: source.slug, version: 3 },
    });
    expect(noGrant.status).toBe(403);
    expect(JSON.stringify(noGrant.body)).not.toContain(dependent.slug);
  });

  it('purges pins on both sides of the edge', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'dep-purge-owner@example.com');
    const source = await createArtifact(harness, owner);
    const dependent = await createArtifact(harness, owner);
    expect((await declare(harness, owner, dependent.slug, { source: source.slug })).status).toBe(200);
    // The same source pinned by a second dependent survives the first dependent's purge.
    const other = await createArtifact(harness, owner);
    expect((await declare(harness, owner, other.slug, { source: source.slug })).status).toBe(200);

    const purgeDependent = await webRequest(harness, owner, `/api/v1/artifacts/${dependent.slug}?permanent=true`, {
      method: 'DELETE',
    });
    expect(purgeDependent.status, JSON.stringify(purgeDependent.body)).toBe(200);
    expect(await pinRows(harness, 'artifact_id', dependent.id)).toBe(0);
    expect(await pinRows(harness, 'source_artifact_id', source.id)).toBe(1);

    const purgeSource = await webRequest(harness, owner, `/api/v1/artifacts/${source.slug}?permanent=true`, {
      method: 'DELETE',
    });
    expect(purgeSource.status).toBe(200);
    expect(await pinRows(harness, 'source_artifact_id', source.id)).toBe(0);
    expect((await listPins(harness, owner, other.slug)).dependencies).toEqual([]);
  });
});
