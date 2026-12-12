/**
 * Version-specific browser checks: `ARTIFACT_CHECKS_ENABLED` (default on) removes the whole
 * surface when off; only a signed-in browser session with edit rights may submit, for an
 * existing, un-pruned HTML/React version; findings are sanitized enums/positions that REST
 * and MCP return identically; and the correction-before-share measurement distinguishes a
 * corrected-before-share sequence from an uncorrected share and a post-share correction.
 */

import { afterEach, describe, expect, it } from 'vitest';
import { createHarness, jsonRequest, testConfig, type Harness } from './helpers.js';
import { agentRequest, createArtifact, grant, mintToken, signIn, webRequest, type Session } from './support.js';

let harness: Harness | undefined;
afterEach(async () => {
  if (harness) await harness.close();
  harness = undefined;
});

const RUN_ERROR = {
  desktop: { outcome: 'error', error: { category: 'runtime', line: 12, column: 3 } },
  mobile: { outcome: 'pass' },
};
const RUN_INCONCLUSIVE = {
  desktop: { outcome: 'inconclusive', error: { category: 'timeout' } },
  mobile: { outcome: 'pass' },
};
const RUN_PASS = { desktop: { outcome: 'pass' }, mobile: { outcome: 'pass' } };

async function createHtml(h: Harness, session: Session, extra: Record<string, unknown> = {}): Promise<{ slug: string; id: string }> {
  return createArtifact(h, session, {
    type: 'text/html',
    content: '<!doctype html><html><body><h1>v1</h1></body></html>',
    ...extra,
  });
}

async function publish(h: Harness, session: Session, slug: string, parent: number): Promise<void> {
  const res = await webRequest(h, session, `/api/v1/artifacts/${slug}`, {
    method: 'PUT',
    body: { content: `<!doctype html><html><body><h1>v${parent + 1}</h1></body></html>`, parent_version: parent },
  });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
}

async function submit(h: Harness, session: Session, slug: string, body: unknown): Promise<Awaited<ReturnType<typeof webRequest>>> {
  return webRequest(h, session, `/api/v1/artifacts/${slug}/checks`, { method: 'POST', body });
}

async function readChecks(h: Harness, session: Session, slug: string, query = ''): Promise<Awaited<ReturnType<typeof webRequest>>> {
  return webRequest(h, session, `/api/v1/artifacts/${slug}/checks${query}`);
}

async function share(h: Harness, session: Session, slug: string, email: string): Promise<Awaited<ReturnType<typeof webRequest>>> {
  return webRequest(h, session, `/api/v1/artifacts/${slug}/share`, { method: 'POST', body: { emails: [email], role: 'viewer' } });
}

/** In-process requests have no socket, so `/metrics` allows the loopback bind host. */
async function metrics(h: Harness): Promise<Record<string, number>> {
  const res = await jsonRequest(h.app, '/metrics');
  expect(res.status).toBe(200);
  const out: Record<string, number> = {};
  for (const line of res.text.split('\n')) {
    const match = line.match(/^curio_(checks_\w+)_total (\d+)$/);
    if (match) out[match[1]!] = Number(match[2]);
  }
  return out;
}

let messageId = 0;
async function openMcpSession(h: Harness, token: string): Promise<string> {
  messageId += 1;
  const init = await h.app.fetch(
    new Request('http://localhost:3000/mcp', {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: messageId, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'checks-agent', version: '1.0.0' } } }),
    }),
  );
  expect(init.status).toBe(200);
  const sessionId = init.headers.get('mcp-session-id');
  expect(sessionId).toBeTruthy();
  return sessionId as string;
}

async function callGet(h: Harness, token: string, sessionId: string, args: Record<string, unknown>): Promise<{ isError: boolean; data: Record<string, unknown> }> {
  messageId += 1;
  const res = await h.app.fetch(
    new Request('http://localhost:3000/mcp', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-session-id': sessionId,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: messageId, method: 'tools/call', params: { name: 'curio_get', arguments: args } }),
    }),
  );
  const body = (await res.json()) as { result?: { isError?: boolean; structuredContent?: Record<string, unknown> } };
  return { isError: body.result?.isError === true, data: body.result?.structuredContent ?? {} };
}

describe('browser checks contract', () => {
  it('defaults ARTIFACT_CHECKS_ENABLED to true and parses the env flag', () => {
    expect(testConfig().ARTIFACT_CHECKS_ENABLED).toBe(true);
    expect(testConfig({ ARTIFACT_CHECKS_ENABLED: 'false' }).ARTIFACT_CHECKS_ENABLED).toBe(false);
    expect(testConfig({ ARTIFACT_CHECKS_ENABLED: '0' }).ARTIFACT_CHECKS_ENABLED).toBe(false);
  });

  it('exposes availability to authorized readers and returns the same sanitized runs over REST and MCP', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'checks-owner@example.com');
    const viewer = await signIn(harness, 'checks-viewer@example.com');
    const outsider = await signIn(harness, 'checks-outsider@example.com');
    const { slug, id } = await createHtml(harness, owner);
    await grant(harness, id, viewer.email, 'viewer');

    // Effective availability for an authorized reader: enabled, applicable, never checked.
    const empty = await readChecks(harness, viewer, slug);
    expect(empty.status).toBe(200);
    expect(empty.body).toEqual({ slug, enabled: true, applicable: true, version: 1, status: null, runs: [] });

    // Only editors may submit; a viewer and an outsider are refused uniformly.
    expect((await submit(harness, viewer, slug, { version: 1, ...RUN_ERROR })).status).toBe(403);
    expect((await submit(harness, outsider, slug, { version: 1, ...RUN_ERROR })).body).toEqual({
      error: 'access_denied',
      message: 'You do not have access to this artifact.',
    });
    expect((await readChecks(harness, outsider, slug)).status).toBe(403);
    const anonymous = await jsonRequest(harness.app, `/api/v1/artifacts/${slug}/checks`);
    expect(anonymous.status).toBe(403);

    // Raw strings, URLs and stacks never make it past the boundary.
    const smuggled = await submit(harness, owner, slug, {
      version: 1,
      desktop: { outcome: 'error', error: { category: 'runtime', line: 1, column: 1, message: '<script>alert(1)</script>' } },
      mobile: { outcome: 'pass', stack: 'https://evil.example/x.js:1:2' },
    });
    expect(smuggled.status).toBe(400);
    expect((smuggled.body as { error: string }).error).toBe('invalid_request');
    const passWithError = await submit(harness, owner, slug, {
      version: 1,
      desktop: { outcome: 'pass', error: { category: 'runtime' } },
      mobile: { outcome: 'pass' },
    });
    expect(passWithError.status).toBe(400);
    expect(await harness.repo.listCheckRuns(id)).toHaveLength(0);

    const recorded = await submit(harness, owner, slug, { version: 1, ...RUN_ERROR });
    expect(recorded.status, JSON.stringify(recorded.body)).toBe(201);
    const run = recorded.body as Record<string, unknown>;
    expect(run).toMatchObject({
      version: 1,
      status: 'error',
      recorded_by: owner.userId,
      desktop: { outcome: 'error', error: { category: 'runtime', line: 12, column: 3 } },
      mobile: { outcome: 'pass', error: null },
    });
    expect(Number(run.recorded_at)).toBeGreaterThan(0);
    expect(JSON.stringify(run)).not.toMatch(/<script>|evil\.example/);

    // Readers see the exact same record over REST...
    const rest = await readChecks(harness, viewer, slug);
    expect(rest.status).toBe(200);
    expect((rest.body as { runs: unknown[] }).runs).toEqual([run]);
    expect((rest.body as { status: string }).status).toBe('error');
    expect(rest.headers.get('cache-control')).toBe('no-store');

    // ...and agents with curio:read over REST and curio_get include_checks.
    const token = await mintToken(harness, owner.userId, ['curio:read']);
    const agentRest = await agentRequest(harness, token, `/api/v1/artifacts/${slug}/checks`);
    expect(agentRest.status).toBe(200);
    expect((agentRest.body as { runs: unknown[] }).runs).toEqual([run]);
    const sessionId = await openMcpSession(harness, token);
    const withChecks = await callGet(harness, token, sessionId, { artifact: slug, version: 1, include_checks: true });
    expect(withChecks.isError).toBe(false);
    expect((withChecks.data.checks as { runs: unknown[] }).runs).toEqual([run]);
    expect((withChecks.data.checks as { enabled: boolean }).enabled).toBe(true);
    const withoutChecks = await callGet(harness, token, sessionId, { artifact: slug, version: 1 });
    expect(withoutChecks.data.checks).toBeUndefined();

    // An agent credential can never submit a run (human-only surface).
    const agentSubmit = await agentRequest(harness, token, `/api/v1/artifacts/${slug}/checks`, { method: 'POST', body: { version: 1, ...RUN_PASS } });
    expect(agentSubmit.status).toBe(403);
    expect(await harness.repo.listCheckRuns(id)).toHaveLength(1);

    // Findings never gate sharing.
    expect((await share(harness, owner, slug, 'checks-teammate@example.com')).status).toBe(200);
  });

  it('rejects diagnostic payloads and unknown categories so only sanitized outcomes are stored', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'checks-diagnostics@example.com');
    const { slug, id } = await createHtml(harness, owner);
    const diagnostics = {
      visible_text_chars: 0,
      visible_media: 0,
      sampled_nodes: 4,
      truncated: false,
      interactive_total: 0,
      interactive_unnamed: 0,
      images_total: 0,
      images_without_alt: 0,
      lang_missing: false,
    };

    // New heuristics reuse the persisted categories; a new category name or any diagnostic
    // payload is refused before a row is written.
    for (const category of ['blank', 'accessibility', 'dependency']) {
      const unknown = await submit(harness, owner, slug, {
        version: 1,
        desktop: { outcome: 'error', error: { category } },
        mobile: { outcome: 'pass' },
      });
      expect(unknown.status, category).toBe(400);
      expect((unknown.body as { error: string }).error).toBe('invalid_request');
    }
    const withDiagnostics = await submit(harness, owner, slug, {
      version: 1,
      desktop: { outcome: 'error', error: { category: 'other' }, diagnostics },
      mobile: { outcome: 'pass' },
    });
    expect(withDiagnostics.status).toBe(400);
    expect(await harness.repo.listCheckRuns(id)).toHaveLength(0);

    // A blank render is recorded as the existing `other` category, with no authored detail.
    const recorded = await submit(harness, owner, slug, {
      version: 1,
      desktop: { outcome: 'error', error: { category: 'other', line: null, column: null } },
      mobile: { outcome: 'pass' },
    });
    expect(recorded.status, JSON.stringify(recorded.body)).toBe(201);
    expect(recorded.body).toMatchObject({ version: 1, status: 'error', desktop: { outcome: 'error', error: { category: 'other', line: null, column: null } } });
    expect(JSON.stringify(recorded.body)).not.toMatch(/visible|diagnostics|nodes sampled|accessibility/i);
    expect(await harness.repo.listCheckRuns(id)).toHaveLength(1);
  });

  it('fails closed when disabled: no submissions, no reads, no MCP field content', async () => {
    harness = await createHarness({ env: { ARTIFACT_CHECKS_ENABLED: 'false' } });
    const owner = await signIn(harness, 'checks-off@example.com');
    const { slug, id } = await createHtml(harness, owner);

    const submitResult = await submit(harness, owner, slug, { version: 1, ...RUN_ERROR });
    expect(submitResult.status).toBe(422);
    expect((submitResult.body as { error: string }).error).toBe('checks_disabled');
    expect(await harness.repo.listCheckRuns(id)).toHaveLength(0);

    const view = await readChecks(harness, owner, slug);
    expect(view.status).toBe(200);
    expect(view.body).toEqual({ slug, enabled: false, applicable: true, version: 1, status: null, runs: [] });

    const token = await mintToken(harness, owner.userId, ['curio:read']);
    const sessionId = await openMcpSession(harness, token);
    const mcp = await callGet(harness, token, sessionId, { artifact: slug, include_checks: true });
    expect(mcp.data.checks).toMatchObject({ enabled: false, runs: [] });
  });

  it('rejects wrong versions and unsupported types, and prunes runs with the version window', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'checks-prune@example.com');
    const { slug, id } = await createHtml(harness, owner, { max_versions: 2 });
    const token = await mintToken(harness, owner.userId, ['curio:read']);
    const sessionId = await openMcpSession(harness, token);

    // Only the exact version's MIME type counts: a markdown artifact is not checkable.
    const doc = await createArtifact(harness, owner);
    const docView = await readChecks(harness, owner, doc.slug);
    expect(docView.body).toMatchObject({ enabled: true, applicable: false, version: 1, runs: [] });
    const unsupported = await submit(harness, owner, doc.slug, { version: 1, ...RUN_PASS });
    expect(unsupported.status).toBe(422);
    expect(unsupported.body).toMatchObject({ error: 'check_type_unsupported', version: 1, type: 'text/markdown' });

    // Inconclusive findings are stored as such (no error required for a timeout category).
    const inconclusive = await submit(harness, owner, slug, { version: 1, ...RUN_INCONCLUSIVE });
    expect(inconclusive.status).toBe(201);
    expect(inconclusive.body).toMatchObject({
      status: 'inconclusive',
      desktop: { outcome: 'inconclusive', error: { category: 'timeout', line: null, column: null } },
    });

    // A version that never existed is a plain 404.
    expect((await submit(harness, owner, slug, { version: 99, ...RUN_PASS })).body).toMatchObject({ error: 'not_found' });

    // Publishing past the 2-version window prunes v1; its findings go with it and both
    // the submit and read paths refuse the pruned version.
    await publish(harness, owner, slug, 1);
    await publish(harness, owner, slug, 2);
    expect((await harness.repo.listVersionMetadata(id)).map((v) => v.version).sort()).toEqual([2, 3]);
    expect(await harness.repo.listCheckRuns(id)).toHaveLength(0);

    const pruned = await submit(harness, owner, slug, { version: 1, ...RUN_PASS });
    expect(pruned.status).toBe(404);
    expect(pruned.body).toMatchObject({ error: 'version_pruned', requested_version: 1, current_version: 3 });
    const prunedRead = await readChecks(harness, owner, slug, '?version=1');
    expect(prunedRead.status).toBe(404);
    expect(prunedRead.body).toMatchObject({ error: 'version_pruned' });
    const prunedMcp = await callGet(harness, token, sessionId, { artifact: slug, version: 1, include_checks: true });
    expect(prunedMcp.isError).toBe(true);

    // Current version still accepts runs; a stale query parameter is rejected.
    expect((await submit(harness, owner, slug, { version: 3, ...RUN_PASS })).status).toBe(201);
    expect((await readChecks(harness, owner, slug, '?bogus=1')).status).toBe(400);
    // Orphaned rows (defense in depth for replicas that missed the prune hook) are swept.
    await harness.repo.insertCheckRun({
      id: crypto.randomUUID(),
      artifactId: id,
      version: 1,
      status: 'error',
      recordedAt: Date.now(),
      recordedBy: owner.userId,
      desktop: { outcome: 'error', error: { category: 'other', line: null, column: null } },
      mobile: { outcome: 'pass', error: null },
    });
    expect(await harness.curio.deps.checks.pruneOrphans()).toBe(1);
  });

  it('measures corrected-before-share against uncorrected and post-share corrections, deduplicated', async () => {
    harness = await createHarness({ env: { POLICY_PUBLIC_LINKS: 'true' } });
    const owner = await signIn(harness, 'checks-metric@example.com');

    // Corrected before share: v1 fails, v2 passes, then the artifact is shared.
    const fixed = await createHtml(harness, owner);
    expect((await submit(harness, owner, fixed.slug, { version: 1, ...RUN_ERROR })).status).toBe(201);
    await publish(harness, owner, fixed.slug, 1);
    expect((await submit(harness, owner, fixed.slug, { version: 2, ...RUN_PASS })).status).toBe(201);
    expect(await metrics(harness)).toEqual({ checks_corrected_before_share: 1, checks_failed_versions: 1 });
    expect((await share(harness, owner, fixed.slug, 'fixed-reader@example.com')).status).toBe(200);
    expect(await metrics(harness)).toEqual({ checks_corrected_before_share: 1, checks_failed_versions: 1 });

    // Uncorrected: shared while v1 still fails; a second share does not double count.
    const late = await createHtml(harness, owner);
    expect((await submit(harness, owner, late.slug, { version: 1, ...RUN_ERROR })).status).toBe(201);
    expect((await share(harness, owner, late.slug, 'late-reader@example.com')).status).toBe(200);
    expect(await metrics(harness)).toEqual({
      checks_corrected_before_share: 1,
      checks_failed_versions: 2,
      checks_uncorrected_at_share: 1,
    });
    expect((await share(harness, owner, late.slug, 'another-reader@example.com')).status).toBe(200);
    expect(await metrics(harness)).toEqual({
      checks_corrected_before_share: 1,
      checks_failed_versions: 2,
      checks_uncorrected_at_share: 1,
    });

    // Post-share correction: the newer passing version arrives only after the share.
    await publish(harness, owner, late.slug, 1);
    expect((await submit(harness, owner, late.slug, { version: 2, ...RUN_PASS })).status).toBe(201);
    expect(await metrics(harness)).toEqual({
      checks_corrected_before_share: 1,
      checks_corrected_after_share: 1,
      checks_failed_versions: 2,
      checks_uncorrected_at_share: 1,
    });
    // Re-running the passing version does not count the correction twice.
    expect((await submit(harness, owner, late.slug, { version: 2, ...RUN_PASS })).status).toBe(201);
    expect((await metrics(harness)).checks_corrected_after_share).toBe(1);

    // Public link enablement is an effective share too.
    const linked = await createHtml(harness, owner);
    expect((await submit(harness, owner, linked.slug, { version: 1, ...RUN_ERROR })).status).toBe(201);
    const publicRes = await webRequest(harness, owner, `/api/v1/artifacts/${linked.slug}/public`, { method: 'POST', body: { public: true } });
    expect(publicRes.status, JSON.stringify(publicRes.body)).toBe(200);
    expect((await metrics(harness)).checks_uncorrected_at_share).toBe(2);

    // HL-2 approval path: a policy-gated agent share counts when the human approves it.
    const gated = await createHtml(harness, owner);
    expect((await submit(harness, owner, gated.slug, { version: 1, ...RUN_ERROR })).status).toBe(201);
    const agentToken = await mintToken(harness, owner.userId, ['curio:read', 'curio:share'], 'checks-sharer');
    const queued = await agentRequest(harness, agentToken, `/api/v1/artifacts/${gated.slug}/share`, {
      method: 'POST',
      body: { emails: ['gated-reader@example.com'], role: 'viewer' },
    });
    expect([200, 201]).toContain(queued.status);
    expect((queued.body as { pending?: { id: string } }).pending?.id).toBeTruthy();
    expect((await metrics(harness)).checks_uncorrected_at_share).toBe(2);
    const approved = await webRequest(harness, owner, `/api/v1/confirmations/${(queued.body as { pending: { id: string } }).pending.id}/approve`, {
      method: 'POST',
      body: {},
    });
    expect(approved.status, JSON.stringify(approved.body)).toBe(200);
    expect((await metrics(harness)).checks_uncorrected_at_share).toBe(3);
  });
});
