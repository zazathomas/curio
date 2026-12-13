/**
 * Optional 24-hour idempotency for proposal actions (create, merge, reject, reapply).
 *
 * These suites call the services directly (route rollout comes later) and assert that retries —
 * including concurrent ones — commit one proposal or one resolution with one merged version and
 * exactly one set of side effects. Reusing a key with different input is a 409, and a revoked
 * caller or a mutated reference fails closed. Merges publish through `ArtifactService.update`
 * and then commit their replay record with the resolution, so the attempt that loses the
 * version race replays the winner instead of failing.
 */

import { sql } from 'drizzle-orm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Actor } from '../src/context.js';
import type { CreateProposalInput, ReapplyProposalInput } from '@curio/shared';
import { Repo } from '../src/db/repo.js';
import { IDEMPOTENCY_TTL_MS } from '../src/services/idempotency.js';
import { ProposalService } from '../src/services/proposals.js';
import { createHarness, type Harness } from './helpers.js';
import { createArtifact, grant, signIn, type Session } from './support.js';

/** The app deps do not expose the proposal service yet, so build the same instance here. */
type RetryHarness = Harness & { proposals: ProposalService };

async function createRetryHarness(): Promise<RetryHarness> {
  const h = await createHarness();
  return Object.assign(h, {
    proposals: new ProposalService({
      repo: h.repo,
      policy: h.curio.deps.policy,
      broker: h.curio.deps.broker,
      artifacts: h.curio.deps.artifacts,
      logger: h.curio.deps.logger,
      baseUrl: h.config.baseUrl,
      config: h.config,
      metrics: h.curio.deps.metrics,
    }),
  });
}

let harness: RetryHarness | undefined;
afterEach(async () => {
  if (harness) await harness.close();
  harness = undefined;
});

async function webActor(h: Harness, session: Session): Promise<Actor> {
  return {
    kind: 'human',
    userId: session.userId,
    email: session.email,
    user: (await h.repo.findUserById(session.userId)) ?? null,
    scopes: [],
    artifactScope: null,
    tokenId: null,
    tokenName: null,
    sessionId: null,
    clientSessionId: null,
    clientName: 'web',
    via: 'web',
    authSource: 'session',
    ip: null,
    userAgent: null,
  };
}

async function countVersions(h: Harness, artifactId: string): Promise<number> {
  const rows = await h.db.all<{ count: number | string }>(
    sql`SELECT COUNT(*) AS count FROM artifact_versions WHERE artifact_id = ${artifactId}`,
  );
  return Number(rows[0]?.count ?? 0);
}

async function stage(
  h: RetryHarness,
  actor: Actor,
  slug: string,
  input: CreateProposalInput,
  idempotencyKey?: string,
): Promise<{ id: string; baseVersion: number }> {
  const result = await h.proposals.create(actor, slug, input, idempotencyKey);
  return { id: result.proposal.id, baseVersion: result.proposal.base_version };
}

describe('proposal create retries', () => {
  it('replays a lost response without a second proposal, broker event or audit row', async () => {
    harness = await createRetryHarness();
    const owner = await signIn(harness, 'proposal-retry-create-owner@example.com');
    const artifact = await createArtifact(harness, owner, { title: 'Create retry', content: '# v1\n' });
    const contributor = await signIn(harness, 'proposal-retry-create@example.com');
    await grant(harness, artifact.id, contributor.email, 'contributor');
    const actor = await webActor(harness, contributor);
    const publish = vi.spyOn(harness.curio.deps.broker, 'publish');
    const input = { base_version: 1, title: 'Sharpen the intro', content: '# v2 proposed\n' } as const;

    const first = await harness.proposals.create(actor, artifact.slug, input, 'proposal-create-key');
    const publishCalls = publish.mock.calls.length;
    const second = await harness.proposals.create(actor, artifact.slug, input, 'proposal-create-key');

    expect(second.proposal.id).toBe(first.proposal.id);
    expect(await harness.repo.countProposals(artifact.id)).toBe(1);
    expect(await harness.repo.listAudit({ artifactId: artifact.id, action: 'proposal.created' })).toHaveLength(1);
    expect(publish.mock.calls.length).toBe(publishCalls);
    expect(publishCalls).toBeGreaterThan(0);
    const record = await harness.repo.findIdempotencyRecord(
      contributor.userId,
      'proposal.create',
      'proposal-create-key',
    );
    expect(record).toBeTruthy();
    expect(record!.expiresAt - record!.createdAt).toBe(IDEMPOTENCY_TTL_MS);
  });

  it('commits one proposal under concurrent retries', async () => {
    harness = await createRetryHarness();
    const owner = await signIn(harness, 'proposal-retry-race-owner@example.com');
    const artifact = await createArtifact(harness, owner, { title: 'Create race', content: '# v1\n' });
    const contributor = await signIn(harness, 'proposal-retry-race@example.com');
    await grant(harness, artifact.id, contributor.email, 'contributor');
    const actor = await webActor(harness, contributor);
    const input = { base_version: 1, content: '# v2 race\n' } as const;

    const [first, second] = await Promise.all([
      harness.proposals.create(actor, artifact.slug, input, 'proposal-create-race-key'),
      harness.proposals.create(actor, artifact.slug, input, 'proposal-create-race-key'),
    ]);

    expect(second.proposal.id).toBe(first.proposal.id);
    expect(await harness.repo.countProposals(artifact.id)).toBe(1);
    expect(await harness.repo.listAudit({ artifactId: artifact.id, action: 'proposal.created' })).toHaveLength(1);
  });

  it('answers 409 when the same key carries a different payload', async () => {
    harness = await createRetryHarness();
    const owner = await signIn(harness, 'proposal-retry-mismatch-owner@example.com');
    const artifact = await createArtifact(harness, owner, { title: 'Create mismatch', content: '# v1\n' });
    const actor = await webActor(harness, owner);

    await harness.proposals.create(
      actor,
      artifact.slug,
      { base_version: 1, content: '# proposed one\n' },
      'proposal-create-mismatch-key',
    );
    await expect(
      harness.proposals.create(
        actor,
        artifact.slug,
        { base_version: 1, content: '# proposed two\n' },
        'proposal-create-mismatch-key',
      ),
    ).rejects.toMatchObject({ status: 409, code: 'idempotency_mismatch' });
    expect(await harness.repo.countProposals(artifact.id)).toBe(1);
  });

  it('denies a replay once the author loses propose access', async () => {
    harness = await createRetryHarness();
    const owner = await signIn(harness, 'proposal-retry-revoke-owner@example.com');
    const artifact = await createArtifact(harness, owner, { title: 'Create revoke', content: '# v1\n' });
    const contributor = await signIn(harness, 'proposal-retry-revoke@example.com');
    await grant(harness, artifact.id, contributor.email, 'contributor');
    const actor = await webActor(harness, contributor);
    const input = { base_version: 1, content: '# kept\n' } as const;

    await harness.proposals.create(actor, artifact.slug, input, 'proposal-create-revoked-key');
    await harness.repo.revokeGrant(artifact.id, contributor.email, Date.now());

    await expect(
      harness.proposals.create(actor, artifact.slug, input, 'proposal-create-revoked-key'),
    ).rejects.toMatchObject({ status: 403, code: 'access_denied' });
  });

  it('denies a replay from a credential that cannot reach the artifact', async () => {
    harness = await createRetryHarness();
    const owner = await signIn(harness, 'proposal-retry-scope-owner@example.com');
    const artifact = await createArtifact(harness, owner, { title: 'Create scope', content: '# v1\n' });
    const actor = await webActor(harness, owner);
    const input = { base_version: 1, content: '# scoped\n' } as const;

    await harness.proposals.create(actor, artifact.slug, input, 'proposal-create-scope-key');
    await expect(
      harness.proposals.create(
        { ...actor, artifactScope: ['some-other-artifact'] },
        artifact.slug,
        input,
        'proposal-create-scope-key',
      ),
    ).rejects.toMatchObject({ status: 403, code: 'artifact_scope_violation' });
  });
});

describe('proposal reject retries', () => {
  it('replays a rejection without a second broker event or audit row', async () => {
    harness = await createRetryHarness();
    const owner = await signIn(harness, 'proposal-reject-owner@example.com');
    const artifact = await createArtifact(harness, owner, { title: 'Reject retry', content: '# v1\n' });
    const ownerActor = await webActor(harness, owner);
    const proposal = await stage(harness, ownerActor, artifact.slug, { base_version: 1, content: '# proposed\n' });
    const publish = vi.spyOn(harness.curio.deps.broker, 'publish');

    const first = await harness.proposals.reject(ownerActor, artifact.slug, proposal.id, 'Not now', 'reject-key');
    const publishCalls = publish.mock.calls.length;
    const second = await harness.proposals.reject(ownerActor, artifact.slug, proposal.id, 'Not now', 'reject-key');

    expect(second.proposal.id).toBe(first.proposal.id);
    expect(second.proposal.status).toBe('rejected');
    expect(publish.mock.calls.length).toBe(publishCalls);
    expect(await harness.repo.listAudit({ artifactId: artifact.id, action: 'proposal.rejected' })).toHaveLength(1);
    const record = await harness.repo.findIdempotencyRecord(owner.userId, 'proposal.reject', 'reject-key');
    expect(record?.inputHash).toBeTruthy();
  });

  it('resolves one rejection under concurrent retries', async () => {
    harness = await createRetryHarness();
    const owner = await signIn(harness, 'proposal-reject-race-owner@example.com');
    const artifact = await createArtifact(harness, owner, { title: 'Reject race', content: '# v1\n' });
    const ownerActor = await webActor(harness, owner);
    const proposal = await stage(harness, ownerActor, artifact.slug, { base_version: 1, content: '# proposed\n' });

    const [first, second] = await Promise.all([
      harness.proposals.reject(ownerActor, artifact.slug, proposal.id, 'one', 'reject-race-key'),
      harness.proposals.reject(ownerActor, artifact.slug, proposal.id, 'one', 'reject-race-key'),
    ]);

    expect(second.proposal.status).toBe('rejected');
    expect(first.proposal.status).toBe('rejected');
    expect(await harness.repo.listAudit({ artifactId: artifact.id, action: 'proposal.rejected' })).toHaveLength(1);
  });

  it('answers 409 when the same key carries a different reason', async () => {
    harness = await createRetryHarness();
    const owner = await signIn(harness, 'proposal-reject-mismatch-owner@example.com');
    const artifact = await createArtifact(harness, owner, { title: 'Reject mismatch', content: '# v1\n' });
    const ownerActor = await webActor(harness, owner);
    const proposal = await stage(harness, ownerActor, artifact.slug, { base_version: 1, content: '# proposed\n' });

    await harness.proposals.reject(ownerActor, artifact.slug, proposal.id, 'one', 'reject-mismatch-key');
    await expect(
      harness.proposals.reject(ownerActor, artifact.slug, proposal.id, 'two', 'reject-mismatch-key'),
    ).rejects.toMatchObject({ status: 409, code: 'idempotency_mismatch' });
  });

  it('denies a replay once the reviewer loses access', async () => {
    harness = await createRetryHarness();
    const owner = await signIn(harness, 'proposal-reject-revoke-owner@example.com');
    const artifact = await createArtifact(harness, owner, { title: 'Reject revoke', content: '# v1\n' });
    const ownerActor = await webActor(harness, owner);
    const proposal = await stage(harness, ownerActor, artifact.slug, { base_version: 1, content: '# proposed\n' });
    const reviewer = await signIn(harness, 'proposal-reject-revoke@example.com');
    await grant(harness, artifact.id, reviewer.email, 'editor');
    const reviewerActor = await webActor(harness, reviewer);

    await harness.proposals.reject(reviewerActor, artifact.slug, proposal.id, 'no', 'reject-revoked-key');
    await harness.repo.revokeGrant(artifact.id, reviewer.email, Date.now());
    await expect(
      harness.proposals.reject(reviewerActor, artifact.slug, proposal.id, 'no', 'reject-revoked-key'),
    ).rejects.toMatchObject({ status: 403, code: 'access_denied' });
  });
});

describe('proposal merge retries', () => {
  it('replays a merge once, keeping one version, one resolution and one audit row', async () => {
    harness = await createRetryHarness();
    const owner = await signIn(harness, 'proposal-merge-owner@example.com');
    const artifact = await createArtifact(harness, owner, { title: 'Merge retry', content: '# v1\n' });
    const ownerActor = await webActor(harness, owner);
    const proposal = await stage(harness, ownerActor, artifact.slug, {
      base_version: 1,
      title: 'Publish the revision',
      content: '# v2 merged\n',
    });

    const first = await harness.proposals.merge(ownerActor, artifact.slug, proposal.id, {}, 'merge-key');
    const second = await harness.proposals.merge(ownerActor, artifact.slug, proposal.id, {}, 'merge-key');

    expect(first.version).toBe(2);
    expect(second.version).toBe(2);
    expect(second.proposal.status).toBe('merged');
    expect(second.proposal.merged_version).toBe(2);
    expect(second.change_note).toBe(first.change_note);
    expect(await countVersions(harness, artifact.id)).toBe(2);
    expect(await harness.repo.listAudit({ artifactId: artifact.id, action: 'proposal.merged' })).toHaveLength(1);
    expect(await harness.repo.listAudit({ artifactId: artifact.id, action: 'artifact.updated' })).toHaveLength(1);
    const version = await harness.repo.findVersion(artifact.id, 2);
    expect(version?.content).toBe('# v2 merged\n');
  });

  it('merges one version under concurrent retries', async () => {
    harness = await createRetryHarness();
    const owner = await signIn(harness, 'proposal-merge-race-owner@example.com');
    const artifact = await createArtifact(harness, owner, { title: 'Merge race', content: '# v1\n' });
    const ownerActor = await webActor(harness, owner);
    const proposal = await stage(harness, ownerActor, artifact.slug, {
      base_version: 1,
      content: '# v2 race\n',
    });

    const [first, second] = await Promise.all([
      harness.proposals.merge(ownerActor, artifact.slug, proposal.id, {}, 'merge-race-key'),
      harness.proposals.merge(ownerActor, artifact.slug, proposal.id, {}, 'merge-race-key'),
    ]);

    expect(first.version).toBe(2);
    expect(second.version).toBe(2);
    expect(await countVersions(harness, artifact.id)).toBe(2);
    expect(await harness.repo.listAudit({ artifactId: artifact.id, action: 'proposal.merged' })).toHaveLength(1);
    expect(await harness.repo.listAudit({ artifactId: artifact.id, action: 'artifact.updated' })).toHaveLength(1);
    const proposals = await harness.repo.listProposals(artifact.id);
    expect(proposals.filter((row) => row.status === 'merged')).toHaveLength(1);
  });

  it.each(['proposal read', 'publish preflight'])('replays a winner committed just before the %s', async (point) => {
    harness = await createRetryHarness();
    const h = harness;
    const owner = await signIn(h, 'merge-interleaving@example.com');
    const artifact = await createArtifact(h, owner, { content: '# v1' });
    const actor = await webActor(h, owner);
    const proposal = await stage(h, actor, artifact.slug, { base_version: 1, content: '# v2' });
    const merge = () => h.proposals.merge(actor, artifact.slug, proposal.id, {}, 'same-merge');
    // The outer call has already observed an empty retry ledger. Finish a second call in
    // the gap before either read, rather than relying on pool or scheduler timing.
    if (point === 'proposal read') {
      const find = h.repo.findProposal.bind(h.repo);
      vi.spyOn(h.repo, 'findProposal').mockImplementationOnce(async (id) => {
        await merge();
        return find(id);
      });
    } else {
      const artifacts = h.curio.deps.artifacts;
      const update = artifacts.update.bind(artifacts);
      vi.spyOn(artifacts, 'update').mockImplementationOnce(async (...args) => {
        await merge();
        return update(...args);
      });
    }
    expect((await merge()).version).toBe(2);
    expect(await countVersions(h, artifact.id)).toBe(2);
    expect(await h.repo.listAudit({ artifactId: artifact.id, action: 'proposal.merged' })).toHaveLength(1);
    await expect(h.proposals.merge(actor, artifact.slug, proposal.id, {}, 'other-merge'))
      .rejects.toMatchObject({ code: 'proposal_not_open' });
  });

  it('rolls the version, resolution and retry claim back when the proposal cannot be resolved', async () => {
    harness = await createRetryHarness();
    const owner = await signIn(harness, 'proposal-merge-rollback-owner@example.com');
    const artifact = await createArtifact(harness, owner, { title: 'Merge rollback', content: '# v1\n' });
    const ownerActor = await webActor(harness, owner);
    const proposal = await stage(harness, ownerActor, artifact.slug, {
      base_version: 1,
      content: '# v2 rollback\n',
    });

    // The resolution races a reviewer who resolved the proposal first: the version row, the
    // claim and the resolution must all roll back together, with no side effects.
    const resolve = vi.spyOn(Repo.prototype, 'resolveProposal').mockResolvedValueOnce(false);
    await expect(
      harness.proposals.merge(ownerActor, artifact.slug, proposal.id, {}, 'merge-rollback-key'),
    ).rejects.toMatchObject({ status: 409, code: 'proposal_not_open' });
    resolve.mockRestore();

    expect(await countVersions(harness, artifact.id)).toBe(1);
    expect((await harness.repo.findProposal(proposal.id))?.status).toBe('open');
    expect(
      await harness.repo.findIdempotencyRecord(owner.userId, 'proposal.merge', 'merge-rollback-key'),
    ).toBeUndefined();
    expect(await harness.repo.listAudit({ artifactId: artifact.id, action: 'artifact.updated' })).toHaveLength(0);
    expect(await harness.repo.listAudit({ artifactId: artifact.id, action: 'proposal.merged' })).toHaveLength(0);

    // The rolled-back claim leaves the key usable, and the retry commits exactly one version.
    const retried = await harness.proposals.merge(ownerActor, artifact.slug, proposal.id, {}, 'merge-rollback-key');
    expect(retried.version).toBe(2);
    expect(await countVersions(harness, artifact.id)).toBe(2);
  });

  it('refuses to let one key merge proposals on two artifacts', async () => {
    harness = await createRetryHarness();
    const owner = await signIn(harness, 'proposal-merge-cross-owner@example.com');
    const first = await createArtifact(harness, owner, { title: 'Cross target A', content: '# a1\n' });
    const second = await createArtifact(harness, owner, { title: 'Cross target B', content: '# b1\n' });
    const ownerActor = await webActor(harness, owner);
    const firstProposal = await stage(harness, ownerActor, first.slug, { base_version: 1, content: '# a2\n' });
    const secondProposal = await stage(harness, ownerActor, second.slug, { base_version: 1, content: '# b2\n' });

    const outcomes = await Promise.allSettled([
      harness.proposals.merge(ownerActor, first.slug, firstProposal.id, {}, 'merge-cross-target-key'),
      harness.proposals.merge(ownerActor, second.slug, secondProposal.id, {}, 'merge-cross-target-key'),
    ]);

    expect(outcomes.filter((outcome) => outcome.status === 'fulfilled')).toHaveLength(1);
    const rejected = outcomes.filter((outcome) => outcome.status === 'rejected');
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toMatchObject({
      status: 409,
      code: 'idempotency_mismatch',
    });

    // One original version per artifact plus exactly one merged version, and one resolution.
    const versions = (await countVersions(harness, first.id)) + (await countVersions(harness, second.id));
    expect(versions).toBe(3);
    expect(await harness.repo.listAudit({ action: 'proposal.merged' })).toHaveLength(1);
    const statuses = [
      (await harness.repo.findProposal(firstProposal.id))?.status,
      (await harness.repo.findProposal(secondProposal.id))?.status,
    ];
    expect(statuses.filter((status) => status === 'merged')).toHaveLength(1);
    expect(statuses.filter((status) => status === 'open')).toHaveLength(1);
  });

  it('resolves a proposal identical to the live version without minting a version', async () => {
    harness = await createRetryHarness();
    const owner = await signIn(harness, 'proposal-merge-noop-owner@example.com');
    const artifact = await createArtifact(harness, owner, { title: 'Merge noop', content: '# v1\n' });
    const ownerActor = await webActor(harness, owner);
    const proposal = await stage(harness, ownerActor, artifact.slug, { base_version: 1, content: '# v1\n' });

    const merged = await harness.proposals.merge(ownerActor, artifact.slug, proposal.id, {}, 'merge-noop-key');
    expect(merged.version).toBe(1);
    expect(merged.proposal.status).toBe('merged');
    expect(merged.proposal.merged_version).toBe(1);
    expect(await countVersions(harness, artifact.id)).toBe(1);

    // The replay finds the same committed resolution and creates nothing new.
    const replayed = await harness.proposals.merge(ownerActor, artifact.slug, proposal.id, {}, 'merge-noop-key');
    expect(replayed.version).toBe(1);
    expect(await harness.repo.listAudit({ artifactId: artifact.id, action: 'proposal.merged' })).toHaveLength(1);
  });

  it('answers 409 when the same key names a different proposal', async () => {
    harness = await createRetryHarness();
    const owner = await signIn(harness, 'proposal-merge-mismatch-owner@example.com');
    const artifact = await createArtifact(harness, owner, { title: 'Merge mismatch', content: '# v1\n' });
    const ownerActor = await webActor(harness, owner);
    const first = await stage(harness, ownerActor, artifact.slug, { base_version: 1, content: '# first\n' });
    const second = await stage(harness, ownerActor, artifact.slug, { base_version: 1, content: '# second\n' });

    await harness.proposals.merge(ownerActor, artifact.slug, first.id, {}, 'merge-mismatch-key');
    await expect(
      harness.proposals.merge(ownerActor, artifact.slug, second.id, {}, 'merge-mismatch-key'),
    ).rejects.toMatchObject({ status: 409, code: 'idempotency_mismatch' });
    expect(await countVersions(harness, artifact.id)).toBe(2);
  });

  it('denies a replay once the reviewer loses access', async () => {
    harness = await createRetryHarness();
    const owner = await signIn(harness, 'proposal-merge-revoke-owner@example.com');
    const artifact = await createArtifact(harness, owner, { title: 'Merge revoke', content: '# v1\n' });
    const ownerActor = await webActor(harness, owner);
    const proposal = await stage(harness, ownerActor, artifact.slug, { base_version: 1, content: '# proposed\n' });
    const reviewer = await signIn(harness, 'proposal-merge-revoke@example.com');
    await grant(harness, artifact.id, reviewer.email, 'editor');
    const reviewerActor = await webActor(harness, reviewer);

    await harness.proposals.merge(reviewerActor, artifact.slug, proposal.id, {}, 'merge-revoked-key');
    await harness.repo.revokeGrant(artifact.id, reviewer.email, Date.now());
    await expect(
      harness.proposals.merge(reviewerActor, artifact.slug, proposal.id, {}, 'merge-revoked-key'),
    ).rejects.toMatchObject({ status: 403, code: 'access_denied' });
  });
});

describe('proposal reapply retries', () => {
  /** A patch proposal against v1, then an unrelated publish to v2 so the source is stale. */
  async function stalePatchProposal(h: RetryHarness): Promise<{
    artifact: { slug: string; id: string };
    actors: { owner: Actor; contributor: Actor };
    contributorEmail: string;
    sourceId: string;
  }> {
    const owner = await signIn(h, `proposal-reapply-owner-${Math.random().toString(16).slice(2, 8)}@example.com`);
    const artifact = await createArtifact(h, owner, {
      title: 'Reapply retry',
      content: '# v1\n\nAlpha line\n',
    });
    const contributor = await signIn(h, `proposal-reapply-user-${Math.random().toString(16).slice(2, 8)}@example.com`);
    await grant(h, artifact.id, contributor.email, 'contributor');
    const ownerActor = await webActor(h, owner);
    const contributorActor = await webActor(h, contributor);
    const source = await stage(h, contributorActor, artifact.slug, {
      base_version: 1,
      title: 'Reword the alpha line',
      patches: [{ search: 'Alpha line', replace: 'Alpha line, reworded' }],
    });
    await h.curio.deps.artifacts.update(ownerActor, artifact.slug, {
      content: '# v2 own edit\n\nAlpha line\n',
      parent_version: 1,
    });
    return {
      artifact,
      actors: { owner: ownerActor, contributor: contributorActor },
      contributorEmail: contributor.email,
      sourceId: source.id,
    };
  }

  it('replays a reapplication without a second proposal, broker event or audit row', async () => {
    harness = await createRetryHarness();
    const setup = await stalePatchProposal(harness);
    const input: ReapplyProposalInput = { expected_current_version: 2 };
    const publish = vi.spyOn(harness.curio.deps.broker, 'publish');

    const first = await harness.proposals.reapply(
      setup.actors.contributor,
      setup.artifact.slug,
      setup.sourceId,
      input,
      'reapply-key',
    );
    const publishCalls = publish.mock.calls.length;
    const second = await harness.proposals.reapply(
      setup.actors.contributor,
      setup.artifact.slug,
      setup.sourceId,
      input,
      'reapply-key',
    );

    expect(second.proposal.id).toBe(first.proposal.id);
    expect(second.proposal.base_version).toBe(2);
    expect(second.proposal.revises_proposal_id).toBe(setup.sourceId);
    expect(second.proposal.link_kind).toBe('reapply');
    expect(await harness.repo.countProposals(setup.artifact.id)).toBe(2);
    expect(publish.mock.calls.length).toBe(publishCalls);
    expect(await harness.repo.listAudit({ artifactId: setup.artifact.id, action: 'proposal.reapplied' })).toHaveLength(1);
  });

  it('creates one reapplication under concurrent retries', async () => {
    harness = await createRetryHarness();
    const setup = await stalePatchProposal(harness);
    const input: ReapplyProposalInput = { expected_current_version: 2 };

    const [first, second] = await Promise.all([
      harness.proposals.reapply(setup.actors.contributor, setup.artifact.slug, setup.sourceId, input, 'reapply-race-key'),
      harness.proposals.reapply(setup.actors.contributor, setup.artifact.slug, setup.sourceId, input, 'reapply-race-key'),
    ]);

    expect(second.proposal.id).toBe(first.proposal.id);
    expect(await harness.repo.countProposals(setup.artifact.id)).toBe(2);
    expect(await harness.repo.listAudit({ artifactId: setup.artifact.id, action: 'proposal.reapplied' })).toHaveLength(1);
  });

  it('answers 409 for a changed expected version under the same key', async () => {
    harness = await createRetryHarness();
    const setup = await stalePatchProposal(harness);

    await harness.proposals.reapply(
      setup.actors.contributor,
      setup.artifact.slug,
      setup.sourceId,
      { expected_current_version: 2 },
      'reapply-mismatch-key',
    );
    await expect(
      harness.proposals.reapply(
        setup.actors.contributor,
        setup.artifact.slug,
        setup.sourceId,
        { expected_current_version: 1 },
        'reapply-mismatch-key',
      ),
    ).rejects.toMatchObject({ status: 409, code: 'idempotency_mismatch' });
    expect(await harness.repo.countProposals(setup.artifact.id)).toBe(2);
  });

  it('fails closed with the rebase diff when the live version moved, without a replay record', async () => {
    harness = await createRetryHarness();
    const setup = await stalePatchProposal(harness);

    await expect(
      harness.proposals.reapply(
        setup.actors.contributor,
        setup.artifact.slug,
        setup.sourceId,
        { expected_current_version: 1 },
        'reapply-moved-key',
      ),
    ).rejects.toMatchObject({ status: 409, code: 'version_conflict', details: { current_version: 2 } });
    expect(await harness.repo.countProposals(setup.artifact.id)).toBe(1);
    expect(
      await harness.repo.findIdempotencyRecord(setup.actors.contributor.userId!, 'proposal.reapply', 'reapply-moved-key'),
    ).toBeUndefined();
  });

  it('denies a replay once the proposer loses access', async () => {
    harness = await createRetryHarness();
    const setup = await stalePatchProposal(harness);
    const input: ReapplyProposalInput = { expected_current_version: 2 };

    await harness.proposals.reapply(
      setup.actors.contributor,
      setup.artifact.slug,
      setup.sourceId,
      input,
      'reapply-revoked-key',
    );
    await harness.repo.revokeGrant(setup.artifact.id, setup.contributorEmail, Date.now());

    await expect(
      harness.proposals.reapply(
        setup.actors.contributor,
        setup.artifact.slug,
        setup.sourceId,
        input,
        'reapply-revoked-key',
      ),
    ).rejects.toMatchObject({ status: 403, code: 'access_denied' });
  });
});
