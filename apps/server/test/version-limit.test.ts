/**
 * CM-8 per-artifact version lifecycle (`MAX_VERSIONS_PER_ARTIFACT` / `max_versions`).
 *
 * Normal artifacts roll forward automatically at their effective version cap (default 5,
 * configurable 1..20) by pruning the oldest non-current version on PUT, PATCH, restore,
 * and collaborative snapshots. Artifacts under `legal_hold = true` never prune history and
 * instead reject writes past the cap with 422 `version_limit_reached`.
 */

import { afterEach, describe, expect, it } from 'vitest';
import { createHarness, testEnv, type Harness } from './helpers.js';
import { createArtifact, signIn, webRequest } from './support.js';
import { loadConfig } from '../src/config.js';

let harness: Harness | undefined;
afterEach(async () => {
  if (harness) await harness.close();
  harness = undefined;
});

describe('MAX_VERSIONS_PER_ARTIFACT rolling lifecycle (CM-8)', () => {
  it('defaults to 0 in config (effective 5) and rejects negative values', () => {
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

    const view = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/versions`);
    const kept = (view.body as { versions: { version: number }[] }).versions.map((entry) => entry.version).sort((a, b) => a - b);
    expect(kept).toEqual([5, 6]);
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
    const holdRes = await webRequest(harness, ops, `/api/v1/admin/artifacts/${artifact.slug}/legal-hold`, {
      method: 'POST',
      body: { held: true },
    });
    expect(holdRes.status, JSON.stringify(holdRes.body)).toBe(200);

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
    const view = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/versions`);
    expect((view.body as { versions: { version: number }[] }).versions).toHaveLength(2);
  });

  it('defaults to rolling window 5, supports per-artifact override (1..20), and enforces ceiling 20', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'default-cap-owner@example.com');
    const artifact = await createArtifact(harness, owner, { title: 'Default rolling doc', content: '# v1\n' });

    // v2..v7 all succeed; only the latest 5 versions [v3..v7] are retained.
    for (let v = 2; v <= 7; v += 1) {
      const res = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}`, {
        method: 'PUT',
        body: { content: `# v${v}\n`, parent_version: v - 1 },
      });
      expect(res.status, `v${v} failed: ${JSON.stringify(res.body)}`).toBe(200);
    }
    const afterDefault = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/versions`);
    const retained = (afterDefault.body as { versions: { version: number }[] }).versions.map((v) => v.version).sort((a, b) => a - b);
    expect(retained).toEqual([3, 4, 5, 6, 7]);

    // Rejects > 20 ceiling.
    const overCeiling = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/max-versions`, {
      method: 'PUT',
      body: { max_versions: 21 },
    });
    expect(overCeiling.status).toBe(400);

    // Raising to 7 allows retaining 7 versions.
    const raised = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/max-versions`, {
      method: 'PUT',
      body: { max_versions: 7 },
    });
    expect(raised.status, JSON.stringify(raised.body)).toBe(200);
    expect((raised.body as { effective_max_versions: number }).effective_max_versions).toBe(7);

    // Lowering below retained count still requires two-phase truncation confirmation (409).
    const lowerBlocked = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/max-versions`, {
      method: 'PUT',
      body: { max_versions: 3 },
    });
    expect(lowerBlocked.status).toBe(409);
  });
});
