/**
 * Proposal review surfaces: sandbox previews of the exact base and staged output (web
 * reviewers only, both delivery modes), startup findings recorded on the proposal alone
 * (bound to the staged payload hash, attributed to the session, capped, never a published
 * outcome), and the two distinct proposal measurements.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHarness, jsonRequest, type Harness } from './helpers.js';
import { agentRequest, createArtifact, grant, mintToken, signIn, webRequest, type Session } from './support.js';

const RENDER_ORIGIN = 'http://render.localhost:3000';
const REACT = 'application/vnd.curio.react';

const RUN_ERROR = {
  desktop: { outcome: 'error', error: { category: 'runtime', line: 12, column: 3 } },
  mobile: { outcome: 'pass' },
};
const RUN_PASS = { desktop: { outcome: 'pass' }, mobile: { outcome: 'pass' } };

let harness: Harness | undefined;
afterEach(async () => {
  if (harness) await harness.close();
  harness = undefined;
});

async function createHtml(h: Harness, session: Session, content = '<!doctype html><html><body><h1>v1</h1></body></html>'): Promise<{ slug: string; id: string }> {
  return createArtifact(h, session, { type: 'text/html', content });
}

async function stage(h: Harness, session: Session, slug: string, body: Record<string, unknown>): Promise<string> {
  const res = await webRequest(h, session, `/api/v1/artifacts/${slug}/proposals`, { method: 'POST', body });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return (res.body as { proposal: { id: string } }).proposal.id;
}

async function render(h: Harness, session: Session, slug: string, proposalId: string, query = ''): Promise<Awaited<ReturnType<typeof webRequest>>> {
  return webRequest(h, session, `/api/v1/artifacts/${slug}/proposals/${proposalId}/render${query}`);
}

async function submitCheck(h: Harness, session: Session, slug: string, proposalId: string, body: unknown): Promise<Awaited<ReturnType<typeof webRequest>>> {
  return webRequest(h, session, `/api/v1/artifacts/${slug}/proposals/${proposalId}/checks`, { method: 'POST', body });
}

async function readChecks(h: Harness, session: Session, slug: string, proposalId: string): Promise<Awaited<ReturnType<typeof webRequest>>> {
  return webRequest(h, session, `/api/v1/artifacts/${slug}/proposals/${proposalId}/checks`);
}

async function shaOf(h: Harness, proposalId: string): Promise<string> {
  return (await h.repo.findProposal(proposalId))!.contentSha256;
}

/** In-process requests have no socket, so `/metrics` allows the loopback bind host. */
async function proposalMetrics(h: Harness): Promise<Record<string, number>> {
  const res = await jsonRequest(h.app, '/metrics');
  expect(res.status).toBe(200);
  const out: Record<string, number> = {};
  for (const line of res.text.split('\n')) {
    const match = line.match(/^curio_(proposals_\w+)_total (\d+)$/);
    if (match) out[match[1]!] = Number(match[2]);
  }
  return out;
}

describe('proposal preview documents', () => {
  it('serves the exact staged and base sides to signed-in reviewers only, with no capabilities (srcdoc mode)', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'preview-owner@example.com');
    const viewer = await signIn(harness, 'preview-viewer@example.com');
    const outsider = await signIn(harness, 'preview-outsider@example.com');
    const page = await createHtml(harness, owner, '<!doctype html><html><body><p>v1 body</p></body></html>');
    await grant(harness, page.id, viewer.email, 'viewer');
    const proposalId = await stage(harness, owner, page.slug, { title: 'Edit', content: '<!doctype html><html><body><p>staged body</p></body></html>' });
    const path = `/api/v1/artifacts/${page.slug}/proposals/${proposalId}/render`;

    // Default side is the staged output; the base side is the immutable v1, never the live content.
    const staged = await render(harness, owner, page.slug, proposalId);
    expect(staged.status, JSON.stringify(staged.body)).toBe(200);
    expect(staged.headers.get('cache-control')).toBe('no-store');
    expect(staged.headers.get('x-content-type-options')).toBe('nosniff');
    const stagedBody = staged.body as Record<string, unknown>;
    expect(stagedBody).toMatchObject({
      mode: 'srcdoc',
      side: 'staged',
      slug: page.slug,
      title: 'Edit',
      proposal_id: proposalId,
      base_version: 1,
      content_sha256: await shaOf(harness, proposalId),
      type: 'text/html',
      capabilities: [],
      byok_allowed: false,
    });
    expect(String(stagedBody.html)).toContain('<p>staged body</p>');
    expect(String(stagedBody.html)).not.toContain('v1 body');

    const published = await webRequest(harness, owner, `/api/v1/artifacts/${page.slug}`, { method: 'PUT', body: { parent_version: 1, content: '<p>LIVE v2</p>' } });
    expect(published.status).toBe(200);
    const base = await render(harness, owner, page.slug, proposalId, '?side=base');
    expect(base.status).toBe(200);
    expect(base.body).toMatchObject({ mode: 'srcdoc', side: 'base', capabilities: [], byok_allowed: false });
    expect(String((base.body as { html: string }).html)).toContain('<p>v1 body</p>');
    expect(String((base.body as { html: string }).html)).not.toContain('LIVE v2');

    // Uniform refusals: anonymous, outsider, viewer (cannot read proposals), and any agent credential.
    expect((await jsonRequest(harness.app, path)).status).toBe(403);
    const denied = await render(harness, outsider, page.slug, proposalId);
    expect(denied.status).toBe(403);
    expect(denied.body).toEqual({ error: 'access_denied', message: 'You do not have access to this artifact.' });
    expect((await render(harness, viewer, page.slug, proposalId)).status).toBe(403);
    const token = await mintToken(harness, owner.userId, ['curio:read', 'curio:write']);
    const agent = await agentRequest(harness, token, `${path}?side=base`);
    expect(agent.status).toBe(403);
    expect((agent.body as { error: string }).error).toBe('access_denied');

    // A pruned base version fails closed on the base side; the staged side keeps serving.
    expect(await harness.repo.deleteVersion(page.id, 1)).toBe(true);
    const pruned = await render(harness, owner, page.slug, proposalId, '?side=base');
    expect(pruned.status).toBe(404);
    expect((await render(harness, owner, page.slug, proposalId)).status).toBe(200);
  });

  it('answers an origin-mode descriptor on RENDER_ORIGIN and refuses unknown sides', async () => {
    harness = await createHarness({ env: { RENDER_ORIGIN } });
    const owner = await signIn(harness, 'preview-origin-owner@example.com');
    const widget = await createArtifact(harness, owner, { type: REACT, content: 'export default function App() { return <p>BASE-MARKER</p>; }', capabilities: ['downloads'] });
    const proposalId = await stage(harness, owner, widget.slug, { title: 'Rename', content: 'export default function App() { return <p>STAGED-MARKER</p>; }' });

    const staged = await render(harness, owner, widget.slug, proposalId, '?side=staged');
    expect(staged.status).toBe(200);
    const body = staged.body as { mode: string; src: string; html?: string; capabilities: unknown[] };
    expect(body.mode).toBe('origin');
    expect(body.html).toBeUndefined();
    expect(body.src).toMatch(new RegExp(`^${RENDER_ORIGIN}/r/${widget.slug}/p/${proposalId}/staged/\\d+\\.[A-Za-z0-9_-]{43}/$`));
    expect(body.capabilities).toEqual([]);
    const document = await harness.app.fetch(new Request(body.src, { headers: { host: 'render.localhost' } }));
    expect(document.status).toBe(200);
    expect(document.headers.get('content-security-policy')).toContain("default-src 'none'");
    // The shell imports the proposal's own compiled module; that module carries the staged source.
    const html = await document.text();
    expect(html).not.toContain('"downloads"');
    const appUrl = html.match(/import App from "([^"]+)"/)![1]!;
    expect(appUrl).toMatch(new RegExp(`^${RENDER_ORIGIN}/r/${widget.slug}/p/${proposalId}/staged/\\d+\\.[A-Za-z0-9_-]{43}/app\\.js$`));
    const app = await harness.app.fetch(new Request(appUrl, { headers: { host: 'render.localhost' } }));
    expect(app.status).toBe(200);
    const appText = await app.text();
    expect(appText).toContain('STAGED-MARKER');
    expect(appText).not.toContain('BASE-MARKER');

    const base = await render(harness, owner, widget.slug, proposalId, '?side=base');
    const baseDocument = await harness.app.fetch(new Request((base.body as { src: string }).src, { headers: { host: 'render.localhost' } }));
    const baseAppUrl = (await baseDocument.text()).match(/import App from "([^"]+)"/)![1]!;
    expect(baseAppUrl).toMatch(new RegExp(`/p/${proposalId}/base/\\d+\\.[A-Za-z0-9_-]{43}/app\\.js$`));
    expect(await (await harness.app.fetch(new Request(baseAppUrl, { headers: { host: 'render.localhost' } }))).text()).toContain('BASE-MARKER');

    for (const side of ['proposed', 'draft', '']) {
      const bad = await render(harness, owner, widget.slug, proposalId, `?side=${side}`);
      expect(bad.status, side).toBe(400);
      expect(bad.body).toMatchObject({ error: 'invalid_request' });
    }
  });
});

describe('proposal startup checks', () => {
  it('records findings on the proposal only, bound to the staged payload hash and the signed-in recorder', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'checks-owner@example.com');
    const contributor = await signIn(harness, 'checks-contrib@example.com');
    const otherContributor = await signIn(harness, 'checks-other-contrib@example.com');
    const page = await createHtml(harness, owner);
    await grant(harness, page.id, contributor.email, 'contributor');
    await grant(harness, page.id, otherContributor.email, 'contributor');
    const proposalId = await stage(harness, contributor, page.slug, { title: 'Contributor edit', content: '<!doctype html><html><body><p>staged</p></body></html>' });
    const sha = await shaOf(harness, proposalId);

    const empty = await readChecks(harness, owner, page.slug, proposalId);
    expect(empty.status).toBe(200);
    expect(empty.headers.get('cache-control')).toBe('no-store');
    expect(empty.body).toEqual({
      slug: page.slug,
      enabled: true,
      applicable: true,
      proposal_id: proposalId,
      proposal_status: 'open',
      base_version: 1,
      current_version: 1,
      content_sha256: sha,
      status: null,
      runs: [],
    });

    // A digest that does not match the stored payload is refused before anything is written.
    const mismatch = await submitCheck(harness, owner, page.slug, proposalId, { content_sha256: '0'.repeat(64), ...RUN_ERROR });
    expect(mismatch.status).toBe(409);
    expect(mismatch.body).toMatchObject({ error: 'proposal_output_mismatch', proposal_id: proposalId, content_sha256: sha });

    // Attribution is the session's: the strict schema refuses a client-supplied recorder, and raw
    // strings never make it past the boundary.
    const spoofed = await submitCheck(harness, owner, page.slug, proposalId, { content_sha256: sha, recorded_by: contributor.userId, ...RUN_ERROR });
    expect(spoofed.status).toBe(400);
    const smuggled = await submitCheck(harness, owner, page.slug, proposalId, {
      content_sha256: sha,
      desktop: { outcome: 'error', error: { category: 'runtime', line: 1, column: 1, message: '<script>alert(1)</script>' } },
      mobile: { outcome: 'pass' },
    });
    expect(smuggled.status).toBe(400);
    expect(await harness.repo.listProposalCheckRuns(proposalId)).toHaveLength(0);

    // The author may check their own proposal; so may an editor or owner…
    const own = await submitCheck(harness, contributor, page.slug, proposalId, { content_sha256: sha, ...RUN_ERROR });
    expect(own.status, JSON.stringify(own.body)).toBe(201);
    const run = own.body as Record<string, unknown>;
    expect(run).toMatchObject({
      proposal_id: proposalId,
      status: 'error',
      recorded_by: contributor.userId,
      desktop: { outcome: 'error', error: { category: 'runtime', line: 12, column: 3 } },
      mobile: { outcome: 'pass', error: null },
    });
    expect(Number(run.recorded_at)).toBeGreaterThan(0);
    expect(JSON.stringify(run)).not.toMatch(/<script>/);
    const byOwner = await submitCheck(harness, owner, page.slug, proposalId, { content_sha256: sha, ...RUN_PASS });
    expect(byOwner.status).toBe(201);
    expect((byOwner.body as { recorded_by: string }).recorded_by).toBe(owner.userId);

    // …but another contributor, a viewer-less outsider, an anonymous caller, or an agent cannot.
    expect((await submitCheck(harness, otherContributor, page.slug, proposalId, { content_sha256: sha, ...RUN_PASS })).status).toBe(403);
    const outsider = await signIn(harness, 'checks-outsider@example.com');
    expect((await submitCheck(harness, outsider, page.slug, proposalId, { content_sha256: sha, ...RUN_PASS })).body).toEqual({
      error: 'access_denied',
      message: 'You do not have access to this artifact.',
    });
    expect((await jsonRequest(harness.app, `/api/v1/artifacts/${page.slug}/proposals/${proposalId}/checks`, { method: 'POST', body: JSON.stringify({ content_sha256: sha, ...RUN_PASS }) })).status).toBe(401);
    const token = await mintToken(harness, owner.userId, ['curio:read', 'curio:write']);
    const agentSubmit = await agentRequest(harness, token, `/api/v1/artifacts/${page.slug}/proposals/${proposalId}/checks`, { method: 'POST', body: { content_sha256: sha, ...RUN_PASS } });
    expect(agentSubmit.status).toBe(403);
    const agentRead = await agentRequest(harness, token, `/api/v1/artifacts/${page.slug}/proposals/${proposalId}/checks`);
    expect(agentRead.status).toBe(403);

    // Readers of the proposal see the same sanitized record, newest last.
    const listed = await readChecks(harness, owner, page.slug, proposalId);
    expect((listed.body as { status: string; runs: unknown[] }).status).toBe('pass');
    expect((listed.body as { runs: unknown[] }).runs).toEqual([run, byOwner.body]);

    // Findings stay on the proposal: no published-version run, no share outcome, no counter.
    expect(await harness.repo.listCheckRuns(page.id)).toHaveLength(0);
    expect(await harness.repo.listProposalCheckOutcomes(page.id)).toEqual([]);
    const versionChecks = await webRequest(harness, owner, `/api/v1/artifacts/${page.slug}/checks`);
    expect(versionChecks.body).toMatchObject({ version: 1, status: null, runs: [] });
    const audit = await harness.repo.listAudit({ artifactId: page.id, action: 'proposal.check_recorded' });
    expect(audit).toHaveLength(2);
    // Newest first: the owner's passing re-run, then the author's failing run. Metadata only.
    expect(audit.map((entry) => entry.details?.status).sort()).toEqual(['error', 'pass']);
    expect(audit[1]?.details).toMatchObject({
      slug: page.slug,
      proposal_id: proposalId,
      status: 'error',
      desktop: 'error',
      mobile: 'pass',
    });
    expect(JSON.stringify(audit)).not.toContain('<script>');
    expect((await webRequest(harness, owner, `/api/v1/artifacts/${page.slug}/share`, { method: 'POST', body: { emails: ['checks-reader@example.com'], role: 'viewer' } })).status).toBe(200);
    expect(await proposalMetrics(harness)).toEqual({});
  });

  it('refuses diagnostic categories and payloads on a proposal run, keeping records proposal-only and string-free', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'proposal-diagnostics@example.com');
    const page = await createHtml(harness, owner);
    const proposalId = await stage(harness, owner, page.slug, { title: 'Blank output', content: '<!doctype html><html><body><div id="root"></div></body></html>' });
    const sha = await shaOf(harness, proposalId);

    for (const category of ['blank', 'accessibility', 'dependency']) {
      const unknown = await submitCheck(harness, owner, page.slug, proposalId, {
        content_sha256: sha,
        desktop: { outcome: 'error', error: { category } },
        mobile: { outcome: 'pass' },
      });
      expect(unknown.status, category).toBe(400);
    }
    const withDiagnostics = await submitCheck(harness, owner, page.slug, proposalId, {
      content_sha256: sha,
      desktop: {
        outcome: 'error',
        error: { category: 'other' },
        diagnostics: { visible_text_chars: 0, visible_media: 0, sampled_nodes: 4, truncated: false, interactive_total: 0, interactive_unnamed: 0, images_total: 0, images_without_alt: 0, lang_missing: false },
      },
      mobile: { outcome: 'pass' },
    });
    expect(withDiagnostics.status).toBe(400);
    expect(await harness.repo.listProposalCheckRuns(proposalId)).toHaveLength(0);

    const recorded = await submitCheck(harness, owner, page.slug, proposalId, {
      content_sha256: sha,
      desktop: { outcome: 'error', error: { category: 'other', line: null, column: null } },
      mobile: { outcome: 'pass' },
    });
    expect(recorded.status, JSON.stringify(recorded.body)).toBe(201);
    expect(recorded.body).toMatchObject({ proposal_id: proposalId, status: 'error', desktop: { outcome: 'error', error: { category: 'other' } } });
    expect(JSON.stringify(recorded.body)).not.toMatch(/visible|diagnostics|nodes sampled|accessibility/i);
    // The run stays on this proposal: no published-version finding, no share outcome, no metric.
    expect(await harness.repo.listProposalCheckRuns(proposalId)).toHaveLength(1);
    expect(await harness.repo.listCheckRuns(page.id)).toHaveLength(0);
    expect(await harness.repo.listProposalCheckOutcomes(page.id)).toEqual([]);
    expect(await proposalMetrics(harness)).toEqual({});
  });

  it('caps the history per proposal, refuses closed proposals, unsupported types, and a disabled surface', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'checks-bounds@example.com');
    const page = await createHtml(harness, owner);
    const proposalId = await stage(harness, owner, page.slug, { title: 'Edit', content: '<!doctype html><html><body><p>staged</p></body></html>' });
    const sha = await shaOf(harness, proposalId);
    for (let i = 0; i < 12; i += 1) {
      const res = await submitCheck(harness, owner, page.slug, proposalId, { content_sha256: sha, ...RUN_ERROR });
      expect(res.status).toBe(201);
    }
    const runs = await harness.repo.listProposalCheckRuns(proposalId);
    expect(runs).toHaveLength(10);
    const listed = await readChecks(harness, owner, page.slug, proposalId);
    expect((listed.body as { runs: { id: string }[] }).runs.map((run) => run.id)).toEqual(runs.map((run) => run.id));

    // Once merged, a proposal accepts no further runs; its history stays readable.
    const merged = await webRequest(harness, owner, `/api/v1/artifacts/${page.slug}/proposals/${proposalId}/merge`, { method: 'POST', body: {} });
    expect(merged.status).toBe(200);
    const closed = await submitCheck(harness, owner, page.slug, proposalId, { content_sha256: sha, ...RUN_PASS });
    expect(closed.status).toBe(409);
    expect(closed.body).toMatchObject({ error: 'proposal_not_open', status: 'merged' });
    expect((await readChecks(harness, owner, page.slug, proposalId)).body).toMatchObject({ proposal_status: 'merged', current_version: 2, status: 'error' });

    // Only browser-runnable types are checkable.
    const doc = await createArtifact(harness, owner);
    const docProposal = await stage(harness, owner, doc.slug, { title: 'Doc edit', content: '# staged\n' });
    const unsupported = await submitCheck(harness, owner, doc.slug, docProposal, { content_sha256: await shaOf(harness, docProposal), ...RUN_PASS });
    expect(unsupported.status).toBe(422);
    expect(unsupported.body).toMatchObject({ error: 'check_type_unsupported', type: 'text/markdown' });
    expect((await readChecks(harness, owner, doc.slug, docProposal)).body).toMatchObject({ applicable: false, runs: [] });

    // ARTIFACT_CHECKS_ENABLED=false removes the surface.
    await harness.close();
    harness = await createHarness({ env: { ARTIFACT_CHECKS_ENABLED: 'false' } });
    const off = await signIn(harness, 'checks-off@example.com');
    const offPage = await createHtml(harness, off);
    const offProposal = await stage(harness, off, offPage.slug, { title: 'Edit', content: '<!doctype html><html><body><p>staged</p></body></html>' });
    const disabled = await submitCheck(harness, off, offPage.slug, offProposal, { content_sha256: await shaOf(harness, offProposal), ...RUN_PASS });
    expect(disabled.status).toBe(422);
    expect(disabled.body).toMatchObject({ error: 'checks_disabled' });
    expect((await readChecks(harness, off, offPage.slug, offProposal)).body).toMatchObject({ enabled: false, applicable: true, runs: [] });
  });

  it('keeps submission order for runs recorded in the same millisecond, sequentially and concurrently', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'checks-monotonic@example.com');
    const page = await createHtml(harness, owner);
    const proposalId = await stage(harness, owner, page.slug, { title: 'Edit', content: '<!doctype html><html><body><p>staged</p></body></html>' });
    const sha = await shaOf(harness, proposalId);
    type Run = { id: string; recorded_at: number; status: string };
    const body = (res: { body: unknown }): Run => res.body as Run;

    // A frozen wall clock: every run would otherwise share one timestamp and fall back to
    // ordering by random id.
    const frozen = 1_700_000_000_000;
    const h: Harness = harness;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(frozen);
    try {
      const first = await submitCheck(harness, owner, page.slug, proposalId, { content_sha256: sha, ...RUN_ERROR });
      const second = await submitCheck(harness, owner, page.slug, proposalId, { content_sha256: sha, ...RUN_PASS });
      expect(first.status).toBe(201);
      expect(second.status).toBe(201);
      const sequential = await harness.repo.listProposalCheckRuns(proposalId);
      expect(sequential.map((run) => run.id)).toEqual([body(first).id, body(second).id]);
      expect(sequential.map((run) => run.recordedAt)).toEqual([frozen, frozen + 1]);
      // The latest status is the run submitted last, never the one with the smaller uuid.
      expect((await readChecks(harness, owner, page.slug, proposalId)).body).toMatchObject({ status: 'pass' });

      // Twelve concurrent submissions on the same frozen clock: every stamp is distinct and
      // increasing, pruning keeps the ten newest by stamp, and the view reports the newest run.
      const concurrent = await Promise.all(
        Array.from({ length: 12 }, (_, index) =>
          submitCheck(h, owner, page.slug, proposalId, { content_sha256: sha, ...(index % 2 === 0 ? RUN_ERROR : RUN_PASS) }),
        ),
      );
      expect(concurrent.map((res) => res.status)).toEqual(Array.from({ length: 12 }, () => 201));
      const all = [body(first), body(second), ...concurrent.map(body)].sort((a, b) => a.recorded_at - b.recorded_at);
      expect(new Set(all.map((run) => run.recorded_at)).size).toBe(14);
      expect(all.map((run) => run.recorded_at)).toEqual(all.map((_, index) => frozen + index));
      const kept = await harness.repo.listProposalCheckRuns(proposalId);
      expect(kept.map((run) => run.id)).toEqual(all.slice(4).map((run) => run.id));
      const view = (await readChecks(harness, owner, page.slug, proposalId)).body as { status: string; runs: { id: string }[] };
      expect(view.status).toBe(all[13]!.status);
      expect(view.runs.map((run) => run.id)).toEqual(all.slice(4).map((run) => run.id));
    } finally {
      clock.mockRestore();
    }
    // Sanity: the clock is live again and a later run lands after every frozen one.
    const later = await submitCheck(h, owner, page.slug, proposalId, { content_sha256: sha, ...RUN_PASS });
    expect(body(later).recorded_at).toBeGreaterThan(frozen + 13);
  });

  it('counts a failed proposal once when a changed, linked revision is merged, and never for an identical resubmission', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'revision-owner@example.com');
    const page = await createHtml(harness, owner);
    const failed = await stage(harness, owner, page.slug, { title: 'Broken', content: '<!doctype html><html><body><p>broken</p></body></html>' });
    expect((await submitCheck(harness, owner, page.slug, failed, { content_sha256: await shaOf(harness, failed), ...RUN_ERROR })).status).toBe(201);

    // An identical resubmission is not a revision.
    const identical = await webRequest(harness, owner, `/api/v1/artifacts/${page.slug}/proposals`, {
      method: 'POST',
      body: { title: 'Broken again', revises_proposal_id: failed, content: '<!doctype html><html><body><p>broken</p></body></html>' },
    });
    expect(identical.status).toBe(422);
    expect(identical.body).toMatchObject({ error: 'revision_unchanged', revises_proposal_id: failed });

    const fixed = await stage(harness, owner, page.slug, { title: 'Fixed', revises_proposal_id: failed, content: '<!doctype html><html><body><p>fixed</p></body></html>' });
    expect(await harness.repo.findProposal(fixed)).toMatchObject({ predecessorId: failed, linkKind: 'revision' });
    expect((await proposalMetrics(harness))).toEqual({});

    const merged = await webRequest(harness, owner, `/api/v1/artifacts/${page.slug}/proposals/${fixed}/merge`, { method: 'POST', body: {} });
    expect(merged.status, JSON.stringify(merged.body)).toBe(200);
    expect((merged.body as { proposal: { successors: unknown[] } }).proposal.successors).toEqual([]);
    expect(await proposalMetrics(harness)).toEqual({ proposals_corrected_by_revision: 1 });
    expect(await harness.repo.listProposalCheckOutcomes(page.id)).toEqual([
      { artifactId: page.id, proposalId: failed, kind: 'corrected_by_revision', resolvedAt: expect.any(Number), successorId: fixed },
    ]);

    // The original's forward lineage names the revision that resolved it.
    const diff = await webRequest(harness, owner, `/api/v1/artifacts/${page.slug}/proposals/${failed}/diff`);
    expect((diff.body as { proposal: { successors: unknown[]; revises_proposal_id: null; link_kind: null } }).proposal).toMatchObject({
      revises_proposal_id: null,
      link_kind: null,
      successors: [{ id: fixed, link_kind: 'revision', status: 'merged', base_version: 1 }],
    });

    // A second linked revision of the same original merges without counting it twice, and a
    // proposal whose latest check passed is never counted.
    const again = await stage(harness, owner, page.slug, { title: 'Fixed again', revises_proposal_id: failed, content: '<!doctype html><html><body><p>fixed twice</p></body></html>' });
    expect((await webRequest(harness, owner, `/api/v1/artifacts/${page.slug}/proposals/${again}/merge`, { method: 'POST', body: {} })).status).toBe(200);
    const healthy = await stage(harness, owner, page.slug, { title: 'Healthy', content: '<!doctype html><html><body><p>fine</p></body></html>' });
    expect((await submitCheck(harness, owner, page.slug, healthy, { content_sha256: await shaOf(harness, healthy), ...RUN_PASS })).status).toBe(201);
    const healthyRevision = await stage(harness, owner, page.slug, { title: 'Healthy revision', revises_proposal_id: healthy, content: '<!doctype html><html><body><p>finer</p></body></html>' });
    expect((await webRequest(harness, owner, `/api/v1/artifacts/${page.slug}/proposals/${healthyRevision}/merge`, { method: 'POST', body: {} })).status).toBe(200);
    expect(await proposalMetrics(harness)).toEqual({ proposals_corrected_by_revision: 1 });

    // The counter is described on /metrics for operators and the docs (a counter that has
    // never fired carries no line at all).
    const metrics = await jsonRequest(harness.app, '/metrics');
    expect(metrics.text).toContain('# HELP curio_proposals_corrected_by_revision_total ');
    expect(metrics.text).toContain('# TYPE curio_proposals_corrected_by_revision_total counter');
    expect(metrics.text).not.toContain('curio_proposals_reapplied_total');
  });
});
