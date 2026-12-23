/**
 * Visual inspection source resolution, reauthorization and offline rendering.
 *
 * Covers exact version/bundle/proposal/draft pinning, permission and artifact-scope gates,
 * fail-closed revocation/prune/no-live-fallback checks, clean-asset-only offline output,
 * offline capability limitations, slides without speaker notes and Mermaid/SVG rendering.
 */

import { execFile } from 'node:child_process';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { tmpdir } from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { afterEach, describe, expect, it } from 'vitest';
import {
  MAX_INSPECT_CAPTURES,
  MIME,
  inspectJobOptionsForViewport,
  inspectRequestSchema,
  type InspectSource,
} from '@curio/shared';
import { createHarness, type Harness } from './helpers.js';
import { createArtifact, grant, signIn, webRequest, type Session } from './support.js';
import type { Actor } from '../src/context.js';
import {
  buildInspectRenderPackage,
  buildInspectionSnapshot,
  inspectionCapabilityLimitations,
  INSPECTION_HTML_CSP,
  INSPECTION_OFFLINE_ORIGIN,
} from '../src/services/inspectionRender.js';
import {
  loadInspectionAssets,
  reauthorizeInspectionSource,
  resolveInspectionSource,
  type InspectionSourceDeps,
} from '../src/services/inspectionSources.js';

let harness: Harness | undefined;
const tempDirs: string[] = [];
afterEach(async () => {
  if (harness) await harness.close();
  harness = undefined;
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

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

function agentActor(session: Session, scopes: Actor['scopes'] = ['curio:read', 'curio:write'], extra: Partial<Actor> = {}): Actor {
  return {
    ...webActor(session),
    kind: 'agent',
    scopes,
    via: 'agent',
    clientName: 'vitest-agent',
    tokenId: 'token-1',
    ...extra,
  };
}

function deps(h: Harness): InspectionSourceDeps {
  return {
    repo: h.repo,
    policy: h.curio.deps.policy,
    artifacts: h.curio.deps.artifacts,
    assets: h.curio.deps.assets,
  };
}

function optionsFor(
  h: Harness,
  source: InspectSource,
  overrides: Record<string, unknown> = {},
) {
  const request = inspectRequestSchema.parse({
    source,
    viewports: ['desktop'],
    ...overrides,
  });
  return inspectJobOptionsForViewport(request, 'desktop');
}

function renderHtmlFrom(snapshot: { rendered_html?: string | null; files?: Record<string, string> | null }): string {
  return snapshot.rendered_html ?? snapshot.files?.['index.html'] ?? '';
}

async function publish(h: Harness, session: Session, slug: string, body: Record<string, unknown>): Promise<void> {
  const res = await webRequest(h, session, `/api/v1/artifacts/${slug}`, { method: 'PUT', body });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
}

async function uploadCleanPng(h: Harness, session: Session, slug: string, fill = '#3366ff'): Promise<string> {
  // Minimal valid 1x1 PNG bytes; sharp re-encodes on upload.
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
    'base64',
  );
  void fill;
  const form = new FormData();
  form.append('file', new Blob([png as unknown as BlobPart], { type: 'image/png' }), 'logo.png');
  const res = await h.app.fetch(
    new Request(`${h.config.baseUrl}/api/v1/artifacts/${slug}/assets`, {
      method: 'POST',
      headers: { cookie: `curio_session=${session.cookie}`, origin: h.config.baseUrl },
      body: form,
    }),
  );
  const text = await res.text();
  expect(res.status, text).toBe(201);
  return (JSON.parse(text) as { asset: { id: string } }).asset.id;
}

describe('inspection source resolution and authorization', () => {
  it('pins an exact published version and fails closed on pruned or out-of-scope sources', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'inspect-owner@example.com');
    const { slug, id } = await createArtifact(harness, owner, { title: 'Inspect page', content: '<p>v1</p>' });
    await publish(harness, owner, slug, { parent_version: 1, content: '<p>v2</p>' });
    await publish(harness, owner, slug, { parent_version: 2, content: '<p>v3</p>' });

    const actor = agentActor(owner);
    const current = await resolveInspectionSource(actor, { kind: 'artifact', artifact: slug }, deps(harness));
    expect(current.primary.provenance).toMatchObject({
      source_kind: 'artifact',
      artifact: slug,
      version: 3,
    });
    expect(current.primary.content).toBe('<p>v3</p>');
    expect(current.fingerprint.version).toBe(3);

    const historical = await resolveInspectionSource(
      actor,
      { source: { kind: 'artifact', artifact: slug, version: 1 }, compare_version: 2 },
      deps(harness),
    );
    expect(historical.primary.provenance.version).toBe(1);
    expect(historical.compare?.provenance.version).toBe(2);
    expect(historical.fingerprint.compareVersion).toBe(2);

    // Artifact-scoped credentials may only resolve allowlisted slugs.
    const scoped = agentActor(owner, ['curio:read'], { artifactScope: ['other-slug'] });
    await expect(
      resolveInspectionSource(scoped, { kind: 'artifact', artifact: slug }, deps(harness)),
    ).rejects.toMatchObject({ status: 403, code: 'artifact_scope_violation' });

    // Anonymous/public-link visitors never inspect.
    const anonymous: Actor = {
      ...actor,
      kind: 'anonymous',
      userId: null,
      email: null,
      via: 'anonymous',
      scopes: [],
    };
    await expect(
      resolveInspectionSource(anonymous, { kind: 'artifact', artifact: slug }, deps(harness)),
    ).rejects.toMatchObject({ status: 403 });

    // Pruned versions fail without substituting the live version.
    await harness.repo.deleteVersion(id, 1);
    await expect(
      resolveInspectionSource(actor, { kind: 'artifact', artifact: slug, version: 1 }, deps(harness)),
    ).rejects.toMatchObject({ status: 404, code: 'version_pruned' });

    // Revocation between resolution and reauthorization fails closed before bytes are read.
    const resolved = await resolveInspectionSource(actor, { kind: 'artifact', artifact: slug }, deps(harness));
    const stranger = await signIn(harness, 'inspect-stranger@example.com');
    await expect(reauthorizeInspectionSource(webActor(stranger), resolved, deps(harness))).rejects.toMatchObject({
      status: 403,
      code: 'access_denied',
    });
    await expect(loadInspectionAssets(webActor(stranger), resolved, deps(harness))).rejects.toMatchObject({
      status: 403,
    });
  });

  it('resolves exact proposal base/staged payloads with review permissions and no live fallback', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'proposal-owner@example.com');
    const contributor = await signIn(harness, 'proposal-contributor@example.com');
    const { slug, id } = await createArtifact(harness, owner, { title: 'Proposal doc', content: '# base\n' });
    await grant(harness, id, contributor.email, 'contributor');
    const staged = await webRequest(harness, contributor, `/api/v1/artifacts/${slug}/proposals`, {
      method: 'POST',
      body: { content: '# staged\n', title: 'Staged edit' },
    });
    expect(staged.status, JSON.stringify(staged.body)).toBe(201);
    const proposalId = (staged.body as { proposal: { id: string } }).proposal.id;

    // Author (contributor) may inspect their own proposal; staged exact hash is pinned.
    const authorActor = agentActor(contributor, ['curio:read']);
    const stagedResolved = await resolveInspectionSource(
      authorActor,
      { kind: 'proposal', artifact: slug, proposal_id: proposalId, side: 'staged' },
      deps(harness),
    );
    expect(stagedResolved.primary.provenance).toMatchObject({
      source_kind: 'proposal',
      artifact: slug,
      proposal_id: proposalId,
      proposal_side: 'staged',
      base_version: 1,
    });
    expect(stagedResolved.primary.content).toBe('# staged\n');
    expect(stagedResolved.primary.provenance.content_sha256).toBe(
      (await harness.repo.findProposal(proposalId))!.contentSha256,
    );

    // A different contributor without review permission may not inspect it.
    const other = await signIn(harness, 'proposal-other@example.com');
    await grant(harness, id, other.email, 'contributor');
    await expect(
      resolveInspectionSource(
        agentActor(other, ['curio:read']),
        { kind: 'proposal', artifact: slug, proposal_id: proposalId, side: 'staged' },
        deps(harness),
      ),
    ).rejects.toMatchObject({ status: 403 });

    // A viewer cannot read history or review.
    const viewer = await signIn(harness, 'proposal-viewer@example.com');
    await grant(harness, id, viewer.email, 'viewer');
    await expect(
      resolveInspectionSource(
        agentActor(viewer, ['curio:read']),
        { kind: 'proposal', artifact: slug, proposal_id: proposalId, side: 'staged' },
        deps(harness),
      ),
    ).rejects.toMatchObject({ status: 403 });

    // Base side resolves the immutable base, and after pruning fails without live fallback.
    const ownerActor = agentActor(owner, ['curio:read']);
    const baseResolved = await resolveInspectionSource(
      ownerActor,
      { kind: 'proposal', artifact: slug, proposal_id: proposalId, side: 'base' },
      deps(harness),
    );
    expect(baseResolved.primary.content).toBe('# base\n');
    expect(baseResolved.primary.provenance.proposal_side).toBe('base');
    await harness.repo.deleteVersion(id, 1);
    await expect(
      resolveInspectionSource(
        ownerActor,
        { kind: 'proposal', artifact: slug, proposal_id: proposalId, side: 'base' },
        deps(harness),
      ),
    ).rejects.toMatchObject({ status: 404, code: 'source_pruned' });

    // Revoking the author's grant after resolution fails reauthorization.
    await harness.repo.revokeGrant(id, contributor.email, Date.now());
    await expect(reauthorizeInspectionSource(authorActor, stagedResolved, deps(harness))).rejects.toMatchObject({
      status: 403,
    });
  });

  it('requires write authority for standalone drafts, rejects artifact-scoped drafts, and never writes versions', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'draft-owner@example.com');
    const artifactsBefore = await harness.repo.listArtifacts({ scope: 'mine', userId: owner.userId, emails: [] });

    const readOnly = agentActor(owner, ['curio:read']);
    await expect(
      resolveInspectionSource(readOnly, { kind: 'draft', type: MIME.MARKDOWN, content: '# secret draft' }, deps(harness)),
    ).rejects.toMatchObject({ status: 403, code: 'missing_scope' });

    const scoped = agentActor(owner, ['curio:read', 'curio:write'], { artifactScope: ['only-one'] });
    await expect(
      resolveInspectionSource(scoped, { kind: 'draft', type: MIME.MARKDOWN, content: '# draft' }, deps(harness)),
    ).rejects.toMatchObject({ status: 403, code: 'artifact_scope_violation' });

    const writer = agentActor(owner, ['curio:read', 'curio:write']);
    const draft = await resolveInspectionSource(
      writer,
      { kind: 'draft', type: MIME.MARKDOWN, content: '# draft\n\n<!-- notes: hidden -->\n\nBody' },
      deps(harness),
    );
    expect(draft.primary.provenance.source_kind).toBe('draft');
    expect(draft.primary.artifactId).toBeNull();
    // No artifact/version row was created for a draft.
    const artifactsAfter = await harness.repo.listArtifacts({ scope: 'mine', userId: owner.userId, emails: [] });
    expect(artifactsAfter.items.length).toBe(artifactsBefore.items.length);

    // Invalid drafts fail through the same publishing validation (invalid JSON/encoding).
    await expect(
      resolveInspectionSource(writer, { kind: 'draft', type: MIME.JSON, content: '{bad' }, deps(harness)),
    ).rejects.toMatchObject({ status: 400, code: 'json_invalid' });
    await expect(
      resolveInspectionSource(writer, { kind: 'draft', type: MIME.MARKDOWN, content: 'bad\u0000nul' }, deps(harness)),
    ).rejects.toMatchObject({ status: 422, code: 'encoding_invalid' });

    // React drafts are transpiled exactly like a publish (invalid import rejected).
    await expect(
      resolveInspectionSource(
        writer,
        {
          kind: 'draft',
          type: MIME.REACT,
          files: { 'App.tsx': 'import fs from "fs"; export default function App(){ return null; }' },
        },
        deps(harness),
      ),
    ).rejects.toMatchObject({ status: 422, code: 'transpile_failed' });

    const reactDraft = await resolveInspectionSource(
      writer,
      {
        kind: 'draft',
        type: MIME.REACT,
        files: { 'App.tsx': 'export default function App(){ return <h1>Draft React</h1>; }' },
      },
      deps(harness),
    );
    expect(reactDraft.primary.compiledJs).toContain('Draft React');
    const assets = await loadInspectionAssets(writer, reactDraft, deps(harness));
    expect(assets).toEqual({});
  });
});

describe('offline inspection rendering', () => {
  it('bounds HTML, CSS, Markdown, deck, JSON and CSV preparation under a constrained heap', async () => {
    const fixture = fileURLToPath(new URL('./inspection-fixtures/preparation.ts', import.meta.url));
    await promisify(execFile)(process.execPath, ['--max-old-space-size=128', '--import', 'tsx', fixture],
      { timeout: 45_000, killSignal: 'SIGKILL' });
  });

  it('formats JSON whitespace only outside strings and escapes HTML', async () => {
    const data = { empty: [{}, []], value: '雪 " [, } : <&> \\', array: [true, null, 3] };
    const page = await buildInspectionSnapshot({
      provenance: { source_kind: 'draft', content_sha256: 'a'.repeat(64) },
      type: MIME.JSON, content: JSON.stringify(data, null, 4), files: null,
      title: null, language: null, compiledJs: null, capabilities: [], artifactId: null,
    }, { theme: 'light', policy: { CAP_STORAGE: false }, assets: {} });
    expect(page.rendered_html).toContain(JSON.stringify(data, null, 2).replace('<&>', '&lt;&amp;&gt;'));
  });

  it('neutralizes signed import-map keys and targets while retaining vendor and bundle mappings', async () => {
    const token = `1700000000.${'X'.repeat(43)}`;
    const clean = `/assets/clean/${token}`;
    const missing = `https://server.example/api/v1/render/assets/missing/${token}`;
    const map = JSON.stringify({
      imports: { clean, missing, react: '/vendor/react-stack.js', local: '/assets/modules/app.js' },
      scopes: { [clean]: { missing }, '/local/': { clean } },
      integrity: { [missing]: 'sha384-invalid', [`//[::1]:3000${clean}`]: 'sha384-invalid' },
    }).replaceAll('/', '\\/');
    const page = await buildInspectionSnapshot({
      provenance: { source_kind: 'draft', content_sha256: 'a'.repeat(64) },
      type: MIME.HTML, content: null, title: null, language: null, compiledJs: null, capabilities: [], artifactId: null,
      files: {
        'index.html': `<script type="importmap">${map}</script><script type="importmap">{"imports":{"x":"${clean}"}}</script>`,
        'assets/modules/app.js': 'export default 1;',
      },
    }, { theme: 'light', policy: { CAP_STORAGE: false }, assets: {
      clean: { mime: 'image/png', data_base64: 'AQ==', byte_length: 1 },
    } });
    expect(JSON.stringify(page)).not.toContain(token);
    const html = renderHtmlFrom(page);
    expect(html).toContain('"clean":"data:,"');
    expect(html).toContain('"missing":"data:,"');
    expect(html).toContain('"local":"/assets/modules/app.js"');
    expect(html).toContain('"react":"https://artifact.inspect.invalid/vendor/react-stack.js"');
    expect(page.files?.['vendor/react-stack.js']).toBeTruthy();
  });

  it('rechecks the first clean asset when its scan state changes during a later blob read', async () => {
    const h = await createHarness();
    harness = h;
    const owner = await signIn(h, 'inspect-blobs@example.com');
    const { slug } = await createArtifact(h, owner, { content: '# Assets' });
    const first = await uploadCleanPng(h, owner, slug);
    const actor = webActor(owner);
    const second = await h.curio.deps.assets.upload(actor, slug, {
      filename: 'second.png',
      bytes: await sharp({ create: { width: 2, height: 2, channels: 3, background: '#3366ff' } }).png().toBuffer(),
    });
    const resolved = await resolveInspectionSource(actor, { kind: 'artifact', artifact: slug }, deps(h));
    const reads: string[] = [];
    await expect(loadInspectionAssets(actor, resolved, {
      ...deps(h),
      assets: { async readForRender(id) {
        reads.push(id);
        if (id === second.id) await h.repo.setAssetScanState(first, 'pending');
        return h.curio.deps.assets.readForRender(id);
      } },
    })).rejects.toMatchObject({ code: 'asset_not_clean' });
    expect(reads).toEqual([first, second.id]);
  });

  it('renders HTML/React offline with strict CSP, disabled capabilities, ephemeral storage and clean assets only', async () => {
    harness = await createHarness({ env: { CAP_STORAGE: 'true', CAP_AI_COMPLETE: 'true', CAP_CONNECTORS: 'true', CAP_DOWNLOADS: 'true', ALLOW_VIEWER_BYOK: 'true' } });
    const owner = await signIn(harness, 'render-owner@example.com');
    const { slug, id } = await createArtifact(harness, owner, {
      title: 'Offline app',
      type: MIME.HTML,
      capabilities: ['storage', 'ai.complete', 'downloads'],
      content: '<!doctype html><html><head><title>app</title></head><body><h1 id="hello">Hello offline</h1><img id="clean" src="/api/v1/artifacts/SLUG/assets/CLEAN"><img id="dirty" src="/api/v1/artifacts/SLUG/assets/DIRTY"><a href="https://live.example.test/secret">link</a><script>window.fetch("https://live.example.test/api")</script></body></html>',
    });
    const cleanId = await uploadCleanPng(harness, owner, slug);
    // Seed a dirty asset row directly (never clean) with a distinctive id.
    const dirtyId = 'dirty-asset-seed';
    await harness.repo.insertAsset({
      id: dirtyId,
      artifactId: id,
      filename: 'dirty.png',
      mime: 'image/png',
      bytes: 10,
      sha256: '0'.repeat(64),
      scanState: 'pending',
      createdBy: owner.userId,
      createdAt: Date.now(),
    });
    const artifact = (await harness.repo.findArtifactBySlug(slug))!;
    const content = (artifact.currentVersion ? (await harness.repo.findVersion(id, 1))!.content! : '')
      .replaceAll('SLUG', slug)
      .replace('CLEAN', cleanId)
      .replace('DIRTY', dirtyId);
    await publish(harness, owner, slug, { parent_version: 1, content });

    const actor = agentActor(owner, ['curio:read']);
    const resolved = await resolveInspectionSource(actor, { kind: 'artifact', artifact: slug }, deps(harness));
    const assets = await loadInspectionAssets(actor, resolved, deps(harness));
    expect(Object.keys(assets)).toEqual([cleanId]);
    expect(assets[cleanId]?.mime).toBe('image/png');

    const options = optionsFor(harness, { kind: 'artifact', artifact: slug });
    const pkg = await buildInspectRenderPackage({
      jobId: '11111111-1111-4111-8111-111111111111',
      resolved,
      assets,
      policy: await harness.curio.deps.policy.get(),
      options,
    });
    const html = renderHtmlFrom(pkg.source);
    expect(html).toContain(INSPECTION_HTML_CSP);
    expect(html).toContain("default-src 'none'");
    expect(html).toContain("connect-src 'none'");
    expect(INSPECTION_HTML_CSP).toContain("script-src 'unsafe-inline' https://artifact.inspect.invalid");
    expect(INSPECTION_HTML_CSP).toContain("style-src 'unsafe-inline' https://artifact.inspect.invalid");
    expect(INSPECTION_HTML_CSP).not.toContain("script-src 'unsafe-inline' data:");
    expect(INSPECTION_HTML_CSP).not.toContain("style-src 'unsafe-inline' data:");
    expect(html).not.toContain('data:text/javascript');
    expect(html).toContain('Hello offline');
    expect(html).toContain('data-curio-vendor="tailwind-browser.js"');
    expect(html).toContain('data-curio-sri'); // vendor SRI metadata present
    expect(html).toContain('api.storage'); // isolated ephemeral memory offered
    expect(html).toContain('__curioInspection');
    expect(html).not.toContain('api.ai');
    expect(html).not.toContain('api.connectors');
    expect(html).not.toContain('api.download');
    expect(html).not.toContain('dirty-asset-seed');
    expect(html).not.toContain(`/api/v1/artifacts/${slug}/assets/`);
    expect(html).not.toContain('/api/v1/render');
    expect(html).not.toContain('live.example.test');
    expect(html).not.toContain(harness.config.sessionSecret);
    expect(html).toContain(INSPECTION_OFFLINE_ORIGIN);
    // Clean asset bytes are inlined; dirty asset is inert.
    expect(html).toContain(`data:image/png;base64,${assets[cleanId]!.data_base64}`);
    expect(pkg.source.provenance.rendered_sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(inspectionCapabilityLimitations(true)).not.toContain('storage_disabled');
    expect(inspectionCapabilityLimitations(false)).toContain('storage_disabled');
    expect(MAX_INSPECT_CAPTURES).toBe(4);
  });

  it('compiles React bundles offline with vendored modules and preserves asset inlining', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'react-owner@example.com');
    const { slug } = await createArtifact(harness, owner, {
      title: 'React offline',
      type: MIME.REACT,
      content: 'export default function App() { return <main><h1>React inspected</h1></main>; }',
    });
    const actor = agentActor(owner, ['curio:read']);
    const resolved = await resolveInspectionSource(actor, { kind: 'artifact', artifact: slug }, deps(harness));
    const assets = await loadInspectionAssets(actor, resolved, deps(harness));
    const pkg = await buildInspectRenderPackage({
      jobId: '22222222-2222-4222-8222-222222222222',
      resolved,
      assets,
      policy: await harness.curio.deps.policy.get(),
      options: optionsFor(harness, { kind: 'artifact', artifact: slug }),
    });
    const enriched = await buildInspectionSnapshot({ ...resolved.primary, files: {
      'App.tsx': 'source', 'theme.css': '.banner { color: red }', 'badge.svg': '<svg></svg>',
    } }, { theme: 'light', policy: { CAP_STORAGE: false }, assets });
    expect(enriched.files?.['theme.css']).toContain('.banner');
    expect(enriched.files?.['badge.svg']).toBe('<svg></svg>');
    const html = renderHtmlFrom(pkg.source);
    expect(pkg.source.rendered_html ?? null).toBeNull();
    expect(pkg.source.files?.['App.js']).toContain('React inspected');
    expect(pkg.source.files?.['vendor/react-stack.js']).toBeTruthy();
    expect(pkg.source.files?.['vendor/tailwind-browser.js']).toBeTruthy();
    expect(html).toContain('https://artifact.inspect.invalid/vendor/react-stack.js');
    expect(html).toContain('https://artifact.inspect.invalid/App.js');
    expect(html).toContain('__curioReact');
    expect(resolved.primary.compiledJs).toContain('React inspected');
    expect(html).toContain('"integrity"');
    expect(html).not.toContain('data:text/javascript');
    expect(html).not.toContain('data:application/javascript');
    expect(html).not.toContain('sourceMappingURL');
    expect(html).not.toContain('http://localhost:3000');
  });

  it('renders slides from the shared splitter without speaker notes and supports slide selection', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'slide-owner@example.com');
    const { slug } = await createArtifact(harness, owner, {
      title: 'Deck',
      type: MIME.SLIDES,
      content: '# First\n\n<!-- notes: SECRET_SPEAKER_NOTES -->\n---\n# Second\n\nBody two\n<!-- notes: hidden two -->',
    });
    const actor = agentActor(owner, ['curio:read']);
    const resolved = await resolveInspectionSource(actor, { kind: 'artifact', artifact: slug }, deps(harness));
    const assets = await loadInspectionAssets(actor, resolved, deps(harness));
    const all = await buildInspectRenderPackage({
      jobId: '33333333-3333-4333-8333-333333333333',
      resolved,
      assets,
      policy: await harness.curio.deps.policy.get(),
      options: optionsFor(harness, { kind: 'artifact', artifact: slug }),
    });
    const html = renderHtmlFrom(all.source);
    expect(html).toContain('data-slide-index="1"');
    expect(html).toContain('data-slide-index="2"');
    expect(html).toContain('First');
    expect(html).toContain('Second');
    expect(html).not.toContain('SECRET_SPEAKER_NOTES');
    expect(html).not.toContain('hidden two');

    const second = await buildInspectRenderPackage({
      jobId: '44444444-4444-4444-8444-444444444444',
      resolved,
      assets,
      policy: await harness.curio.deps.policy.get(),
      options: optionsFor(harness, { kind: 'artifact', artifact: slug }, { slide: 2 }),
    });
    const secondHtml = renderHtmlFrom(second.source);
    expect(secondHtml).toContain('data-slide-index="2"');
    expect(secondHtml).not.toContain('data-slide-index="1"');
    expect(secondHtml).not.toContain('SECRET_SPEAKER_NOTES');

    await expect(
      buildInspectRenderPackage({
        jobId: '55555555-5555-4555-8555-555555555555',
        resolved,
        assets,
        policy: await harness.curio.deps.policy.get(),
        options: optionsFor(harness, { kind: 'artifact', artifact: slug }, { slide: 9 }),
      }),
    ).rejects.toMatchObject({ status: 422, code: 'slide_out_of_range' });
  });

  it('ignores commented root, head and import map markers', async () => {
    const comment = '<!-- <html><head><script type="importmap"></script> -->';
    const page = await buildInspectionSnapshot({
      type: MIME.HTML, provenance: { source_kind:'draft', content_sha256:'a'.repeat(64) },
      title:null, language:null, compiledJs:null, capabilities:[], artifactId:null, files:null,
      content: '<!doctype html>' + comment + '<html><head></head><body><script type="module">import React from "react";</script></body></html>',
    }, { theme:'dark', policy:{CAP_STORAGE:false}, assets:{} });
    const html = renderHtmlFrom(page);
    expect(html).toContain(comment + '<html data-theme="dark"><head>');
    expect(html.slice(html.indexOf('-->'))).toContain('type="importmap"');
  });

  it('renders HTML bundles offline (scripts/styles at their original paths, source maps and dirty assets removed)', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'bundle-owner@example.com');
    const actor = agentActor(owner, ['curio:read', 'curio:write']);
    const resolved = await resolveInspectionSource(
      actor,
      {
        kind: 'draft',
        type: MIME.HTML,
        files: {
          'index.html': '<!doctype html><html><head><link rel="stylesheet" href="./style.css"></head><body><h1 id="bundled">Bundled</h1><img src="/api/v1/artifacts/not-a-slug/assets/missing-asset-seed"><script src="./app.js"></script></body></html>',
          'style.css': 'h1 { color: rgb(1, 2, 3); }',
          'app.js': 'window.__seen = 1;\n//# sourceMappingURL=https://maps.example.test/app.js.map',
        },
      },
      deps(harness),
    );
    const assets = await loadInspectionAssets(actor, resolved, deps(harness));
    const pkg = await buildInspectRenderPackage({
      jobId: '88888888-8888-4888-8888-888888888888',
      resolved,
      assets,
      policy: await harness.curio.deps.policy.get(),
      options: optionsFor(harness, { kind: 'draft', type: MIME.HTML, files: { 'index.html': '<p>x</p>' } }),
    });
    const html = renderHtmlFrom(pkg.source);
    expect(html).toContain('<link rel="stylesheet" href="./style.css">');
    expect(html).toContain('<script src="./app.js"></script>');
    expect(pkg.source.files?.['style.css']).toBe('h1 { color: rgb(1, 2, 3); }');
    expect(pkg.source.files?.['app.js']).toBe('window.__seen = 1;\n');
    expect(JSON.stringify(pkg.source.files)).not.toContain('missing-asset-seed');
    expect(JSON.stringify(pkg.source.files)).not.toContain('maps.example.test');
    expect(html).not.toContain('</script></script>');
  });

  it('renders Mermaid and sanitized SVG diagrams offline with no external resources', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'diagram-owner@example.com');
    const mermaid = await createArtifact(harness, owner, {
      title: 'Flow',
      type: MIME.MERMAID,
      content: 'flowchart TD\n  A[Start] --> B[End]',
    });
    const svg = await createArtifact(harness, owner, {
      title: 'Svg',
      type: MIME.SVG,
      content: '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><script>alert(1)</script><rect width="10" height="10" fill="red"/></svg>',
    });
    const actor = agentActor(owner, ['curio:read']);
    for (const slug of [mermaid.slug, svg.slug]) {
      const resolved = await resolveInspectionSource(actor, { kind: 'artifact', artifact: slug }, deps(harness));
      const assets = await loadInspectionAssets(actor, resolved, deps(harness));
      const pkg = await buildInspectRenderPackage({
        jobId: '66666666-6666-4666-8666-666666666666',
        resolved,
        assets,
        policy: await harness.curio.deps.policy.get(),
        options: optionsFor(harness, { kind: 'artifact', artifact: slug }),
      });
      const html = renderHtmlFrom(pkg.source);
      expect(html).toContain(INSPECTION_HTML_CSP);
      expect(html).not.toContain('http://localhost:3000');
      if (slug === mermaid.slug) {
        expect(html).toContain('mermaid');
        expect(html).toContain('flowchart TD');
        expect(html).toContain('curio-inspection-mermaid-');
        expect(html).not.toContain('data:text/javascript');
        expect(pkg.source.assets).toBeUndefined();
      } else {
        expect(html).toContain('data:image/svg+xml');
        expect(html).not.toContain('<script>alert(1)</script>');
      }
    }
  });

  it('rejects vendor symlink escapes and missing vendor bundles rather than reading outside VENDOR_DIR', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'vendor-owner@example.com');
    const { slug } = await createArtifact(harness, owner, {
      title: 'Vendor check',
      type: MIME.HTML,
      content: '<!doctype html><html><head></head><body><script type="module">import "react";</script></body></html>',
    });
    const actor = agentActor(owner, ['curio:read']);
    const resolved = await resolveInspectionSource(actor, { kind: 'artifact', artifact: slug }, deps(harness));
    const assets = await loadInspectionAssets(actor, resolved, deps(harness));
    const vendorDir = await mkdtemp(path.join(tmpdir(), 'curio-inspect-vendor-'));
    tempDirs.push(vendorDir);
    const outside = await mkdtemp(path.join(tmpdir(), 'curio-inspect-outside-'));
    tempDirs.push(outside);
    await writeFile(path.join(outside, 'react-stack.js'), 'export const stolen = true;');
    await mkdir(path.join(vendorDir, 'vendor'), { recursive: true });
    await symlink(path.join(outside, 'react-stack.js'), path.join(vendorDir, 'react-stack.js'));
    await expect(
      buildInspectRenderPackage({
        jobId: '77777777-7777-4777-8777-777777777777',
        resolved,
        assets,
        policy: await harness.curio.deps.policy.get(),
        options: optionsFor(harness, { kind: 'artifact', artifact: slug }),
        vendorDir,
      }),
    ).rejects.toMatchObject({ status: 503, code: 'vendor_unavailable' });
  });
});
