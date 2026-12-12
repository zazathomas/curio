/**
 * Optional 24-hour idempotency for initial mutations (create, fork, comment add).
 *
 * These suites call the services directly (route rollout comes later) and assert that a retry
 * commits one mutation and one side-effect set, that expired/mismatched/cross-principal/
 * revoked-access retries behave, and that a failed mutation rolls its replay record back.
 */

import { sql } from 'drizzle-orm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Actor } from '../src/context.js';
import { IdempotencyService, IDEMPOTENCY_TTL_MS, idempotencyInputHash } from '../src/services/idempotency.js';
import { createHarness, type Harness } from './helpers.js';
import { createArtifact, grant, signIn, type Session } from './support.js';

let harness: Harness | undefined;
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

async function countArtifacts(h: Harness): Promise<number> {
  const row = await h.db.get<{ count: number | string }>(sql`SELECT COUNT(*) AS count FROM artifacts`);
  return Number(row?.count ?? 0);
}

async function expireKey(h: Harness, key: string): Promise<void> {
  await h.db.run(sql`UPDATE idempotency_records SET expires_at = ${Date.now() - 1} WHERE idempotency_key = ${key}`);
}

describe('idempotency input hashing', () => {
  it('normalizes object key order while including operation and target', () => {
    expect(idempotencyInputHash('artifact.create', null, { b: 2, a: { d: 4, c: 3 } })).toBe(
      idempotencyInputHash('artifact.create', null, { a: { c: 3, d: 4 }, b: 2 }),
    );
    expect(idempotencyInputHash('artifact.fork', 'source-a', { title: 'x' })).not.toBe(
      idempotencyInputHash('artifact.fork', 'source-b', { title: 'x' }),
    );
    expect(idempotencyInputHash('comment.add', 'artifact-a', { body: 'x' })).not.toBe(
      idempotencyInputHash('artifact.create', 'artifact-a', { body: 'x' }),
    );
  });
});

describe('artifact create idempotency', () => {
  it('replays a lost response without a second artifact or audit row', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'idem-create@example.com');
    const actor = await webActor(harness, owner);
    const input = { title: 'Idempotent create', type: 'text/markdown', content: '# one' } as const;

    const first = await harness.curio.deps.artifacts.create(actor, input, 'create-key');
    const second = await harness.curio.deps.artifacts.create(actor, input, 'create-key');

    expect(second).toEqual(first);
    expect(await countArtifacts(harness)).toBe(1);
    expect(await harness.repo.listAudit({ action: 'artifact.created' })).toHaveLength(1);
    const record = await harness.repo.findIdempotencyRecord(owner.userId, 'artifact.create', 'create-key');
    expect(record).toBeTruthy();
    expect(record!.expiresAt - record!.createdAt).toBe(IDEMPOTENCY_TTL_MS);
  });

  it('commits one artifact under concurrent retries', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'idem-create-concurrent@example.com');
    const actor = await webActor(harness, owner);
    const input = { title: 'Concurrent create', type: 'text/plain', content: 'hello' } as const;

    const [first, second] = await Promise.all([
      harness.curio.deps.artifacts.create(actor, input, 'create-race-key'),
      harness.curio.deps.artifacts.create(actor, input, 'create-race-key'),
    ]);

    expect(second.slug).toBe(first.slug);
    expect(await countArtifacts(harness)).toBe(1);
    expect(await harness.repo.listAudit({ action: 'artifact.created' })).toHaveLength(1);
  });

  it('answers 409 when the key is reused with different input', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'idem-create-mismatch@example.com');
    const actor = await webActor(harness, owner);

    await harness.curio.deps.artifacts.create(
      actor,
      { title: 'First', type: 'text/plain', content: 'one' },
      'create-mismatch-key',
    );
    await expect(
      harness.curio.deps.artifacts.create(
        actor,
        { title: 'Second', type: 'text/plain', content: 'one' },
        'create-mismatch-key',
      ),
    ).rejects.toMatchObject({ status: 409, code: 'idempotency_mismatch' });
    expect(await countArtifacts(harness)).toBe(1);
  });

  it('isolates keys per principal', async () => {
    harness = await createHarness();
    const first = await signIn(harness, 'idem-owner-a@example.com');
    const second = await signIn(harness, 'idem-owner-b@example.com');

    const a = await harness.curio.deps.artifacts.create(
      await webActor(harness, first),
      { title: 'Same key A', type: 'text/plain', content: 'alpha' },
      'shared-key',
    );
    const b = await harness.curio.deps.artifacts.create(
      await webActor(harness, second),
      { title: 'Same key B', type: 'text/plain', content: 'beta' },
      'shared-key',
    );

    expect(b.slug).not.toBe(a.slug);
    expect(await countArtifacts(harness)).toBe(2);
    expect(await harness.repo.listAudit({ action: 'artifact.created' })).toHaveLength(2);
  });

  it('reuses an expired key and cleans expired rows', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'idem-expiry@example.com');
    const actor = await webActor(harness, owner);
    const input = { title: 'Expiring', type: 'text/plain', content: 'one' } as const;

    const first = await harness.curio.deps.artifacts.create(actor, input, 'expiry-key');
    await expireKey(harness, 'expiry-key');
    const second = await harness.curio.deps.artifacts.create(actor, input, 'expiry-key');
    expect(second.slug).not.toBe(first.slug);
    expect(await countArtifacts(harness)).toBe(2);

    await expireKey(harness, 'expiry-key');
    const idempotency = new IdempotencyService(harness.repo);
    expect(await idempotency.cleanupExpired()).toBeGreaterThanOrEqual(1);
    expect(
      await harness.repo.findIdempotencyRecord(owner.userId, 'artifact.create', 'expiry-key'),
    ).toBeUndefined();
  });

  it('denies a replay once the created artifact is no longer accessible', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'idem-create-revoked@example.com');
    const actor = await webActor(harness, owner);
    const input = { title: 'Delete me', type: 'text/plain', content: 'one' } as const;

    const first = await harness.curio.deps.artifacts.create(actor, input, 'create-revoked-key');
    const artifact = await harness.repo.findArtifactBySlug(first.slug);
    await harness.repo.softDeleteArtifact(artifact!.id, Date.now(), Date.now() + 86_400_000);

    await expect(harness.curio.deps.artifacts.create(actor, input, 'create-revoked-key')).rejects.toMatchObject({
      status: 403,
      code: 'access_denied',
    });
  });
});

describe('artifact fork idempotency', () => {
  it('replays a fork once, keeping tags, backlinks and audit single', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'idem-fork-owner@example.com');
    const source = await createArtifact(harness, owner, { title: 'Fork source', content: '# source' });
    await harness.repo.replaceTags(source.id, ['alpha', 'beta'], Date.now());
    const forker = await signIn(harness, 'idem-fork-user@example.com');
    await grant(harness, source.id, forker.email, 'viewer');
    const actor = await webActor(harness, forker);

    const first = await harness.curio.deps.artifacts.fork(actor, source.slug, { title: 'My fork' }, 'fork-key');
    const second = await harness.curio.deps.artifacts.fork(actor, source.slug, { title: 'My fork' }, 'fork-key');

    expect(second).toEqual(first);
    expect(first.forked_from).toBe(source.id);
    const rows = await harness.db.all<{ count: number | string }>(
      sql`SELECT COUNT(*) AS count FROM artifacts WHERE forked_from = ${source.id}`,
    );
    expect(Number(rows[0]?.count)).toBe(1);
    const fork = await harness.repo.findArtifactBySlug(first.slug);
    expect(await harness.repo.listTags(fork!.id)).toEqual(['alpha', 'beta']);
    expect(await harness.repo.listAudit({ action: 'artifact.forked' })).toHaveLength(1);
  });

  it('commits one fork under concurrent retries', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'idem-fork-race-owner@example.com');
    const source = await createArtifact(harness, owner, { title: 'Race source', content: '# source' });
    const forker = await signIn(harness, 'idem-fork-race-user@example.com');
    await grant(harness, source.id, forker.email, 'viewer');
    const actor = await webActor(harness, forker);

    const [first, second] = await Promise.all([
      harness.curio.deps.artifacts.fork(actor, source.slug, {}, 'fork-race-key'),
      harness.curio.deps.artifacts.fork(actor, source.slug, {}, 'fork-race-key'),
    ]);

    expect(second.slug).toBe(first.slug);
    const rows = await harness.db.all<{ count: number | string }>(
      sql`SELECT COUNT(*) AS count FROM artifacts WHERE forked_from = ${source.id}`,
    );
    expect(Number(rows[0]?.count)).toBe(1);
    expect(await harness.repo.listAudit({ action: 'artifact.forked' })).toHaveLength(1);
  });

  it('answers 409 on mismatched fork input', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'idem-fork-mismatch@example.com');
    const source = await createArtifact(harness, owner, { title: 'Mismatch source', content: '# source' });
    const forker = await signIn(harness, 'idem-fork-mismatch-user@example.com');
    await grant(harness, source.id, forker.email, 'viewer');
    const actor = await webActor(harness, forker);

    await harness.curio.deps.artifacts.fork(actor, source.slug, { title: 'One' }, 'fork-mismatch-key');
    await expect(
      harness.curio.deps.artifacts.fork(actor, source.slug, { title: 'Two' }, 'fork-mismatch-key'),
    ).rejects.toMatchObject({ status: 409, code: 'idempotency_mismatch' });
  });

  it('denies a replay after access to the source is revoked', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'idem-fork-revoke-owner@example.com');
    const source = await createArtifact(harness, owner, { title: 'Revoked source', content: '# source' });
    const forker = await signIn(harness, 'idem-fork-revoke-user@example.com');
    await grant(harness, source.id, forker.email, 'viewer');
    const actor = await webActor(harness, forker);

    await harness.curio.deps.artifacts.fork(actor, source.slug, {}, 'fork-revoked-key');
    await harness.repo.revokeGrant(source.id, forker.email, Date.now());
    await expect(harness.curio.deps.artifacts.fork(actor, source.slug, {}, 'fork-revoked-key')).rejects.toMatchObject({
      status: 403,
      code: 'access_denied',
    });
  });
});

describe('comment add idempotency', () => {
  it('replays a lost response without duplicate audit, broker, mention or notification work', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'idem-comment-owner@example.com');
    const artifact = await createArtifact(harness, owner, { title: 'Comment target', content: '# target' });
    const commenter = await signIn(harness, 'idem-comment-user@example.com');
    await grant(harness, artifact.id, commenter.email, 'contributor');
    const actor = await webActor(harness, commenter);
    const publish = vi.spyOn(harness.curio.deps.broker, 'publish');
    const publishUser = vi.spyOn(harness.curio.deps.broker, 'publishUser');

    const input = { body: `Hi @${owner.email}, please review.` };
    const first = await harness.curio.deps.comments.add(actor, artifact.slug, input, 'comment-key');
    const publishCalls = publish.mock.calls.length;
    const publishUserCalls = publishUser.mock.calls.length;
    const second = await harness.curio.deps.comments.add(actor, artifact.slug, input, 'comment-key');

    expect(second.id).toBe(first.id);
    expect(await harness.repo.listComments(artifact.id)).toHaveLength(1);
    expect(await harness.repo.listAudit({ action: 'comment.created' })).toHaveLength(1);
    expect(await harness.repo.listMentions(first.id)).toHaveLength(1);
    expect(publish.mock.calls.length).toBe(publishCalls);
    expect(publishUserCalls).toBeGreaterThan(0);
    expect(publishUser.mock.calls.length).toBe(publishUserCalls);
  });

  it('commits one comment under concurrent retries', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'idem-comment-race-owner@example.com');
    const artifact = await createArtifact(harness, owner, { title: 'Race comments', content: '# target' });
    const commenter = await signIn(harness, 'idem-comment-race-user@example.com');
    await grant(harness, artifact.id, commenter.email, 'contributor');
    const actor = await webActor(harness, commenter);

    const [first, second] = await Promise.all([
      harness.curio.deps.comments.add(actor, artifact.slug, { body: 'race comment' }, 'comment-race-key'),
      harness.curio.deps.comments.add(actor, artifact.slug, { body: 'race comment' }, 'comment-race-key'),
    ]);

    expect(second.id).toBe(first.id);
    expect(await harness.repo.listComments(artifact.id)).toHaveLength(1);
    expect(await harness.repo.listAudit({ action: 'comment.created' })).toHaveLength(1);
  });

  it('answers 409 on a mismatched comment body', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'idem-comment-mismatch-owner@example.com');
    const artifact = await createArtifact(harness, owner, { title: 'Mismatch comments', content: '# target' });
    const commenter = await signIn(harness, 'idem-comment-mismatch-user@example.com');
    await grant(harness, artifact.id, commenter.email, 'contributor');
    const actor = await webActor(harness, commenter);

    await harness.curio.deps.comments.add(actor, artifact.slug, { body: 'one' }, 'comment-mismatch-key');
    await expect(
      harness.curio.deps.comments.add(actor, artifact.slug, { body: 'two' }, 'comment-mismatch-key'),
    ).rejects.toMatchObject({ status: 409, code: 'idempotency_mismatch' });
    expect(await harness.repo.listComments(artifact.id)).toHaveLength(1);
  });

  it('denies a replay after the author loses comment access', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'idem-comment-revoke-owner@example.com');
    const artifact = await createArtifact(harness, owner, { title: 'Revoked comments', content: '# target' });
    const commenter = await signIn(harness, 'idem-comment-revoke-user@example.com');
    await grant(harness, artifact.id, commenter.email, 'contributor');
    const actor = await webActor(harness, commenter);

    await harness.curio.deps.comments.add(actor, artifact.slug, { body: 'kept' }, 'comment-revoked-key');
    await harness.repo.revokeGrant(artifact.id, commenter.email, Date.now());
    await expect(
      harness.curio.deps.comments.add(actor, artifact.slug, { body: 'kept' }, 'comment-revoked-key'),
    ).rejects.toMatchObject({ status: 403, code: 'access_denied' });
  });
});

describe('idempotency transaction primitive', () => {
  it('rolls the replay record back with a failed mutation and can then commit once', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'idem-rollback@example.com');
    const idempotency = new IdempotencyService(harness.repo);
    const request = {
      principalId: owner.userId,
      operation: 'artifact.create',
      key: 'rollback-key',
      target: null,
      input: { title: 'Rollback' },
    };
    const slug = `rollback-${Date.now()}`;
    await expect(
      idempotency.commit(
        request,
        async (tx) => {
          await tx.insertArtifact({
            id: crypto.randomUUID(),
            slug,
            ownerId: owner.userId,
            type: 'text/plain',
            title: 'Rollback',
            capabilities: [],
            createdAt: Date.now(),
          });
          throw new Error('mutation failed');
        },
        async () => 'replayed',
      ),
    ).rejects.toThrow('mutation failed');

    expect(await harness.repo.findIdempotencyRecord(owner.userId, 'artifact.create', 'rollback-key')).toBeUndefined();
    expect(await countArtifacts(harness)).toBe(0);

    const outcome = await idempotency.commit(
      request,
      async (tx) => {
        await tx.insertArtifact({
          id: crypto.randomUUID(),
          slug,
          ownerId: owner.userId,
          type: 'text/plain',
          title: 'Rollback',
          capabilities: [],
          createdAt: Date.now(),
        });
        return { result: 'committed', reference: { slug } };
      },
      async () => 'replayed',
    );
    expect(outcome).toEqual({ result: 'committed', replayed: false });
    expect(await countArtifacts(harness)).toBe(1);
  });
});
