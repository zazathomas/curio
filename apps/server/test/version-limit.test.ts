/**
 * CM-8 per-artifact version lifecycle (`MAX_VERSIONS_PER_ARTIFACT` / `max_versions`).
 *
 * Normal artifacts roll forward automatically at their effective version cap (default 25,
 * configurable 1..100) with the deterministic prune order: automatic snapshots/refreshes,
 * then ordinary versions, then protected versions (pinned source, open proposal base, named
 * person version), keeping the newest undo window last. Artifacts under `legal_hold = true`
 * never prune history and instead reject writes past the cap with 422 `version_limit_reached`.
 */

import { afterEach, describe, expect, it } from 'vitest';
import { createHarness, testEnv, type Harness } from './helpers.js';
import { createArtifact, mintToken, signIn, webRequest, type Session } from './support.js';
import { loadConfig } from '../src/config.js';

let harness: Harness | undefined;
let rpcSeq = 0;

afterEach(async () => {
  if (harness) await harness.close();
  harness = undefined;
});

async function mcpCall(
  h: Harness,
  token: string,
  toolName: string,
  args: Record<string, unknown>,
): Promise<{ isError: boolean; data: Record<string, unknown> }> {
  const headers: Record<string, string> = {
    authorization: `Bearer ${token}`,
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
  };
  rpcSeq += 1;
  const initRes = await h.app.fetch(
    new Request('http://localhost:3000/mcp', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: rpcSeq,
        method: 'initialize',
        params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'version-test', version: '1.0' } },
      }),
    }),
  );
  expect(initRes.status).toBe(200);
  const sessionId = initRes.headers.get('mcp-session-id') as string;
  rpcSeq += 1;
  const callRes = await h.app.fetch(
    new Request('http://localhost:3000/mcp', {
      method: 'POST',
      headers: { ...headers, 'mcp-session-id': sessionId },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: rpcSeq,
        method: 'tools/call',
        params: { name: toolName, arguments: args },
      }),
    }),
  );
  expect(callRes.status).toBe(200);
  const parsed = JSON.parse(await callRes.text()) as {
    result: { isError?: boolean; structuredContent?: Record<string, unknown> };
  };
  return { isError: parsed.result.isError === true, data: parsed.result.structuredContent ?? {} };
}

async function versionNumbers(h: Harness, owner: Session, slug: string): Promise<number[]> {
  const view = await webRequest(h, owner, `/api/v1/artifacts/${slug}/versions`);
  expect(view.status, JSON.stringify(view.body)).toBe(200);
  return (view.body as { versions: { version: number }[] }).versions
    .map((entry) => entry.version)
    .sort((a, b) => a - b);
}

async function placeHold(h: Harness, ops: Session, slug: string, reason = 'Litigation hold'): Promise<void> {
  const res = await webRequest(h, ops, `/api/v1/admin/artifacts/${slug}/legal-hold`, {
    method: 'POST',
    body: { held: true, reason },
  });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
}

describe('MAX_VERSIONS_PER_ARTIFACT rolling lifecycle (CM-8)', () => {
  it('defaults to 0 in config (effective default 25) and rejects negative values', () => {
    expect(loadConfig(testEnv()).MAX_VERSIONS_PER_ARTIFACT).toBe(0);
    expect(() => loadConfig(testEnv({ MAX_VERSIONS_PER_ARTIFACT: '-1' }))).toThrow(/MAX_VERSIONS_PER_ARTIFACT/);
  });

  it('rolls forward cleanly across PUT, PATCH, restore, and collab snapshots while preserving the latest N versions', async () => {
    harness = await createHarness({ env: { MAX_VERSIONS_PER_ARTIFACT: '2' } });
    const owner = await signIn(harness, 'rolling-owner@example.com');
    const artifact = await createArtifact(harness, owner, { title: 'Rolling doc', content: '# v1\n' });

    // v2 via PUT
    const v2 = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}`, {
      method: 'PUT',
      body: { content: '# v2\n', parent_version: 1 },
    });
    expect(v2.status, JSON.stringify(v2.body)).toBe(200);
    expect((v2.body as { version: number }).version).toBe(2);

    // v3 via PUT rolls off v1, keeping [v2, v3]
    const v3 = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}`, {
      method: 'PUT',
      body: { content: '# v3\n', parent_version: 2 },
    });
    expect(v3.status, JSON.stringify(v3.body)).toBe(200);
    expect((v3.body as { version: number }).version).toBe(3);

    // v4 via PATCH rolls off v2, keeping [v3, v4]
    const v4 = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}`, {
      method: 'PATCH',
      body: { parent_version: 3, patches: [{ search: '# v3', replace: '# v4' }] },
    });
    expect(v4.status, JSON.stringify(v4.body)).toBe(200);
    expect((v4.body as { version: number }).version).toBe(4);

    // v5 via restore(v3) rolls off v3, keeping [v4, v5]
    const v5 = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/restore`, {
      method: 'POST',
      body: { version: 3 },
    });
    expect(v5.status, JSON.stringify(v5.body)).toBe(200);
    expect((v5.body as { version: number }).version).toBe(5);

    // v6 via collaborative snapshot rolls off v4, keeping [v5, v6]
    const row = await harness.repo.findArtifactBySlug(artifact.slug);
    expect(row).toBeTruthy();
    const snapVersion = await harness.curio.deps.artifacts.commitCollabSnapshot(row!, {
      content: '# v6\n',
      capabilities: [],
      changeNote: 'Collaborative snapshot',
      createdBy: null,
      createdVia: 'collab',
      actorType: 'system',
    });
    expect(snapVersion).toBe(6);
    expect(await versionNumbers(harness, owner, artifact.slug)).toEqual([5, 6]);
  });

  it('blocks pruning under legal_hold = true with 422 version_limit_reached on every write path', async () => {
    harness = await createHarness({ env: { MAX_VERSIONS_PER_ARTIFACT: '2', OPERATOR_EMAILS: 'ops@example.com' } });
    const ops = await signIn(harness, 'ops@example.com');
    const owner = await signIn(harness, 'hold-owner@example.com');
    const artifact = await createArtifact(harness, owner, { title: 'Held doc', content: '# v1\n' });

    const v2 = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}`, {
      method: 'PUT',
      body: { content: '# v2\n', parent_version: 1 },
    });
    expect(v2.status).toBe(200);

    // Operator places artifact under legal hold -> historical versions may never be pruned.
    await placeHold(harness, ops, artifact.slug);

    for (const write of [
      { method: 'PUT' as const, body: { content: '# v3\n', parent_version: 2 } },
      { method: 'PATCH' as const, body: { parent_version: 2, patches: [{ search: '# v2', replace: '# v3' }] } },
      { method: 'POST' as const, body: { version: 1 }, suffix: '/restore' },
    ]) {
      const attempt = await webRequest(
        harness,
        owner,
        `/api/v1/artifacts/${artifact.slug}${write.suffix ?? ''}`,
        { method: write.method, body: write.body },
      );
      expect(attempt.status, `${write.method} ${JSON.stringify(attempt.body)}`).toBe(422);
      const payload = attempt.body as { error: string; limit: number; current_versions: number };
      expect(payload.error).toBe('version_limit_reached');
      expect(payload.limit).toBe(2);
      expect(payload.current_versions).toBe(2);
    }

    const row = await harness.repo.findArtifactBySlug(artifact.slug);
    await expect(
      harness.curio.deps.artifacts.commitCollabSnapshot(row!, {
        content: '# v3\n',
        capabilities: [],
        changeNote: 'Collaborative snapshot',
        createdBy: null,
        createdVia: 'collab',
        actorType: 'system',
      }),
    ).rejects.toThrow(/MAX_VERSIONS_PER_ARTIFACT/);

    // Both v1 and v2 are intact.
    expect(await versionNumbers(harness, owner, artifact.slug)).toEqual([1, 2]);
  });

  it('re-checks legal_hold inside the prune transaction: a hold placed before pruning skips deletion', async () => {
    harness = await createHarness({ env: { OPERATOR_EMAILS: 'ops@example.com' } });
    const ops = await signIn(harness, 'ops@example.com');
    const owner = await signIn(harness, 'prune-race-owner@example.com');
    const artifact = await createArtifact(harness, owner, {
      title: 'Prune race doc',
      content: '# v1\n',
      max_versions: 2,
    });
    await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}`, {
      method: 'PUT',
      body: { content: '# v2\n', parent_version: 1 },
    });
    // Snapshot the artifact as a writer sees it before the hold is placed.
    const beforeHold = await harness.repo.findArtifactBySlug(artifact.slug);
    expect(beforeHold?.legalHold).toBe(false);
    await placeHold(harness, ops, artifact.slug);

    // The writer still believes it may roll the cap: the commit succeeds, but the prune
    // transaction sees the hold and must delete nothing.
    const snapVersion = await harness.curio.deps.artifacts.commitCollabSnapshot(beforeHold!, {
      content: '# v3 after hold\n',
      capabilities: [],
      changeNote: 'Collaborative snapshot',
      createdBy: null,
      createdVia: 'collab',
      actorType: 'system',
    });
    expect(snapVersion).toBe(3);
    expect(await versionNumbers(harness, owner, artifact.slug)).toEqual([1, 2, 3]);

    // The next write now sees the hold and is refused at the cap.
    const later = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}`, {
      method: 'PUT',
      body: { content: '# v4\n', parent_version: 3 },
    });
    expect(later.status).toBe(422);
    expect(later.body).toMatchObject({ error: 'version_limit_reached', current_versions: 3, limit: 2 });
  });

  it('defaults to rolling window 25, supports per-artifact override (1..100), and enforces ceiling 100', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'default-cap-owner@example.com');
    const artifact = await createArtifact(harness, owner, { title: 'Default rolling doc', content: '# v1\n' });

    const view = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}`);
    expect((view.body as { effective_max_versions: number }).effective_max_versions).toBe(25);

    // v2..v27 all succeed; only the latest 25 versions [v3..v27] are retained.
    for (let v = 2; v <= 27; v += 1) {
      const res = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}`, {
        method: 'PUT',
        body: { content: `# v${v}\n`, parent_version: v - 1 },
      });
      expect(res.status, `v${v} failed: ${JSON.stringify(res.body)}`).toBe(200);
    }
    expect(await versionNumbers(harness, owner, artifact.slug)).toEqual(
      Array.from({ length: 25 }, (_, index) => index + 3),
    );
    // GET versions is bounded by the cap and returns metadata only (no version bodies).
    const listed = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/versions`);
    expect((listed.body as { versions: Record<string, unknown>[] }).versions).toHaveLength(25);
    expect((listed.body as { versions: Record<string, unknown>[] }).versions[0]).toMatchObject({
      content: null,
      files: null,
    });

    // Rejects > 100 ceiling.
    const overCeiling = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/max-versions`, {
      method: 'PUT',
      body: { max_versions: 101 },
    });
    expect(overCeiling.status).toBe(400);

    // Raising to 30 allows retaining up to 30 versions.
    const raised = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/max-versions`, {
      method: 'PUT',
      body: { max_versions: 30 },
    });
    expect(raised.status, JSON.stringify(raised.body)).toBe(200);
    expect((raised.body as { effective_max_versions: number }).effective_max_versions).toBe(30);

    // Lowering below retained count still requires two-phase truncation confirmation (409).
    const lowerBlocked = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/max-versions`, {
      method: 'PUT',
      body: { max_versions: 20 },
    });
    expect(lowerBlocked.status).toBe(409);
    expect(lowerBlocked.body).toMatchObject({ error: 'truncation_required', target_limit: 20, excess_count: 5 });
    expect((lowerBlocked.body as { versions_to_remove: number[] }).versions_to_remove).toEqual([3, 4, 5, 6, 7]);
  });

  it('clamps an operator policy above the ceiling to 100', async () => {
    harness = await createHarness({ env: { MAX_VERSIONS_PER_ARTIFACT: '10000' } });
    const owner = await signIn(harness, 'policy-ceiling-owner@example.com');
    const artifact = await createArtifact(harness, owner, { title: 'Policy ceiling doc', content: '# v1\n' });
    const view = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}`);
    expect((view.body as { max_versions: number | null; effective_max_versions: number })).toMatchObject({
      max_versions: null,
      effective_max_versions: 100,
    });
  });

  it('prunes an older automatic snapshot before an older ordinary version', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'prune-order-owner@example.com');
    const artifact = await createArtifact(harness, owner, {
      title: 'Prune order doc',
      content: '# v1\n',
      max_versions: 5,
    });

    let row = await harness.repo.findArtifactBySlug(artifact.slug);
    expect(
      await harness.curio.deps.artifacts.commitCollabSnapshot(row!, {
        content: '# v2 automatic\n',
        capabilities: [],
        changeNote: 'Collaborative snapshot',
        createdBy: null,
        createdVia: 'collab',
        actorType: 'system',
      }),
    ).toBe(2);

    const v3 = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}`, {
      method: 'PUT',
      body: { content: '# v3\n', parent_version: 2 },
    });
    expect(v3.status, JSON.stringify(v3.body)).toBe(200);

    row = await harness.repo.findArtifactBySlug(artifact.slug);
    expect(
      await harness.curio.deps.artifacts.commitCollabSnapshot(row!, {
        content: '# v4 automatic\n',
        capabilities: [],
        changeNote: 'Collaborative snapshot',
        createdBy: null,
        createdVia: 'collab',
        actorType: 'system',
      }),
    ).toBe(4);

    const v5 = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}`, {
      method: 'PUT',
      body: { content: '# v5\n', parent_version: 4 },
    });
    expect(v5.status, JSON.stringify(v5.body)).toBe(200);
    const v6 = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}`, {
      method: 'PUT',
      body: { content: '# v6\n', parent_version: 5 },
    });
    expect(v6.status, JSON.stringify(v6.body)).toBe(200);

    // v2 (automatic, outside the undo window) goes before the older ordinary v1; recent
    // versions v4 and v5 stay in the undo window.
    expect(await versionNumbers(harness, owner, artifact.slug)).toEqual([1, 3, 4, 5, 6]);
  });

  it('keeps pinned, open-proposal-base, and named versions over ordinary history', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'protected-versions-owner@example.com');
    const artifact = await createArtifact(harness, owner, {
      title: 'Protected history',
      content: '# v1\n',
      max_versions: 5,
    });

    // v2 is a person's named version; v3..v5 are ordinary.
    let row = await harness.repo.findArtifactBySlug(artifact.slug);
    expect(
      await harness.curio.deps.artifacts.commitCollabSnapshot(row!, {
        content: '# v2 named\n',
        capabilities: [],
        changeNote: `Named version saved by ${owner.email}`,
        createdBy: owner.userId,
        createdVia: 'web',
        actorType: 'human',
      }),
    ).toBe(2);
    for (let version = 3; version <= 5; version += 1) {
      const res = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}`, {
        method: 'PUT',
        body: { content: `# v${version}\n`, parent_version: version - 1 },
      });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
    }

    // Protect v1 with a declared pin and an open proposal base.
    const dependent = await createArtifact(harness, owner, { title: 'Dependent doc', content: '# dep\n' });
    const pinned = await webRequest(harness, owner, `/api/v1/artifacts/${dependent.slug}/dependencies`, {
      method: 'PUT',
      body: { source: artifact.slug, version: 1 },
    });
    expect(pinned.status, JSON.stringify(pinned.body)).toBe(200);
    const proposal = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/proposals`, {
      method: 'POST',
      body: { base_version: 1, content: '# staged proposal\n' },
    });
    expect(proposal.status, JSON.stringify(proposal.body)).toBe(201);

    for (let version = 6; version <= 7; version += 1) {
      const res = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}`, {
        method: 'PUT',
        body: { content: `# v${version}\n`, parent_version: version - 1 },
      });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
    }
    // Newer ordinary v3 and v4 were removed first; older protected v1 and named v2 survived.
    expect(await versionNumbers(harness, owner, artifact.slug)).toEqual([1, 2, 5, 6, 7]);
    row = await harness.repo.findArtifactBySlug(artifact.slug);
    expect(row?.currentVersion).toBe(7);
  });

  it('treats protection as a preference: a pin cannot grow storage past the limit', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'protection-preference-owner@example.com');
    const artifact = await createArtifact(harness, owner, {
      title: 'Bounded by preference',
      content: '# v1\n',
      max_versions: 2,
    });
    await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}`, {
      method: 'PUT',
      body: { content: '# v2\n', parent_version: 1 },
    });
    const dependent = await createArtifact(harness, owner, { title: 'Pinner', content: '# pinner\n' });
    const pinned = await webRequest(harness, owner, `/api/v1/artifacts/${dependent.slug}/dependencies`, {
      method: 'PUT',
      body: { source: artifact.slug, version: 1 },
    });
    expect(pinned.status, JSON.stringify(pinned.body)).toBe(200);

    const v3 = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}`, {
      method: 'PUT',
      body: { content: '# v3\n', parent_version: 2 },
    });
    expect(v3.status, JSON.stringify(v3.body)).toBe(200);
    // The pinned v1 is the only candidate outside the undo window, so it is still removed.
    expect(await versionNumbers(harness, owner, artifact.slug)).toEqual([2, 3]);
  });

  it('409 lists the exact selection and a stale expected_versions confirmation answers 409 again', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'expected-versions-owner@example.com');
    const artifact = await createArtifact(harness, owner, { title: 'Confirm set', content: '# v1\n' });
    for (let version = 2; version <= 5; version += 1) {
      const res = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}`, {
        method: 'PUT',
        body: { content: `# v${version}\n`, parent_version: version - 1 },
      });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
    }

    const first = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/max-versions`, {
      method: 'PUT',
      body: { max_versions: 3 },
    });
    expect(first.status).toBe(409);
    expect(first.body).toMatchObject({ error: 'truncation_required', excess_count: 2 });
    const firstSet = (first.body as { versions_to_remove: number[] }).versions_to_remove;
    expect(firstSet).toEqual([1, 2]);

    // A pin added between the warning and the confirmation changes the selection: v1 is now
    // protected, so v2 and v3 are the versions that would be removed.
    const dependent = await createArtifact(harness, owner, { title: 'Confirmation pinner', content: '# dep\n' });
    const pinned = await webRequest(harness, owner, `/api/v1/artifacts/${dependent.slug}/dependencies`, {
      method: 'PUT',
      body: { source: artifact.slug, version: 1 },
    });
    expect(pinned.status, JSON.stringify(pinned.body)).toBe(200);

    const stale = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/max-versions`, {
      method: 'PUT',
      body: { max_versions: 3, truncate: true, expected_versions: firstSet },
    });
    expect(stale.status).toBe(409);
    expect(stale.body).toMatchObject({ error: 'truncation_required', current_count: 5, target_limit: 3 });
    expect((stale.body as { versions_to_remove: number[] }).versions_to_remove).toEqual([2, 3]);
    expect(await versionNumbers(harness, owner, artifact.slug)).toEqual([1, 2, 3, 4, 5]);
    expect((await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}`)).body).toMatchObject({
      max_versions: null,
      effective_max_versions: 25,
    });

    const confirmed = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/max-versions`, {
      method: 'PUT',
      body: { max_versions: 3, truncate: true, expected_versions: [2, 3] },
    });
    expect(confirmed.status, JSON.stringify(confirmed.body)).toBe(200);
    expect((confirmed.body as { truncated_versions: number[] }).truncated_versions).toEqual([2, 3]);
    expect(await versionNumbers(harness, owner, artifact.slug)).toEqual([1, 4, 5]);
  });

  it('refuses lowering under legal_hold for REST and curio_set_governance, re-checks the hold, and allows raising', async () => {
    harness = await createHarness({ env: { OPERATOR_EMAILS: 'ops@example.com' } });
    const ops = await signIn(harness, 'ops@example.com');
    const owner = await signIn(harness, 'hold-lower-owner@example.com');
    const artifact = await createArtifact(harness, owner, {
      title: 'Held version limit',
      content: '# v1\n',
      max_versions: 5,
    });
    for (let version = 2; version <= 5; version += 1) {
      const res = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}`, {
        method: 'PUT',
        body: { content: `# v${version}\n`, parent_version: version - 1 },
      });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
    }

    // Warning first; then the operator places the hold before the confirmation arrives.
    const warning = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/max-versions`, {
      method: 'PUT',
      body: { max_versions: 2 },
    });
    expect(warning.status).toBe(409);
    const warnedSet = (warning.body as { versions_to_remove: number[] }).versions_to_remove;
    await placeHold(harness, ops, artifact.slug, 'Litigation hold #9');

    const confirmed = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/max-versions`, {
      method: 'PUT',
      body: { max_versions: 2, truncate: true, expected_versions: warnedSet },
    });
    expect(confirmed.status).toBe(409);
    expect(confirmed.body).toMatchObject({
      error: 'legal_hold',
      slug: artifact.slug,
      legal_hold_reason: 'Litigation hold #9',
    });
    expect(await versionNumbers(harness, owner, artifact.slug)).toEqual([1, 2, 3, 4, 5]);
    expect((await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}`)).body).toMatchObject({
      max_versions: 5,
      effective_max_versions: 5,
    });
    const refusedAudit = await harness.repo.listAudit({
      artifactId: artifact.id,
      action: 'artifact.max_versions_refused',
    });
    expect(refusedAudit.length).toBeGreaterThanOrEqual(1);
    expect(refusedAudit[0]?.details).toMatchObject({
      slug: artifact.slug,
      max_versions: 2,
      target_limit: 2,
      legal_hold: true,
      legal_hold_reason: 'Litigation hold #9',
    });

    // Even an unconfirmed lowering that would delete versions is refused while held.
    const unconfirmed = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/max-versions`, {
      method: 'PUT',
      body: { max_versions: 2 },
    });
    expect(unconfirmed.status).toBe(409);
    expect((unconfirmed.body as { error: string }).error).toBe('legal_hold');

    // Raising the limit stays allowed under hold (and lowering without any deletion too).
    const raised = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/max-versions`, {
      method: 'PUT',
      body: { max_versions: 10 },
    });
    expect(raised.status, JSON.stringify(raised.body)).toBe(200);
    expect((raised.body as { effective_max_versions: number }).effective_max_versions).toBe(10);
    const lowerNoDelete = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/max-versions`, {
      method: 'PUT',
      body: { max_versions: 5 },
    });
    expect(lowerNoDelete.status, JSON.stringify(lowerNoDelete.body)).toBe(200);
    expect((lowerNoDelete.body as { effective_max_versions: number }).effective_max_versions).toBe(5);
    expect(await versionNumbers(harness, owner, artifact.slug)).toEqual([1, 2, 3, 4, 5]);

    // curio_set_governance refuses with the same 409 legal_hold and still allows raising.
    const token = await mintToken(harness, owner.userId, ['curio:read', 'curio:share']);
    const mcpLower = await mcpCall(harness, token, 'curio_set_governance', {
      artifact: artifact.slug,
      max_versions: 2,
      truncate: true,
    });
    expect(mcpLower.isError).toBe(true);
    expect(mcpLower.data).toMatchObject({ error: 'legal_hold', slug: artifact.slug });
    expect(await versionNumbers(harness, owner, artifact.slug)).toEqual([1, 2, 3, 4, 5]);

    const mcpRaise = await mcpCall(harness, token, 'curio_set_governance', {
      artifact: artifact.slug,
      max_versions: 12,
    });
    expect(mcpRaise.isError).toBe(false);
    expect(mcpRaise.data).toMatchObject({ slug: artifact.slug, max_versions: 12, effective_max_versions: 12 });
  });
});
