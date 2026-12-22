/**
 * Visual inspection service tests (Phase 5): manual fan-out, opt-in scope/permission gates,
 * revocation during capture, metadata-only audits, exact-version summary reads and optional
 * automatic post-publish inspection without affecting publications, checks or proposals.
 */

import sharp from 'sharp';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MIME,
  buildInspectSummary,
  inspectResultSchema,
  resolveInspectViewport,
  type InspectCapture,
  type InspectDiagnostics,
  type InspectRenderPackage,
  type InspectResult,
} from '@curio/shared';
import type { Actor } from '../src/context.js';
import * as audit from '../src/services/audit.js';
import { InspectionService, type InspectionQueueLike } from '../src/services/inspection.js';
import { InspectionAutomation } from '../src/services/inspectionAutomation.js';
import { inspectionFailureResult } from '../src/services/inspectionQueue.js';
import { createHarness, type Harness } from './helpers.js';
import { createArtifact, grant, mintToken, signIn, webRequest, type Session } from './support.js';

let harness: Harness | undefined;
afterEach(async () => {
  vi.restoreAllMocks();
  if (harness) await harness.close();
  harness = undefined;
});

async function png(width: number, height: number) {
  const image = await sharp({ create: { width, height, channels: 3, background: 'red' } }).png().toBuffer();
  return { width, height, byte_length: image.length, data_base64: image.toString('base64') };
}
const desktop = await png(1280, 800);
const mobile = await png(390, 844);
const desktopComposite = await png(3852, 826);
const mobileComposite = await png(1182, 870);
const PNG_BASE64 = desktop.data_base64;
const PNG_BYTES = desktop.byte_length;

function webActor(session: Session, extra: Partial<Actor> = {}): Actor {
  return {
    kind: 'human',
    userId: session.userId,
    email: session.email,
    user: null,
    scopes: [],
    artifactScope: null,
    tokenId: null,
    tokenName: null,
    sessionId: null,
    clientSessionId: null,
    clientName: 'web',
    via: 'web',
    ip: '127.0.0.1',
    userAgent: 'vitest',
    ...extra,
  };
}

function agentActor(session: Session, scopes: string[], extra: Partial<Actor> = {}): Actor {
  return {
    ...webActor(session),
    kind: 'agent',
    scopes: scopes as Actor['scopes'],
    via: 'agent',
    clientName: 'vitest-agent',
    tokenId: null,
    ...extra,
  };
}

function diagnostics(): InspectDiagnostics {
  return {
    entries: [],
    console_error_count: 0,
    page_error_count: 0,
    failed_request_count: 0,
    csp_violation_count: 0,
    visible_text_chars: 8,
    visible_media: 0,
    sampled_nodes: 3,
    truncated: false,
    interactive_total: 0,
    interactive_unnamed: 0,
    images_total: 0,
    images_without_alt: 0,
    lang_missing: false,
    accessibility_hints: [],
    capability_limitations: ['storage_disabled'],
  };
}

function successResultFor(job: InspectRenderPackage, image = job.options.viewport === 'mobile' ? mobile : desktop): InspectResult {
  const diag = diagnostics();
  const compare = job.compare_source?.provenance;
  const provenance = compare
    ? {
        ...job.source.provenance,
        compare_version: compare.version as number,
        compare_content_sha256: compare.content_sha256,
        ...(compare.rendered_sha256 !== undefined
          ? { compare_rendered_sha256: compare.rendered_sha256 }
          : {}),
      }
    : job.source.provenance;
  const comparison = compare
    ? {
        base_version: job.source.provenance.version as number,
        compare_version: compare.version as number,
        base_content_sha256: job.source.provenance.content_sha256,
        compare_content_sha256: compare.content_sha256,
        pixel_diff_count: 0,
        total_pixels: image.width * image.height,
        diff_ratio: 0,
        changed: false,
        thresholds: {
          pixel_threshold: job.options.comparison?.pixel_threshold ?? 0.1,
          max_diff_ratio: job.options.comparison?.max_diff_ratio ?? 0.01,
          ignore_antialiasing: job.options.comparison?.ignore_antialiasing ?? true,
        },
      }
    : undefined;
  const viewport = resolveInspectViewport(job.options.viewport);
  const capture: InspectCapture = {
    id: 'initial',
    kind: 'initial',
    mime: 'image/png',
    ...image,
    geometry: {
      viewport_width: viewport.width,
      viewport_height: viewport.height,
      content_width: viewport.width,
      content_height: viewport.height * 2,
      scroll_x: 0,
      scroll_y: 0,
      device_scale_factor: viewport.device_scale_factor,
    },
    viewport: job.options.viewport,
    theme: job.options.theme,
    ...(job.options.slide !== undefined ? { slide: job.options.slide } : {}),
  };
  const captures: InspectCapture[] = [capture];
  if (comparison) {
    const composite = job.options.viewport === 'mobile' ? mobileComposite : desktopComposite;
    captures.push({ ...capture, ...composite, id: 'comparison', kind: 'comparison' });
  }
  const summary = buildInspectSummary({
    job_id: job.job_id,
    provenance,
    status: 'ok',
    ...(comparison ? { comparison } : {}),
    viewport: job.options.viewport,
    theme: job.options.theme,
    ...(job.options.slide !== undefined ? { slide: job.options.slide } : {}),
    capture_count: captures.length,
    capture_bytes: captures.reduce((sum, item) => sum + item.byte_length, 0),
    step_count: job.options.steps.length,
    elapsed_ms: 12,
    diagnostics: diag,
  });
  return inspectResultSchema.parse({
    status: 'ok',
    job_id: job.job_id,
    elapsed_ms: 12,
    provenance,
    ...(comparison ? { comparison } : {}),
    captures,
    diagnostics: diag,
    visual_judgment: 'required',
    summary,
  });
}

class FakeQueue implements InspectionQueueLike {
  readonly enabled = true;
  readonly calls: InspectRenderPackage[] = [];
  handler: (job: InspectRenderPackage, options?: unknown) => Promise<InspectResult> | InspectResult = (
    job,
  ) => successResultFor(job);

  async execute(job: InspectRenderPackage, options?: unknown): Promise<InspectResult> {
    this.calls.push(job);
    return this.handler(job, options);
  }
}

function makeService(h: Harness, queue: InspectionQueueLike, config = h.config): InspectionService {
  return new InspectionService({
    repo: h.curio.deps.repo,
    policy: h.curio.deps.policy,
    config,
    logger: h.curio.deps.logger,
    artifacts: h.curio.deps.artifacts,
    assets: h.curio.deps.assets,
    queue,
  });
}

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 3_000): Promise<void> {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('timed out waiting for condition');
}

function deferred<T = void>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

describe('manual inspection service', () => {
  it('pins the exact source, fans out per viewport, reauthorizes and audits metadata only', async () => {
    harness = await createHarness({ env: { INSPECTION_ENABLED: 'true' } });
    const owner = await signIn(harness, 'inspect-service-owner@example.com');
    const { slug } = await createArtifact(harness, owner, {
      title: 'Private title',
      content: '# SECRET_BODY_MARKER\n',
    });
    const queue = new FakeQueue();
    const service = makeService(harness, queue);
    const actor = agentActor(owner, ['curio:inspect', 'curio:read']);

    const result = await service.inspect(actor, {
      source: { kind: 'artifact', artifact: slug },
    });
    expect(result.status).toBe('ok');
    expect(result.capture_count).toBe(2);
    expect(queue.calls).toHaveLength(2);
    expect(queue.calls.map((call) => call.options.viewport)).toEqual(['desktop', 'mobile']);
    for (const call of queue.calls) {
      expect(call.source.provenance).toMatchObject({
        source_kind: 'artifact',
        artifact: slug,
        version: 1,
      });
      expect(call.source.provenance.content_sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(call.source.rendered_html).toContain('SECRET_BODY_MARKER');
    }
    expect(result.visual_judgment).toBe('required');

    const audits = await harness.repo.listAudit({ action: 'artifact.inspected' });
    expect(audits).toHaveLength(1);
    expect(audits[0]!.details).toMatchObject({
      source_kind: 'artifact',
      slug,
      version: 1,
      trigger: 'manual',
      status: 'ok',
      viewport_count: 2,
    });
    const auditText = JSON.stringify(audits[0]!.details);
    expect(auditText).not.toContain('SECRET_BODY_MARKER');
    expect(auditText).not.toContain(PNG_BASE64);
    expect(auditText).not.toContain('Private title');
  });

  it('inspects ephemeral drafts without creating artifacts or versions', async () => {
    harness = await createHarness({ env: { INSPECTION_ENABLED: 'true' } });
    const owner = await signIn(harness, 'inspect-draft-owner@example.com');
    const queue = new FakeQueue();
    const service = makeService(harness, queue);
    const actor = agentActor(owner, ['curio:inspect', 'curio:read', 'curio:write']);
    const before = await harness.repo.listArtifacts({ scope: 'mine', userId: owner.userId, emails: [] });

    const result = await service.inspect(actor, {
      source: { kind: 'draft', type: MIME.MARKDOWN, content: '# Draft only\n' },
      viewports: ['desktop'],
    });
    expect(result.status).toBe('ok');
    expect(result.results[0]!.provenance!.source_kind).toBe('draft');
    expect(result.results[0]!.provenance!.artifact).toBeUndefined();
    const after = await harness.repo.listArtifacts({ scope: 'mine', userId: owner.userId, emails: [] });
    expect(after.items.length).toBe(before.items.length);
    expect(queue.calls[0]!.source.provenance.source_kind).toBe('draft');
  });

  it('enforces the opt-in scope, artifact scope and suppresses results on revocation during capture', async () => {
    harness = await createHarness({ env: { INSPECTION_ENABLED: 'true' } });
    const owner = await signIn(harness, 'inspect-gate-owner@example.com');
    const viewer = await signIn(harness, 'inspect-gate-viewer@example.com');
    const { slug, id } = await createArtifact(harness, owner, { content: '# gate\n' });
    await grant(harness, id, viewer.email, 'viewer');
    const queue = new FakeQueue();
    const service = makeService(harness, queue);

    const noScope = agentActor(owner, ['curio:read']);
    await expect(
      service.inspect(noScope, { source: { kind: 'artifact', artifact: slug } }),
    ).rejects.toMatchObject({ status: 403, code: 'missing_scope' });

    const scoped = agentActor(owner, ['curio:inspect', 'curio:read'], { artifactScope: ['another-slug'] });
    await expect(
      service.inspect(scoped, { source: { kind: 'artifact', artifact: slug } }),
    ).rejects.toMatchObject({ status: 403, code: 'artifact_scope_violation' });

    const viewerActor = agentActor(viewer, ['curio:inspect', 'curio:read']);
    const gate = deferred<void>();
    queue.handler = async (job) => {
      await gate.promise;
      return successResultFor(job);
    };
    const pending = service.inspect(viewerActor, {
      source: { kind: 'artifact', artifact: slug },
      viewports: ['desktop'],
    });
    await waitFor(() => queue.calls.length === 1);
    await harness.repo.revokeGrant(id, viewer.email, Date.now());
    gate.resolve();
    await expect(pending).rejects.toMatchObject({ status: 403, code: 'access_denied' });
    expect(await harness.repo.listAudit({ action: 'artifact.inspected' })).toHaveLength(0);
  });

  it('withholds manual results when the viewer loses access during the audit write', async () => {
    harness = await createHarness({ env: { INSPECTION_ENABLED: 'true' } });
    const owner = await signIn(harness, 'audit-owner@example.com');
    const viewer = await signIn(harness, 'audit-viewer@example.com');
    const { slug, id } = await createArtifact(harness, owner);
    await grant(harness, id, viewer.email, 'viewer');
    const record = audit.recordAudit;
    const entered = deferred();
    const resume = deferred();
    vi.spyOn(audit, 'recordAudit').mockImplementationOnce(async (repo, input) => {
      expect(input.action).toBe('artifact.inspected');
      entered.resolve();
      await resume.promise;
      return record(repo, input);
    });
    const pending = makeService(harness, new FakeQueue()).inspect(webActor(viewer), {
      source: { kind: 'artifact', artifact: slug }, viewports: ['desktop'],
    });
    await entered.promise;
    await harness.repo.revokeGrant(id, viewer.email, Date.now());
    resume.resolve();
    await expect(pending).rejects.toMatchObject({ status: 403, code: 'access_denied' });
  });

  it.each(['disabled proposal', 'unsupported diagram'])('withholds %s pins on revocation during audit', async (scenario) => {
    const disabled = scenario === 'disabled proposal';
    harness = await createHarness({ env: { INSPECTION_ENABLED: String(!disabled) } });
    const owner = await signIn(harness, 'unavailable-owner@example.com');
    const viewer = await signIn(harness, 'unavailable-viewer@example.com');
    const { slug, id } = await createArtifact(harness, owner, disabled ? {} : {
      type: MIME.EXCALIDRAW, content: JSON.stringify({ type: 'excalidraw', elements: [
        { id: 'edge', type: 'arrow', x: 0, y: 0, width: 120, height: 120 },
      ] }),
    });
    await grant(harness, id, viewer.email, 'viewer');
    const scopes = ['curio:inspect', 'curio:read'];
    await mintToken(harness, owner.userId, scopes);
    const tokenId = (await harness.repo.listTokens(owner.userId))[0]!.id;
    const actor = disabled ? agentActor(owner, scopes, { tokenId }) : webActor(viewer);
    let source: Record<string, unknown> = { kind: 'artifact', artifact: slug };
    if (disabled) {
      const staged = await webRequest(harness, owner, `/api/v1/artifacts/${slug}/proposals`, {
        method: 'POST', body: { content: '# staged', title: 'Staged' },
      });
      source = { kind: 'proposal', artifact: slug, proposal_id: (staged.body as { proposal: { id: string } }).proposal.id };
    }
    const record = audit.recordAudit;
    const entered = deferred();
    const resume = deferred();
    vi.spyOn(audit, 'recordAudit').mockImplementationOnce(async (repo, input) => {
      expect(input.details).toMatchObject({ status: 'unavailable' });
      entered.resolve();
      await resume.promise;
      return record(repo, input);
    });
    const queue = new FakeQueue();
    const pending = makeService(harness, queue).inspect(actor, { source, viewports: ['desktop'] });
    await entered.promise;
    if (disabled) await harness.repo.revokeToken(owner.userId, tokenId, Date.now());
    else await harness.repo.revokeGrant(id, viewer.email, Date.now());
    resume.resolve();
    await expect(pending).rejects.toMatchObject({ status: 403, code: 'access_denied' });
    expect(queue.calls).toHaveLength(0);
  });

  it('rejects CSV table expansion before dispatch and preserves quoted UTF-8 cells', async () => {
    harness = await createHarness({ env: { INSPECTION_ENABLED: 'true' } });
    const actor = webActor(await signIn(harness, 'inspect-csv@example.com'));
    const queue = new FakeQueue();
    const service = makeService(harness, queue);
    const inspect = (content: string) => service.inspect(actor, {
      source: { kind: 'draft', type: MIME.CSV, content }, viewports: ['desktop'],
    });
    await expect(inspect('x\n'.repeat(1_000_000))).rejects.toMatchObject({ status: 413, code: 'payload_too_large' });
    expect(queue.calls).toHaveLength(0);
    await inspect('a,b\r\n"é,&\n""hi""",<x>');
    expect(queue.calls[0]?.source.rendered_html).toContain('<tr><td>é,&amp;\n"hi"</td><td>&lt;x&gt;</td></tr>');
  });

  it('refuses an amplified stylesheet before dispatch and remains available for the next inspection', async () => {
    harness = await createHarness({ env: { INSPECTION_ENABLED: 'true' } });
    const owner = await signIn(harness, 'inspect-budget@example.com');
    const queue = new FakeQueue();
    const service = makeService(harness, queue);
    const actor = webActor(owner);
    const files = {
      'index.html': '<link rel="stylesheet" href="./theme.css">'.repeat(300),
      'theme.css': `/*${'x'.repeat(64 * 1024)}*/`,
    };
    await expect(service.inspect(actor, { source: { kind: 'draft', type: MIME.HTML, files } }))
      .rejects.toMatchObject({ status: 413, code: 'payload_too_large' });
    expect(queue.calls).toHaveLength(0);
    const next = await service.inspect(actor, {
      source: { kind: 'draft', type: MIME.HTML, content: '<p>Ready</p>' }, viewports: ['desktop'],
    });
    expect(next.capture_count).toBe(1);
  });

  it('suppresses a viewer’s implicit-current result if a newer version was published during capture', async () => {
    harness = await createHarness({ env: { INSPECTION_ENABLED: 'true' } });
    const owner = await signIn(harness, 'inspect-current-owner@example.com');
    const viewer = await signIn(harness, 'inspect-current-viewer@example.com');
    const { slug, id } = await createArtifact(harness, owner, { content: '# old' });
    await grant(harness, id, viewer.email, 'viewer');
    const queue = new FakeQueue();
    const gate = deferred();
    queue.handler = async (job) => { await gate.promise; return successResultFor(job); };
    const pending = makeService(harness, queue).inspect(webActor(viewer), {
      source: { kind: 'artifact', artifact: slug }, viewports: ['desktop'],
    });
    await waitFor(() => queue.calls.length === 1);
    expect((await webRequest(harness, owner, `/api/v1/artifacts/${slug}`, {
      method: 'PUT', body: { parent_version: 1, content: '# new' },
    })).status).toBe(200);
    expect(await harness.repo.findVersion(id, 1)).toBeDefined();
    gate.resolve();
    await expect(pending).rejects.toMatchObject({ code: 'inspection_source_changed' });
    expect(await harness.repo.listAudit({ action: 'artifact.inspected' })).toHaveLength(0);
  });

  it('suppresses both manual pixels and automated summaries when a pinned asset disappears', async () => {
    harness = await createHarness({ env: {
      INSPECTION_ENABLED: 'true', INSPECTION_AUTO_PUBLISH: 'true', INSPECTION_STORE_SUMMARIES: 'true',
    } });
    harness.curio.deps.artifacts.setPublishObserver(() => {});
    const owner = await signIn(harness, 'inspect-asset-owner@example.com');
    const actor = webActor(owner);
    const { slug, id } = await createArtifact(harness, owner, { content: '# image' });
    const asset = await harness.curio.deps.assets.upload(actor, slug, {
      filename: 'test.png', bytes: Buffer.from(PNG_BASE64, 'base64'),
    });
    const queue = new FakeQueue();
    const service = makeService(harness, queue);
    const gate = deferred();
    queue.handler = async (job) => { await gate.promise; return successResultFor(job); };
    const automation = new InspectionAutomation({ ...harness.curio.deps, inspection: service });
    automation.schedule({ artifactId: id, slug, ownerId: owner.userId, type: MIME.MARKDOWN, version: 1,
      contentSha256: (await harness.repo.findVersion(id, 1))!.contentSha256, actor });
    const pending = service.inspect(actor, { source: { kind: 'artifact', artifact: slug }, viewports: ['desktop'] });
    await waitFor(() => queue.calls.length === 3);
    expect(queue.calls.every((job) => job.source.assets?.[asset.id])).toBe(true);
    await harness.repo.deleteAsset(asset.id);
    gate.resolve();
    await expect(pending).rejects.toMatchObject({ code: 'inspection_source_changed' });
    await waitFor(() => automation.backlog() === 0);
    expect(await harness.repo.listInspectionSummaries(id, { version: 1 })).toEqual([]);
    expect(await harness.repo.listAudit({ action: 'artifact.inspected' })).toHaveLength(0);
  });

  it('binds disabled proposal and version responses without reading stored payloads', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'inspect-disabled-pins@example.com');
    const { slug, id } = await createArtifact(harness, owner, { content: '# base' });
    const staged = await webRequest(harness, owner, `/api/v1/artifacts/${slug}/proposals`, {
      method: 'POST', body: { content: '# staged', title: 'Staged' },
    });
    const proposalId = (staged.body as { proposal: { id: string } }).proposal.id;
    const base = (await harness.repo.findVersionMetadata(id, 1))!;
    const proposal = (await harness.repo.findProposal(proposalId))!;
    const versionBody = vi.spyOn(harness.repo, 'findVersion');
    const stagedBody = vi.spyOn(harness.repo, 'findProposal');
    const service = makeService(harness, new FakeQueue());
    for (const [source, digest] of [
      [{ kind: 'artifact', artifact: slug }, base.contentSha256],
      [{ kind: 'proposal', artifact: slug, proposal_id: proposalId, side: 'base' }, base.contentSha256],
      [{ kind: 'proposal', artifact: slug, proposal_id: proposalId, side: 'staged' }, proposal.contentSha256],
    ] as const) {
      const result = await service.inspect(webActor(owner), { source, viewports: ['desktop'] });
      expect(result).toMatchObject({ status: 'unavailable', results: [{ provenance: { content_sha256: digest } }] });
    }
    expect(versionBody).not.toHaveBeenCalled();
    expect(stagedBody).not.toHaveBeenCalled();
  });

  it('returns typed unavailable results when disabled and propagates worker failures as unavailable results', async () => {
    harness = await createHarness({ env: { INSPECTION_ENABLED: 'true' } });
    const owner = await signIn(harness, 'inspect-unavailable-owner@example.com');
    const { slug } = await createArtifact(harness, owner, { content: '# disabled\n' });
    const queue = new FakeQueue();
    const disabled = makeService(harness, queue, { ...harness.config, INSPECTION_ENABLED: false });
    const actor = webActor(owner);
    const disabledResult = await disabled.inspect(actor, {
      source: { kind: 'artifact', artifact: slug },
      viewports: ['desktop'],
    });
    expect(queue.calls).toHaveLength(0);
    expect(disabledResult.status).toBe('unavailable');
    expect(disabledResult.visual_judgment).toBe('not_available');
    expect(disabledResult.results[0]!.status).toBe('unavailable');

    queue.handler = (job) =>
      inspectionFailureResult(job, {
        code: 'render_timeout',
        category: 'budget',
        message: 'Inspection exceeded its deadline.',
        details: { reason: 'timeout', limit_ms: 100, observed_ms: 120 },
      });
    const failed = await makeService(harness, queue).inspect(actor, {
      source: { kind: 'artifact', artifact: slug },
      viewports: ['desktop'],
    });
    expect(failed.status).toBe('render_failed');
    expect(failed.capture_count).toBe(0);
    const audits = await harness.repo.listAudit({ action: 'artifact.inspected' });
    expect(
      audits.some(
        (entry) =>
          entry.details?.status === 'render_failed' &&
          entry.details?.error_code === 'render_timeout',
      ),
    ).toBe(true);
  });

  it('binds scaled viewport and full-page dimensions to the requested capture mode', async () => {
    harness = await createHarness({ env: { INSPECTION_ENABLED: 'true', INSPECTION_STORE_SUMMARIES: 'true' } });
    const owner = await signIn(harness, 'inspect-size@example.com');
    const { slug, id } = await createArtifact(harness, owner);
    const queue = new FakeQueue();
    const service = makeService(harness, queue);
    const actor = webActor(owner);
    const request = { source: { kind: 'artifact', artifact: slug }, viewports: [{ width: 320, height: 400, device_scale_factor: 2 }] };
    const full = { ...request, capture: { mode: 'full_page' } };
    const viewport = await png(640, 800);
    const page = await png(640, 1600);
    queue.handler = (job) => successResultFor(job, viewport);
    await expect(service.inspect(actor, request)).resolves.toMatchObject({ status: 'ok' });
    await expect(service.inspect(actor, full)).rejects.toMatchObject({ code: 'inspection_result_invalid' });
    queue.handler = (job) => successResultFor(job, page);
    await expect(service.inspect(actor, full)).resolves.toMatchObject({ status: 'ok' });
    await expect(service.inspect(actor, request)).rejects.toMatchObject({ code: 'inspection_result_invalid' });
    queue.handler = (job) => {
      const result = successResultFor(job, viewport);
      if (result.status !== 'ok') throw new Error('expected ok fixture');
      const tile = result.captures[0]!;
      result.captures = [1, 2].map((index) => ({
        ...tile, kind: 'segment', id: `tile-${index}`,
        geometry: { ...tile.geometry, scroll_y: (index - 1) * 400, segment: { index, count: 2 } },
      }));
      result.summary.capture_count = 2;
      result.summary.capture_bytes *= 2;
      return inspectResultSchema.parse(result);
    };
    await expect(service.inspect(actor, { ...request, capture: { mode: 'segmented', segments: 2 } }))
      .resolves.toMatchObject({ status: 'ok', capture_count: 2 });
    const tiny = await png(1, 1);
    queue.handler = (job) => {
      const result = successResultFor(job);
      if (result.status !== 'ok') throw new Error('expected ok fixture');
      Object.assign(result.captures[0]!, tiny);
      result.summary.capture_bytes = tiny.byte_length;
      return result;
    };
    await expect(service.inspect(actor, { ...request, viewports: ['desktop'] })).rejects.toMatchObject({ code: 'inspection_result_invalid' });
    expect(await harness.repo.listInspectionSummaries(id, { version: 1 })).toEqual([]);
  });

  it('rejects worker results that do not match pinned source/compare hashes, version, viewport or theme', async () => {
    harness = await createHarness({ env: { INSPECTION_ENABLED: 'true' } });
    const owner = await signIn(harness, 'inspect-mismatch-owner@example.com');
    const { slug } = await createArtifact(harness, owner, { content: '# mismatch v1\n' });
    const update = await webRequest(harness, owner, `/api/v1/artifacts/${slug}`, {
      method: 'PUT',
      body: { content: '# mismatch v2\n', parent_version: 1 },
    });
    expect(update.status, JSON.stringify(update.body)).toBe(200);
    const queue = new FakeQueue();
    const service = makeService(harness, queue);
    const actor = agentActor(owner, ['curio:inspect', 'curio:read']);
    const requestBase = { source: { kind: 'artifact', artifact: slug }, viewports: ['desktop'] };

    const tamper = (mutate: (result: Extract<InspectResult, { status: 'ok' }>) => void): void => {
      queue.handler = (job) => {
        const result = successResultFor(job);
        if (result.status !== 'ok') throw new Error('expected ok fixture');
        const copy = structuredClone(result);
        mutate(copy);
        return inspectResultSchema.parse(copy);
      };
    };

    tamper((result) => {
      result.provenance = { ...result.provenance, content_sha256: 'b'.repeat(64) };
      result.summary = { ...result.summary, content_sha256: 'b'.repeat(64) };
    });
    await expect(service.inspect(actor, requestBase)).rejects.toMatchObject({
      status: 502,
      code: 'inspection_result_invalid',
    });

    queue.handler = (job) => {
      const result = successResultFor(job);
      if (result.status !== 'ok') throw new Error('expected ok fixture');
      const copy = structuredClone(result);
      copy.provenance = { ...copy.provenance, version: 1 };
      copy.summary = { ...copy.summary, version: 1 };
      return inspectResultSchema.parse(copy);
    };
    await expect(service.inspect(actor, requestBase)).rejects.toMatchObject({
      status: 502,
      code: 'inspection_result_invalid',
    });

    tamper((result) => {
      result.summary = {
        ...result.summary,
        viewport_kind: 'mobile',
        viewport_width: 390,
        viewport_height: 844,
      };
      const capture = result.captures[0]!;
      result.captures[0] = {
        ...capture, ...mobile, viewport: 'mobile',
        geometry: { ...capture.geometry, viewport_width: 390, viewport_height: 844 },
      };
      result.summary.capture_bytes = mobile.byte_length;
    });
    await expect(service.inspect(actor, requestBase)).rejects.toMatchObject({
      status: 502,
      code: 'inspection_result_invalid',
    });

    tamper((result) => {
      result.summary = { ...result.summary, theme: 'dark' };
      result.captures[0] = { ...result.captures[0]!, theme: 'dark' };
    });
    const themeError = await service.inspect(actor, requestBase).catch((error: unknown) => error);
    expect(themeError).toMatchObject({ status: 502, code: 'inspection_result_invalid' });
    expect(JSON.stringify((themeError as { details?: unknown; message?: string }).details)).not.toContain(
      'mismatch',
    );
    expect((themeError as Error).message).not.toContain('mismatch');

    tamper((result) => {
      result.summary.diagnostics.page_error_count++;
    });
    await expect(service.inspect(actor, requestBase)).rejects.toMatchObject({ code: 'inspection_result_invalid' });

    queue.handler = (job) => {
      const failure = inspectionFailureResult(job, {
        code: 'worker_unavailable', category: 'unavailable', message: 'Unavailable',
      });
      failure.summary.device_scale_factor = 1;
      return inspectResultSchema.parse(failure);
    };
    await expect(service.inspect(actor, {
      ...requestBase, viewports: [{ width: 800, height: 600, device_scale_factor: 2 }],
    })).rejects.toMatchObject({ code: 'inspection_result_invalid' });

    // Internally consistent mobile metrics still cannot describe a desktop job.
    queue.handler = (job) => successResultFor({ ...job, options: { ...job.options, viewport: 'mobile' } });
    await expect(service.inspect(actor, { ...requestBase, compare_version: 1 })).rejects.toMatchObject({
      status: 502, code: 'inspection_result_invalid',
    });

    const comparisonRequest = { ...requestBase, compare_version: 1 };
    queue.handler = (job) => successResultFor(job);
    await expect(service.inspect(actor, comparisonRequest)).resolves.toMatchObject({ status: 'ok', capture_count: 2 });
    // A metrics-only result cannot stand in for the requested comparison composite.
    tamper((result) => {
      result.captures.pop();
      result.summary.capture_count = 1;
      result.summary.capture_bytes = result.captures[0]!.byte_length;
    });
    await expect(service.inspect(actor, comparisonRequest)).rejects.toMatchObject({
      code: 'inspection_result_invalid',
    });
    const composite = desktopComposite;
    tamper((result) => {
      Object.assign(result.captures[0]!, composite, { kind: 'comparison' });
      result.summary.capture_bytes = composite.byte_length;
    });
    await expect(service.inspect(actor, requestBase)).rejects.toMatchObject({ code: 'inspection_result_invalid' });
    tamper((result) => {
      result.comparison!.thresholds.max_diff_ratio = 0.5;
      result.summary.comparison!.max_diff_ratio = 0.5;
    });
    await expect(service.inspect(actor, comparisonRequest)).rejects.toMatchObject({
      code: 'inspection_result_invalid',
    });

    const reverse = { source: { kind: 'artifact', artifact: slug, version: 1 }, compare_version: 2, viewports: ['desktop'] };
    queue.handler = (job) => successResultFor(job);
    await expect(service.inspect(actor, reverse)).resolves.toMatchObject({ status: 'ok', capture_count: 2 });
    tamper((result) => {
      if (!result.comparison) throw new Error('expected comparison fixture');
      result.provenance = { ...result.provenance, compare_content_sha256: 'c'.repeat(64) };
      result.summary = { ...result.summary, compare_content_sha256: 'c'.repeat(64) };
      result.comparison = { ...result.comparison, compare_content_sha256: 'c'.repeat(64) };
    });
    await expect(service.inspect(actor, reverse)).rejects.toMatchObject({ status: 502, code: 'inspection_result_invalid' });
  });

  it('admits and times draft preparation before packaging and releases capacity on failure', async () => {
    harness = await createHarness({ env: { INSPECTION_ENABLED: 'true' } });
    const actor = webActor(await signIn(harness, 'inspect-preparation@example.com'));
    const { repo, policy, logger, artifacts } = harness.curio.deps;
    const queue = new FakeQueue();
    const gate = deferred();
    const entered = deferred();
    let preparations = 0;
    let packages = 0;
    let now = Date.now();
    const service = (enabled: boolean) => new InspectionService({
      repo, policy, logger, config: { ...harness!.config, INSPECTION_ENABLED: enabled }, queue,
      queueLimits: { maxConcurrent: 1 }, now: () => now,
      vendorDir: () => { packages++; return undefined; },
      prepareAndScan: async (...args) => {
        preparations++;
        entered.resolve();
        await gate.promise;
        return artifacts.prepareAndScan(...args);
      },
    });
    const input = { source: { kind: 'draft', type: MIME.MARKDOWN, content: '# Test' }, viewports: ['desktop'], deadline_ms: 100 };
    await expect(service(false).inspect(actor, input)).resolves.toMatchObject({ status: 'unavailable' });
    expect(preparations).toBe(0);
    const enabled = service(true);
    const pending = enabled.inspect(actor, input);
    await entered.promise;
    await expect(enabled.inspect(actor, input)).rejects.toMatchObject({ status: 503, code: 'work_overloaded' });
    expect(preparations).toBe(1);
    now += 101;
    gate.resolve();
    await expect(pending).rejects.toMatchObject({ status: 504, code: 'inspection_timeout' });
    expect(packages).toBe(0);
    expect(queue.calls).toHaveLength(0);
    await expect(enabled.inspect(actor, input)).resolves.toMatchObject({ status: 'ok' });
    expect(packages).toBe(1);
  });

  it('times out a stalled draft without freeing its slot for more uncancellable preparation', async () => {
    harness = await createHarness({ env: { INSPECTION_ENABLED: 'true' } });
    const actor = webActor(await signIn(harness, 'inspect-stalled@example.com'));
    const { repo, policy, logger, artifacts } = harness.curio.deps;
    const gate = deferred();
    const queue = new FakeQueue();
    const service = new InspectionService({
      repo, policy, logger, queue, config: harness.config, queueLimits: { maxConcurrent: 1 },
      prepareAndScan: async (...args) => {
        const prepared = await artifacts.prepareAndScan(...args);
        await gate.promise;
        return prepared;
      },
    });
    const input = { source: { kind: 'draft', type: MIME.MARKDOWN, content: 'stalled' }, viewports: ['desktop'], deadline_ms: 100 };
    try {
      await expect(service.inspect(actor, input)).rejects.toMatchObject({ code: 'inspection_timeout' });
      await expect(service.inspect(actor, input)).rejects.toMatchObject({ code: 'work_overloaded' });
    } finally {
      gate.resolve();
    }
    await new Promise((resolve) => setImmediate(resolve));
    expect(queue.calls).toHaveLength(0);
  }, 3000);

  it('enforces the remaining aggregate deadline for slow preparation and rejects late results', async () => {
    harness = await createHarness({ env: { INSPECTION_ENABLED: 'true' } });
    const owner = await signIn(harness, 'inspect-deadline-owner@example.com');
    const { slug } = await createArtifact(harness, owner, { content: '# DEADLINE_SECRET\n' });
    const actor = webActor(owner);

    // Slow preparation eats into the aggregate deadline before anything is queued.
    const prepQueue = new FakeQueue();
    const slowPolicy = {
      get: async () => {
        await new Promise((resolve) => setTimeout(resolve, 60));
        return harness!.curio.deps.policy.get();
      },
    } as unknown as typeof harness.curio.deps.policy;
    const slowPrepService = new InspectionService({
      repo: harness.curio.deps.repo,
      policy: slowPolicy,
      config: harness.config,
      logger: harness.curio.deps.logger,
      artifacts: harness.curio.deps.artifacts,
      assets: harness.curio.deps.assets,
      queue: prepQueue,
    });
    await expect(
      slowPrepService.inspect(actor, {
        source: { kind: 'artifact', artifact: slug },
        viewports: ['desktop'],
        deadline_ms: 100,
      }),
    ).rejects.toMatchObject({
      status: 504,
      code: 'inspection_timeout',
      details: { reason: 'timeout', limit_ms: 100 },
    });
    expect(prepQueue.calls).toHaveLength(0);

    // A capture that finishes after the aggregate deadline is rejected, never clamped.
    const lateQueue = new FakeQueue();
    lateQueue.handler = async (job) => {
      await new Promise((resolve) => setTimeout(resolve, 140));
      return successResultFor(job);
    };
    const lateError = await makeService(harness, lateQueue)
      .inspect(actor, {
        source: { kind: 'artifact', artifact: slug },
        viewports: ['desktop'],
        deadline_ms: 100,
      })
      .catch((error: unknown) => error);
    expect(lateError).toMatchObject({
      status: 504,
      code: 'inspection_timeout',
      details: { reason: 'timeout', limit_ms: 100 },
    });
    expect((lateError as Error).message).not.toContain('DEADLINE_SECRET');
    expect(JSON.stringify((lateError as { details?: unknown }).details)).not.toContain('DEADLINE_SECRET');
    expect(lateQueue.calls).toHaveLength(1);

    // A worker-reported elapsed time beyond its remaining budget is also rejected.
    const elapsedQueue = new FakeQueue();
    elapsedQueue.handler = (job) => {
      const result = successResultFor(job);
      if (result.status !== 'ok') return result;
      return {
        ...result,
        elapsed_ms: 150,
        summary: { ...result.summary, elapsed_ms: 150 },
      };
    };
    await expect(
      makeService(harness, elapsedQueue).inspect(actor, {
        source: { kind: 'artifact', artifact: slug },
        viewports: ['desktop'],
        deadline_ms: 100,
      }),
    ).rejects.toMatchObject({ status: 504, code: 'inspection_timeout' });
  });

  it('reads only authorized exact-version stored summaries, filtered by content hash', async () => {
    harness = await createHarness({
      env: { INSPECTION_ENABLED: 'true', INSPECTION_STORE_SUMMARIES: 'true' },
    });
    const owner = await signIn(harness, 'inspect-summary-owner@example.com');
    const outsider = await signIn(harness, 'inspect-summary-outsider@example.com');
    const { slug, id } = await createArtifact(harness, owner, { content: '# v1\n' });
    const v1 = (await harness.repo.findVersion(id, 1))!;
    const update = await webRequest(harness, owner, `/api/v1/artifacts/${slug}`, {
      method: 'PUT',
      body: { content: '# v2\n', parent_version: 1 },
    });
    expect(update.status, JSON.stringify(update.body)).toBe(200);
    const service = makeService(harness, new FakeQueue());
    const diag = diagnostics();
    const summary = buildInspectSummary({
      job_id: '11111111-1111-4111-8111-111111111111',
      provenance: {
        source_kind: 'artifact',
        artifact: slug,
        version: 1,
        content_sha256: v1.contentSha256,
      },
      status: 'ok',
      viewport: 'desktop',
      theme: 'light',
      capture_count: 1,
      capture_bytes: PNG_BYTES,
      step_count: 0,
      elapsed_ms: 10,
      diagnostics: diag,
    });
    await harness.repo.upsertInspectionSummary({
      artifactId: id,
      version: 1,
      contentSha256: v1.contentSha256,
      trigger: 'publish',
      summary,
      recordedAt: Date.now(),
    });

    const ownerAgent = agentActor(owner, ['curio:inspect', 'curio:read']);
    const view = await service.summaries(ownerAgent, slug, { version: 1 });
    expect(view).toMatchObject({
      slug,
      enabled: true,
      applicable: true,
      version: 1,
      content_sha256: v1.contentSha256,
    });
    expect(view.summaries).toHaveLength(1);
    expect(view.summaries[0]!.summary.job_id).toBe(summary.job_id);

    // Current version has no summaries for another hash; raw v1 rows are not mixed in.
    const current = await service.summaries(ownerAgent, slug);
    expect(current.version).toBe(2);
    expect(current.summaries).toEqual([]);

    await expect(
      service.summaries(agentActor(outsider, ['curio:inspect', 'curio:read']), slug, { version: 1 }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      service.summaries(agentActor(owner, ['curio:read']), slug, { version: 1 }),
    ).rejects.toMatchObject({ status: 403, code: 'missing_scope' });
    await expect(
      service.summaries(
        agentActor(owner, ['curio:inspect', 'curio:read'], { artifactScope: ['other'] }),
        slug,
        { version: 1 },
      ),
    ).rejects.toMatchObject({ status: 403, code: 'artifact_scope_violation' });

    const repo = harness.repo;
    const list = repo.listInspectionSummaries.bind(repo);
    vi.spyOn(repo, 'listInspectionSummaries').mockImplementationOnce(async (...args) => {
      const rows = await list(...args);
      await repo.deleteVersion(id, 1);
      return rows;
    });
    await expect(service.summaries(ownerAgent, slug, { version: 1 })).rejects.toMatchObject({
      status: 404,
      code: 'version_pruned',
    });
  });
});

describe('automatic post-publish inspection', () => {
  it('rolls back all summaries if the publication claim expires during the last upsert', async () => {
    harness = await createHarness({ env: {
      INSPECTION_ENABLED: 'true', INSPECTION_AUTO_PUBLISH: 'true', INSPECTION_STORE_SUMMARIES: 'true',
    } });
    const { repo, artifacts } = harness.curio.deps;
    artifacts.setPublishObserver(() => {});
    const owner = await signIn(harness, 'claim-expiry@example.com');
    const { id, slug } = await createArtifact(harness, owner);
    const { contentSha256 } = (await repo.findVersion(id, 1))!;
    const inspection = makeService(harness, new FakeQueue());
    let now = Date.now();
    let writes = 0;
    const automation = new InspectionAutomation({ ...harness.curio.deps, inspection, now: () => now });
    const inspect = inspection.inspect.bind(inspection);
    vi.spyOn(inspection, 'inspect').mockImplementationOnce(async (...args) => {
      const result = await inspect(...args);
      const transaction = repo.transaction.bind(repo);
      vi.spyOn(repo, 'transaction').mockImplementationOnce((fn, options) => transaction(async tx => {
        const upsert = tx.upsertInspectionSummary.bind(tx);
        vi.spyOn(tx, 'upsertInspectionSummary').mockImplementation(async input => {
          const row = await upsert(input);
          if (++writes === result.results.length) now += 600_000;
          return row;
        });
        return fn(tx);
      }, options));
      return result;
    });
    automation.schedule({ artifactId: id, slug, version: 1, contentSha256, actor: webActor(owner) });
    await waitFor(() => automation.backlog() === 0);
    expect(writes).toBe(2);
    expect(await repo.listInspectionSummaries(id, { version: 1 })).toEqual([]);
  });

  it('rechecks the publisher in the summary transaction and releases the claim on revocation', async () => {
    harness = await createHarness({ env: {
      INSPECTION_ENABLED: 'true', INSPECTION_AUTO_PUBLISH: 'true', INSPECTION_STORE_SUMMARIES: 'true',
    } });
    const { repo, artifacts } = harness.curio.deps;
    artifacts.setPublishObserver(() => {});
    const owner = await signIn(harness, 'commit-owner@example.com');
    const editor = await signIn(harness, 'commit-editor@example.com');
    const { id, slug } = await createArtifact(harness, owner);
    await grant(harness, id, editor.email, 'editor');
    const { contentSha256 } = (await repo.findVersion(id, 1))!;
    const inspection = makeService(harness, new FakeQueue());
    const automation = new InspectionAutomation({ ...harness.curio.deps, inspection });
    const entered = deferred();
    const resume = deferred();
    const inspect = inspection.inspect.bind(inspection);
    vi.spyOn(inspection, 'inspect').mockImplementationOnce(async (...args) => {
      const result = await inspect(...args);
      const transaction = repo.transaction.bind(repo);
      vi.spyOn(repo, 'transaction').mockImplementationOnce(async (fn, options) => {
        entered.resolve();
        await resume.promise;
        return transaction(fn, options);
      });
      return result;
    });
    automation.schedule({ artifactId: id, slug, version: 1, contentSha256, actor: webActor(editor) });
    await entered.promise;
    await repo.revokeGrant(id, editor.email, Date.now());
    resume.resolve();
    await waitFor(() => automation.backlog() === 0);
    expect(await repo.listInspectionSummaries(id, { version: 1 })).toEqual([]);
    const now = Date.now();
    expect(await repo.acquireInspectionClaim({ artifactId: id, version: 1, contentSha256,
      trigger: 'publish', now, expiresAt: now + 1000 })).toMatchObject({ outcome: 'claimed' });
  });

  it('never redirects an identified publication to a replacement with the same slug and digest', async () => {
    harness = await createHarness({ env: {
      INSPECTION_ENABLED: 'true', INSPECTION_AUTO_PUBLISH: 'true', INSPECTION_STORE_SUMMARIES: 'true',
    } });
    const { repo, policy, logger, artifacts } = harness.curio.deps;
    artifacts.setPublishObserver(() => {});
    const owner = await signIn(harness, 'replacement@example.com');
    const { id, slug } = await createArtifact(harness, owner);
    const original = (await repo.findArtifactById(id))!;
    const version = (await repo.findVersion(id, 1))!;
    const queue = new FakeQueue();
    const automation = new InspectionAutomation({ repo, policy, logger, config: harness.config, inspection: makeService(harness, queue) });
    const claim = vi.spyOn(repo, 'acquireInspectionClaim');
    const resume = deferred();
    const lookup = repo.findArtifactById.bind(repo);
    vi.spyOn(repo, 'findArtifactById').mockImplementationOnce(async (key) => {
      await resume.promise;
      return lookup(key);
    });
    const event = { slug, version: 1, contentSha256: version.contentSha256, actor: webActor(owner) };
    automation.schedule({ ...event, artifactId: id });
    expect(await repo.purgeArtifact(id)).toBe(true);
    const replacement = crypto.randomUUID();
    await repo.insertArtifact({ ...original, id: replacement });
    await repo.insertVersion({ ...version, id: crypto.randomUUID(), artifactId: replacement });
    resume.resolve();
    await waitFor(() => automation.backlog() === 0);
    automation.schedule({ ...event, artifactId: replacement, slug: 'different-slug' });
    await waitFor(() => automation.backlog() === 0);
    expect(claim).not.toHaveBeenCalled();
    expect(queue.calls).toHaveLength(0);
    expect(await repo.listInspectionSummaries(replacement, { version: 1 })).toEqual([]);
    automation.schedule(event); // Legacy events without IDs still use the slug.
    await waitFor(() => automation.backlog() === 0);
    expect(await repo.listInspectionSummaries(replacement, { version: 1 })).toHaveLength(2);
  });

  it('runs only after committed supported versions, skips no-ops, dedupes, stores sanitized summaries and never fails publishes', async () => {
    harness = await createHarness({
      env: {
        INSPECTION_ENABLED: 'true',
        INSPECTION_AUTO_PUBLISH: 'true',
        INSPECTION_STORE_SUMMARIES: 'true',
      },
    });
    const owner = await signIn(harness, 'inspect-auto-owner@example.com');
    const queue = new FakeQueue();
    const service = makeService(harness, queue);
    const automation = new InspectionAutomation({
      repo: harness.curio.deps.repo,
      policy: harness.curio.deps.policy,
      config: harness.config,
      logger: harness.curio.deps.logger,
      inspection: service,
    });
    harness.curio.deps.artifacts.setPublishObserver((event) => automation.schedule(event));

    const { slug, id } = await createArtifact(harness, owner, {
      title: 'Auto diff',
      content: '# AUTO_SECRET_V1\n',
    });
    await waitFor(async () => (await harness!.repo.listInspectionSummaries(id, { version: 1 })).length === 2);
    const v1Summaries = await harness.repo.listInspectionSummaries(id, { version: 1 });
    expect(v1Summaries.map((row) => row.trigger)).toEqual(['publish', 'publish']);
    expect(v1Summaries.every((row) => row.summary.status === 'ok')).toBe(true);
    expect(JSON.stringify(v1Summaries)).not.toContain('AUTO_SECRET_V1');
    expect(JSON.stringify(v1Summaries)).not.toContain(PNG_BASE64);
    expect(await harness.repo.listCheckRuns(id)).toEqual([]);

    const v2 = await webRequest(harness, owner, `/api/v1/artifacts/${slug}`, {
      method: 'PUT',
      body: { content: '# AUTO_SECRET_V2\n', parent_version: 1 },
    });
    expect(v2.status, JSON.stringify(v2.body)).toBe(200);
    await waitFor(async () => (await harness!.repo.listInspectionSummaries(id, { version: 2 })).length === 2);

    // No-op update mints no version and schedules no inspection.
    const callsAfterV2 = queue.calls.length;
    const noOp = await webRequest(harness, owner, `/api/v1/artifacts/${slug}`, {
      method: 'PUT',
      body: { content: '# AUTO_SECRET_V2\n', parent_version: 2 },
    });
    expect(noOp.status).toBe(200);
    expect((noOp.body as { no_op?: boolean }).no_op).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(queue.calls.length).toBe(callsAfterV2);

    // Duplicate schedule events for the same exact version dedupe to one fan-out.
    const v2Row = (await harness.repo.findVersion(id, 2))!;
    const dupEvent = {
      artifactId: id,
      slug,
      ownerId: owner.userId,
      type: MIME.MARKDOWN,
      version: 2,
      contentSha256: v2Row.contentSha256,
      actor: webActor(owner),
    };
    automation.schedule(dupEvent);
    automation.schedule(dupEvent);
    await waitFor(() => queue.calls.length === callsAfterV2 + 2);
    await waitFor(() => automation.backlog() === 0);

    // Worker errors never fail the publication itself.
    queue.handler = () => Promise.reject(new Error('worker exploded'));
    const v3 = await webRequest(harness, owner, `/api/v1/artifacts/${slug}`, {
      method: 'PUT',
      body: { content: '# AUTO_SECRET_V3\n', parent_version: 2 },
    });
    expect(v3.status, JSON.stringify(v3.body)).toBe(200);
    await waitFor(() => automation.backlog() === 0);
    expect((await harness.repo.listInspectionSummaries(id, { version: 3 })).length).toBe(0);

    // Revocation during an automatic capture suppresses the summary.
    const editor = await signIn(harness, 'inspect-auto-editor@example.com');
    await grant(harness, id, editor.email, 'editor');
    const gate = deferred<void>();
    queue.handler = async (job) => {
      await gate.promise;
      return successResultFor(job);
    };
    const next = await webRequest(harness, editor, `/api/v1/artifacts/${slug}`, {
      method: 'PUT',
      body: { content: '# AUTO_SECRET_V4\n', parent_version: 3 },
    });
    expect(next.status, JSON.stringify(next.body)).toBe(200);
    await waitFor(() => automation.backlog() > 0);
    await harness.repo.revokeGrant(id, editor.email, Date.now());
    gate.resolve();
    await waitFor(() => automation.backlog() === 0);
    expect((await harness.repo.listInspectionSummaries(id, { version: 4 })).length).toBe(0);

    // A mismatched automatic worker result is rejected before any summary is stored.
    queue.handler = (job) => {
      const result = successResultFor(job);
      if (result.status !== 'ok') return result;
      return {
        ...result,
        provenance: { ...result.provenance!, content_sha256: 'd'.repeat(64) },
        summary: { ...result.summary, content_sha256: 'd'.repeat(64) },
      };
    };
    const v5 = await webRequest(harness, owner, `/api/v1/artifacts/${slug}`, {
      method: 'PUT',
      body: { content: '# AUTO_SECRET_V5\n', parent_version: 4 },
    });
    expect(v5.status, JSON.stringify(v5.body)).toBe(200);
    await waitFor(() => automation.backlog() === 0);
    expect((await harness.repo.listInspectionSummaries(id, { version: 5 })).length).toBe(0);

    // Browser checks remain empty and sharing outcomes are untouched by automated runs.
    expect(await harness.repo.listCheckRuns(id)).toEqual([]);
  });

  it('schedules fork, duplicate, template copies and proposal merges without changing outcomes', async () => {
    harness = await createHarness({
      env: {
        INSPECTION_ENABLED: 'true',
        INSPECTION_AUTO_PUBLISH: 'true',
        INSPECTION_STORE_SUMMARIES: 'true',
      },
    });
    const owner = await signIn(harness, 'inspect-auto-copies@example.com');
    const queue = new FakeQueue();
    const service = makeService(harness, queue);
    const automation = new InspectionAutomation({
      repo: harness.curio.deps.repo,
      policy: harness.curio.deps.policy,
      config: harness.config,
      logger: harness.curio.deps.logger,
      inspection: service,
    });
    harness.curio.deps.artifacts.setPublishObserver((event) => automation.schedule(event));

    const { slug } = await createArtifact(harness, owner, { content: '# source\n' });
    await waitFor(() => automation.backlog() === 0);

    const fork = await webRequest(harness, owner, `/api/v1/artifacts/${slug}/fork`, {
      method: 'POST',
      body: {},
    });
    expect(fork.status, JSON.stringify(fork.body)).toBe(201);
    const forkSlug = (fork.body as { slug: string }).slug;
    const forkArtifact = (await harness.repo.findArtifactBySlug(forkSlug))!;
    await waitFor(async () => (await harness!.repo.listInspectionSummaries(forkArtifact.id, { version: 1 })).length === 2);

    const duplicate = await webRequest(harness, owner, `/api/v1/artifacts/${slug}/duplicate`, {
      method: 'POST',
      body: {},
    });
    expect(duplicate.status, JSON.stringify(duplicate.body)).toBe(201);
    const dupSlug = (duplicate.body as { slug: string }).slug;
    const dupArtifact = (await harness.repo.findArtifactBySlug(dupSlug))!;
    await waitFor(async () => (await harness!.repo.listInspectionSummaries(dupArtifact.id, { version: 1 })).length === 2);

    // Proposal merge goes through update(), so the merged version is inspected too and the
    // proposal outcome is unchanged.
    const proposal = await webRequest(harness, owner, `/api/v1/artifacts/${slug}/proposals`, {
      method: 'POST',
      body: { content: '# merged content\n', title: 'Merge me' },
    });
    expect(proposal.status, JSON.stringify(proposal.body)).toBe(201);
    const proposalId = (proposal.body as { proposal: { id: string } }).proposal.id;
    const merge = await webRequest(harness, owner, `/api/v1/artifacts/${slug}/proposals/${proposalId}/merge`, {
      method: 'POST',
      body: {},
    });
    expect(merge.status, JSON.stringify(merge.body)).toBe(200);
    const sourceArtifact = (await harness.repo.findArtifactBySlug(slug))!;
    expect(sourceArtifact.currentVersion).toBe(2);
    await waitFor(async () =>
      (await harness!.repo.listInspectionSummaries(sourceArtifact.id, { version: 2 })).length === 2,
    );
  });
});
