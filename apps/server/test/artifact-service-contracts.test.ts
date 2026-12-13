/**
 * Characterization contracts for the artifact service module split.
 *
 * The facade (`services/artifacts.ts`) delegates reads/views, publish preparation, versioned
 * mutations, and library/template mutations to modules under `services/artifacts/`. These tests
 * pin the observable contracts that keep the split safe:
 * - REST and direct service callers see the same authorization, views, refusals, and replay;
 * - guarded writes commit exactly once (version, audit, broker) and replays repeat nothing;
 * - a failed write leaves no idempotency claim behind;
 * - late-wired hooks belong to one facade instance, never a module singleton.
 */

import { sql } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import type { Actor } from '../src/context.js';
import { ArtifactService } from '../src/services/artifacts.js';
import { createHarness, jsonRequest, type Harness } from './helpers.js';
import { createArtifact, signIn, webRequest, type Session } from './support.js';

let harness: Harness | undefined;
afterEach(async () => {
  if (harness) await harness.close();
  harness = undefined;
});

async function actorFor(h: Harness, session: Session): Promise<Actor> {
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

async function artifactCount(h: Harness): Promise<number> {
  const row = await h.db.get<{ count: number | string }>(sql`SELECT COUNT(*) AS count FROM artifacts`);
  return Number(row?.count ?? 0);
}

function service(h: Harness): ArtifactService {
  return h.curio.deps.artifacts;
}

describe('artifact service contracts: reads and views', () => {
  it('serves the same view to REST and the facade, with comments only on explicit opt-in', async () => {
    harness = await createHarness();
    const session = await signIn(harness, 'contracts-read@example.com');
    const actor = await actorFor(harness, session);
    const artifact = await createArtifact(harness, session, { content: '# Contract\n' });

    const comment = await webRequest(harness, session, `/api/v1/artifacts/${artifact.slug}/comments`, {
      method: 'POST',
      body: { body: 'Please review the second section.' },
    });
    expect(comment.status).toBe(201);

    const rest = await webRequest(harness, session, `/api/v1/artifacts/${artifact.slug}`);
    expect(rest.status).toBe(200);
    const view = await service(harness).get(actor, artifact.slug);
    // Same projection: the route only absolutizes `url` and adds cache headers.
    const { url: restUrl, ...restView } = rest.body as Record<string, unknown>;
    const { url: serviceUrl, ...serviceView } = view as unknown as Record<string, unknown>;
    expect(restUrl).toBe(`${harness.config.baseUrl}/a/${artifact.slug}`);
    expect(serviceUrl).toBe(`/a/${artifact.slug}`);
    expect(serviceView).toEqual(restView);
    expect(view).not.toHaveProperty('comments');

    const withComments = await service(harness).get(actor, artifact.slug, { includeComments: true });
    expect(withComments.comments?.map((entry) => entry.body)).toEqual(['Please review the second section.']);
  });
});

describe('artifact service contracts: create replay', () => {
  it('commits one artifact, one version and one audit row across service and REST retries', async () => {
    harness = await createHarness();
    const session = await signIn(harness, 'contracts-create@example.com');
    const actor = await actorFor(harness, session);
    const input = { title: 'Contract create', type: 'text/plain' as const, content: 'v1' };

    const first = await service(harness).create(actor, input, 'contract-create-key');
    const replay = await service(harness).create(actor, input, 'contract-create-key');
    expect(replay).toEqual(first);
    expect(await artifactCount(harness)).toBe(1);
    const rows = await harness.repo.findArtifactBySlug(first.slug);
    expect(await harness.repo.countVersions(rows!.id)).toBe(1);

    const restBody = { title: 'REST replay', type: 'text/plain', content: 'rest v1' };
    const restCreate = (): ReturnType<typeof jsonRequest> =>
      jsonRequest(harness!.app, '/api/v1/artifacts', {
        method: 'POST',
        headers: {
          cookie: `curio_session=${session.cookie}`,
          origin: harness!.config.baseUrl,
          'idempotency-key': 'contract-rest-create-key',
        },
        body: JSON.stringify(restBody),
      });
    const restFirst = await restCreate();
    expect(restFirst.status).toBe(201);
    const restReplay = await restCreate();
    expect(restReplay.status).toBe(201);
    expect((restReplay.body as { slug: string }).slug).toBe((restFirst.body as { slug: string }).slug);
    expect(await artifactCount(harness)).toBe(2);

    const restSlug = (restFirst.body as { slug: string }).slug;
    const restArtifact = await harness.repo.findArtifactBySlug(restSlug);
    const createdAudits = (await harness.repo.listAudit({ artifactId: restArtifact!.id })).filter(
      (entry) => entry.action === 'artifact.created',
    );
    expect(createdAudits).toHaveLength(1);
  });

  it('leaves no claim behind when the first attempt fails', async () => {
    harness = await createHarness();
    const session = await signIn(harness, 'contracts-failed-create@example.com');
    const actor = await actorFor(harness, session);

    await expect(
      service(harness).create(actor, { title: 'Empty', type: 'text/plain', content: '' }, 'contract-failed-key'),
    ).rejects.toMatchObject({ status: 400 });

    const created = await service(harness).create(
      actor,
      { title: 'Retried', type: 'text/plain', content: 'ok' },
      'contract-failed-key',
    );
    expect(await artifactCount(harness)).toBe(1);
    expect(created.version).toBe(1);
  });
});

describe('artifact service contracts: guarded writes', () => {
  it('refuses a stale parent identically over REST and the facade, without minting a version', async () => {
    harness = await createHarness();
    const session = await signIn(harness, 'contracts-stale@example.com');
    const actor = await actorFor(harness, session);
    const artifact = await createArtifact(harness, session, { content: '# one\n' });

    const publish = await webRequest(harness, session, `/api/v1/artifacts/${artifact.slug}`, {
      method: 'PUT',
      body: { content: '# two\n', parent_version: 1 },
    });
    expect(publish.status).toBe(200);

    const restStale = await webRequest(harness, session, `/api/v1/artifacts/${artifact.slug}`, {
      method: 'PUT',
      body: { content: '# stale\n', parent_version: 1 },
    });
    expect(restStale.status).toBe(409);
    expect(restStale.body).toMatchObject({ error: 'version_conflict', current_version: 2, parent_version: 1 });
    expect(String((restStale.body as { diff: string }).diff)).toContain('# two');

    await expect(
      service(harness).update(actor, artifact.slug, { content: '# stale\n', parent_version: 1 }),
    ).rejects.toMatchObject({
      status: 409,
      code: 'version_conflict',
      details: { current_version: 2, parent_version: 1 },
    });

    expect(await harness.repo.countVersions(artifact.id)).toBe(2);
    const updates = (await harness.repo.listAudit({ artifactId: artifact.id })).filter(
      (entry) => entry.action === 'artifact.updated',
    );
    expect(updates).toHaveLength(1);
  });

  it('emits one broker event and one audit row per commit, and none for a no-op replay', async () => {
    harness = await createHarness();
    const session = await signIn(harness, 'contracts-once@example.com');
    const actor = await actorFor(harness, session);
    const artifact = await createArtifact(harness, session, { content: '# one\n' });

    const events: { type: string; version?: number }[] = [];
    const subscription = harness.curio.deps.broker.subscribe({
      artifactId: artifact.id,
      userId: session.userId,
      publicLink: false,
      deliver: (event) => events.push(event as { type: string; version?: number }),
    });

    const committed = await service(harness).update(actor, artifact.slug, {
      content: '# two\n',
      parent_version: 1,
    });
    expect(committed.version).toBe(2);
    expect(events.filter((event) => event.type === 'version_updated')).toEqual([
      expect.objectContaining({ version: 2 }),
    ]);

    // Re-submitting the live payload is a no-op: no version, no broker event, no audit row.
    const noOpRest = await webRequest(harness, session, `/api/v1/artifacts/${artifact.slug}`, {
      method: 'PUT',
      body: { content: '# two\n', parent_version: 2 },
    });
    expect(noOpRest.status).toBe(200);
    expect(noOpRest.body).toMatchObject({ version: 2, no_op: true });
    const noOpService = await service(harness).update(actor, artifact.slug, {
      content: '# two\n',
      parent_version: 2,
    });
    expect(noOpService).toMatchObject({ version: 2, no_op: true });

    subscription.unsubscribe();
    expect(await harness.repo.countVersions(artifact.id)).toBe(2);
    const updates = (await harness.repo.listAudit({ artifactId: artifact.id })).filter(
      (entry) => entry.action === 'artifact.updated',
    );
    expect(updates).toHaveLength(1);
    expect(events.filter((event) => event.type === 'version_updated')).toHaveLength(1);
  });

  it('keeps metadata-only PATCH unversioned while a hunk PATCH mints exactly one version', async () => {
    harness = await createHarness();
    const session = await signIn(harness, 'contracts-patch@example.com');
    const actor = await actorFor(harness, session);
    const artifact = await createArtifact(harness, session, { content: '# title\n\nbody\n' });

    const metadata = await webRequest(harness, session, `/api/v1/artifacts/${artifact.slug}`, {
      method: 'PATCH',
      body: { title: 'Renamed', parent_version: 1 },
    });
    expect(metadata.status).toBe(200);
    expect(metadata.body).toMatchObject({ version: 1, metadata_updated: true, title: 'Renamed' });

    const hunk = await service(harness).patch(actor, artifact.slug, {
      parent_version: 1,
      patches: [{ search: 'body', replace: 'updated body' }],
    });
    expect(hunk.version).toBe(2);
    expect(hunk.applied_hunks).toBe(1);

    const audit = (await harness.repo.listAudit({ artifactId: artifact.id })).map((entry) => entry.action);
    expect(audit).toContain('artifact.metadata_updated');
    expect(audit).toContain('artifact.patched');
    expect(await harness.repo.countVersions(artifact.id)).toBe(2);
  });
});

describe('artifact service contracts: replay reauthorizes', () => {
  it('replays a fork once, then refuses the retry after the source disables forking', async () => {
    harness = await createHarness();
    const session = await signIn(harness, 'contracts-fork@example.com');
    const actor = await actorFor(harness, session);
    const source = await createArtifact(harness, session, { content: '# source\n' });

    const first = await service(harness).fork(actor, source.slug, {}, 'contract-fork-key');
    const replay = await service(harness).fork(actor, source.slug, {}, 'contract-fork-key');
    expect(replay.slug).toBe(first.slug);
    expect(await artifactCount(harness)).toBe(2);

    await harness.repo.setArtifactForkingDisabled(source.id, true, Date.now());
    await expect(service(harness).fork(actor, source.slug, {}, 'contract-fork-key')).rejects.toMatchObject({
      status: 403,
      code: 'forking_disabled',
    });
    expect(await artifactCount(harness)).toBe(2);
  });
});

describe('artifact service contracts: per-facade hooks', () => {
  it('does not share late-wired hooks across facade instances', async () => {
    harness = await createHarness();
    const session = await signIn(harness, 'contracts-hooks@example.com');
    const actor = await actorFor(harness, session);
    const original = service(harness);

    let firstCalls = 0;
    original.setBacklinkSyncer(async () => {
      firstCalls += 1;
      return 0;
    });
    const second = new ArtifactService({
      repo: harness.repo,
      policy: harness.curio.deps.policy,
      broker: harness.curio.deps.broker,
      logger: harness.curio.deps.logger,
      baseUrl: harness.config.baseUrl,
    });

    await second.create(actor, { title: 'Second facade', type: 'text/plain', content: 'second' });
    expect(firstCalls).toBe(0);

    await original.create(actor, { title: 'First facade', type: 'text/plain', content: 'first' });
    expect(firstCalls).toBe(1);
  });
});
