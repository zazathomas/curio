/**
 * Phase 4 portable REST: permission-checked export and atomic private import.
 *
 * The suite moves a real ZIP between two isolated databases/asset stores, exercises the
 * independent history/comment opt-ins, and proves malformed input, revocation, policy
 * changes, failed scans, blob failures, and transaction failures leave no partial artifact.
 */

import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import sharp from 'sharp';
import {
  MAX_DEPENDENCIES_PER_ARTIFACT,
  MAX_PORTABLE_ARCHIVE_BYTES,
  MAX_PORTABLE_ARCHIVE_RECORDS,
  SCOPE,
} from '@curio/shared';
import { verifyAuditChain } from '../src/services/audit.js';
import { MAX_VERSION_REF_LOOKUP, Repo } from '../src/db/repo.js';
import { hashToken } from '../src/services/crypto.js';
import { createPortableArchive, readPortableArchive } from '../src/services/portableArchive.js';
import { createHarness, jsonRequest, type Harness } from './helpers.js';
import {
  createArtifact,
  grant,
  mintToken,
  signIn,
  webRequest,
  type Session,
} from './support.js';

const BASE = 'http://localhost:3000';
let harnesses: Harness[] = [];
let cleanup: Array<() => Promise<void>> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const h of harnesses) await h.close();
  harnesses = [];
  for (const fn of cleanup) await fn();
  cleanup = [];
});

async function harness(options: Parameters<typeof createHarness>[0] = {}): Promise<Harness> {
  const h = await createHarness(options);
  harnesses.push(h);
  return h;
}

/** A second, fully isolated destination: own database schema and own asset directory. */
async function isolatedHarness(env: Record<string, string | undefined> = {}): Promise<Harness> {
  const dir = await mkdtemp(path.join(tmpdir(), 'curio-portable-assets-'));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  return harness({ env: { ...env, ASSETS_DIR: dir } });
}

interface RawResponse {
  status: number;
  headers: Headers;
  bytes: Uint8Array;
  body: unknown;
  text: string;
}

function authHeaders(
  h: Harness,
  auth: { cookie: string } | { token: string },
  extra: Record<string, string> = {},
): Record<string, string> {
  return 'cookie' in auth
    ? { ...extra, cookie: `curio_session=${auth.cookie}`, origin: h.config.baseUrl }
    : { ...extra, authorization: `Bearer ${auth.token}` };
}

async function rawRequest(
  h: Harness,
  urlPath: string,
  init: { method?: string; headers?: Record<string, string>; body?: BodyInit | Uint8Array | null },
): Promise<RawResponse> {
  const response = await h.app.fetch(
    new Request(`${BASE}${urlPath}`, {
      method: init.method ?? 'GET',
      headers: init.headers,
      body: init.body as BodyInit | null | undefined,
    }),
  );
  const bytes = new Uint8Array(await response.arrayBuffer());
  const text = new TextDecoder().decode(bytes);
  let body: unknown = text;
  if ((response.headers.get('content-type') ?? '').includes('application/json') && text) {
    try {
      body = JSON.parse(text);
    } catch {
      body = text;
    }
  }
  return { status: response.status, headers: response.headers, bytes, body, text };
}

async function exportPortable(
  h: Harness,
  auth: { cookie: string } | { token: string },
  slug: string,
  options: Record<string, unknown> = {},
): Promise<RawResponse> {
  return rawRequest(h, `/api/v1/artifacts/${slug}/portable`, {
    method: 'POST',
    headers: authHeaders(h, auth, { 'content-type': 'application/json' }),
    body: JSON.stringify(options),
  });
}

async function importPortable(
  h: Harness,
  auth: { cookie: string } | { token: string },
  bytes: Uint8Array,
  contentType = 'application/zip',
): Promise<RawResponse> {
  return rawRequest(h, '/api/v1/artifacts/import', {
    method: 'POST',
    headers: authHeaders(h, auth, { 'content-type': contentType }),
    body: bytes,
  });
}

async function pngBytes(background = '#2266cc'): Promise<Uint8Array> {
  return new Uint8Array(
    await sharp({ create: { width: 16, height: 16, channels: 3, background } })
      .png()
      .toBuffer(),
  );
}

async function uploadImage(h: Harness, session: Session, slug: string, background?: string): Promise<{ id: string; sha256: string }> {
  const form = new FormData();
  form.append(
    'file',
    new Blob([(await pngBytes(background)) as unknown as BlobPart], { type: 'image/png' }),
    'chart image.png',
  );
  const response = await h.app.fetch(
    new Request(`${BASE}/api/v1/artifacts/${slug}/assets`, {
      method: 'POST',
      headers: { cookie: `curio_session=${session.cookie}`, origin: h.config.baseUrl },
      body: form,
    }),
  );
  const text = await response.text();
  expect(response.status, text).toBe(201);
  return (JSON.parse(text) as { asset: { id: string; sha256: string } }).asset;
}

/** An HTML artifact whose source carries a real local asset URL, ready for render rewriting. */
async function htmlArtifactWithAsset(h: Harness, session: Session): Promise<{
  slug: string;
  id: string;
  assetId: string;
  assetSha: string;
  content: string;
}> {
  const artifact = await createArtifact(h, session, {
    title: 'Portable report',
    type: 'text/html',
    content: '<h1>Draft</h1>',
  });
  const asset = await uploadImage(h, session, artifact.slug);
  const content = `<h1>Portable report</h1><img alt="chart" src="/api/v1/artifacts/${artifact.slug}/assets/${asset.id}">`;
  const updated = await webRequest(h, session, `/api/v1/artifacts/${artifact.slug}`, {
    method: 'PUT',
    body: { parent_version: 1, content, change_note: 'Add chart' },
  });
  expect(updated.status, JSON.stringify(updated.body)).toBe(200);
  return { slug: artifact.slug, id: artifact.id, assetId: asset.id, assetSha: asset.sha256, content };
}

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
    name: 'portable-scope',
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

describe('portable export (REST)', () => {
  it('returns a bounded zip attachment with the exact current source and clean assets', async () => {
    const source = await isolatedHarness();
    const owner = await signIn(source, 'portable-export@example.com');
    const artifact = await htmlArtifactWithAsset(source, owner);

    const exported = await exportPortable(source, owner, artifact.slug);
    expect(exported.status, exported.text).toBe(200);
    expect(exported.headers.get('content-type')).toBe('application/zip');
    expect(exported.headers.get('cache-control')).toBe('no-store');
    expect(exported.headers.get('x-content-type-options')).toBe('nosniff');
    expect(exported.headers.get('content-disposition')).toMatch(
      new RegExp(`attachment; filename="${artifact.slug}.curio.zip"`),
    );
    expect(Number(exported.headers.get('content-length'))).toBe(exported.bytes.byteLength);

    const decoded = readPortableArchive(exported.bytes);
    const version = await source.repo.findVersion(artifact.id, 2);
    expect(decoded.manifest.artifact).toMatchObject({ title: 'Portable report', type: 'text/html' });
    expect(decoded.manifest.source.content_sha256).toBe(version?.contentSha256);
    expect(decoded.source.kind).toBe('single');
    if (decoded.source.kind === 'single') expect(decoded.source.content).toBe(artifact.content);
    expect(decoded.assets).toHaveLength(1);
    expect(decoded.assets[0]?.mime).toBe('image/png');
    expect(decoded.assets[0]?.name.startsWith(`${artifact.assetId}__`)).toBe(true);
    expect(decoded.manifest.archive).toEqual({ history: false, comments: false });
    expect(decoded.history).toBeNull();
    expect(decoded.comments).toBeNull();

    const audits = await source.repo.listAudit({ action: 'artifact.portable_exported' });
    expect(audits).toHaveLength(1);
    expect(audits[0]?.details).toMatchObject({
      slug: artifact.slug,
      version: 2,
      assets: 1,
      include_history: false,
      include_comments: false,
    });
    expect(JSON.stringify(audits[0]?.details)).not.toContain('Portable report');

    // A non-clean asset fails the export instead of silently producing a copy with missing images.
    await source.repo.setAssetScanState(artifact.assetId, 'pending');
    const blocked = await exportPortable(source, owner, artifact.slug);
    expect(blocked.status).toBe(409);
    expect(blocked.body).toMatchObject({ error: 'asset_not_clean', blocking: 1 });
  });

  it('rejects malformed export JSON instead of defaulting the opt-ins', async () => {
    const source = await harness();
    const owner = await signIn(source, 'portable-json@example.com');
    const artifact = await createArtifact(source, owner, { content: '# json\n' });
    const malformed = await rawRequest(source, `/api/v1/artifacts/${artifact.slug}/portable`, {
      method: 'POST',
      headers: authHeaders(source, owner, { 'content-type': 'application/json' }),
      body: '{"include_history":',
    });
    expect(malformed.status).toBe(400);
    expect(malformed.body).toMatchObject({ error: 'invalid_request' });
    expect(await source.repo.listAudit({ action: 'artifact.portable_exported' })).toHaveLength(0);
  });

  it('refuses signed asset/render URLs, including /r shorthand, even when scanning is off', async () => {
    const source = await harness({ env: { SECRET_SCAN_MODE: 'off' } });
    const owner = await signIn(source, 'portable-signed-url@example.com');
    const signedAsset = `/api/v1/render/assets/${crypto.randomUUID()}/${Date.now() + 60_000}.${'a'.repeat(43)}`;
    const signedShorthand = `/r/portable-signed/${Date.now() + 60_000}.${'b'.repeat(43)}`;
    const artifact = await createArtifact(source, owner, {
      type: 'text/html',
      content: `<h1>Preview</h1><img src="${signedAsset}"><a href="${signedShorthand}">render</a>`,
    });
    const exported = await exportPortable(source, owner, artifact.slug);
    expect(exported.status).toBe(422);
    expect(exported.body).toMatchObject({ error: 'secret_detected', signed_urls: 2 });
    expect(JSON.stringify(exported.body)).not.toContain('a'.repeat(43));
    expect(JSON.stringify(exported.body)).not.toContain('b'.repeat(43));
  });

  it('preflights history and asset metadata before loading payloads or blobs', async () => {
    const source = await harness({ env: { MAX_DOWNLOAD_BYTES: '1024' } });
    const owner = await signIn(source, 'portable-preflight@example.com');
    const artifact = await createArtifact(source, owner, { content: '# small\n' });
    await source.repo.insertVersion({
      id: crypto.randomUUID(),
      artifactId: artifact.id,
      version: 2,
      title: 'Large history',
      type: 'text/markdown',
      language: null,
      content: '# v2\n',
      files: null,
      compiledJs: null,
      contentSha256: 'b'.repeat(64),
      byteSize: 4096,
      capabilities: [],
      changeNote: null,
      createdBy: owner.userId,
      createdVia: 'web',
      sessionId: null,
      createdAt: Date.now(),
    });
    const historySpy = vi.spyOn(source.repo, 'findVersionsByRefs');
    const historyExport = await exportPortable(source, owner, artifact.slug, { include_history: true });
    expect(historyExport.status).toBe(413);
    expect((historyExport.body as { limit: number }).limit).toBe(1024);
    // The oversized history payload was never loaded; only its metadata was counted.
    expect(historySpy).not.toHaveBeenCalled();

    const assetArtifact = await createArtifact(source, owner, { content: '# asset\n' });
    await source.repo.insertAsset({
      id: crypto.randomUUID(),
      artifactId: assetArtifact.id,
      sha256: 'f'.repeat(64),
      mime: 'image/png',
      bytes: 8192,
      filename: 'big.png',
      scanState: 'clean',
      createdBy: owner.userId,
      createdAt: Date.now(),
    });
    const assetExport = await exportPortable(source, owner, assetArtifact.slug);
    expect(assetExport.status).toBe(413);
    expect(assetExport.body).toMatchObject({ error: 'payload_too_large', limit: 1024 });
  });

  it('includes history and comments only under both explicit opt-ins', async () => {
    const source = await harness();
    const owner = await signIn(source, 'portable-records@example.com');
    const artifact = await createArtifact(source, owner, { content: '# v1\n' });
    const updated = await webRequest(source, owner, `/api/v1/artifacts/${artifact.slug}`, {
      method: 'PUT',
      body: { parent_version: 1, content: '# v2\n', change_note: 'Second' },
    });
    expect(updated.status, JSON.stringify(updated.body)).toBe(200);
    const comment = await webRequest(source, owner, `/api/v1/artifacts/${artifact.slug}/comments`, {
      method: 'POST',
      body: { body: 'Archive-only note' },
    });
    expect(comment.status, JSON.stringify(comment.body)).toBe(201);

    const plain = await exportPortable(source, owner, artifact.slug);
    expect(plain.status, plain.text).toBe(200);
    const plainArchive = readPortableArchive(plain.bytes);
    expect(plainArchive.history).toBeNull();
    expect(plainArchive.comments).toBeNull();

    const withRecords = await exportPortable(source, owner, artifact.slug, {
      include_history: true,
      include_comments: true,
    });
    expect(withRecords.status, withRecords.text).toBe(200);
    const archive = readPortableArchive(withRecords.bytes);
    expect(archive.manifest.archive).toEqual({ history: true, comments: true });
    expect(archive.history?.map((record) => record.version).sort()).toEqual([1, 2]);
    expect(archive.comments).toHaveLength(1);
    expect(archive.comments?.[0]?.body).toBe('Archive-only note');
    expect(archive.comments?.[0]?.author).toContain('portable-records@example.com');
  });

  it('uses a narrow current-version projection without selecting compiled JS', async () => {
    const h = await harness();
    const owner = await signIn(h, 'portable-narrow@example.com');
    const artifact = await createArtifact(h, owner, {
      type: 'application/vnd.curio.react', content: 'export default function App() { return <p>Test</p> }',
    });
    const full = vi.spyOn(h.repo, 'findVersion');
    const narrow = vi.spyOn(h.repo, 'findVersionsByRefs');
    expect((await exportPortable(h, owner, artifact.slug)).status).toBe(200);
    expect(full).not.toHaveBeenCalled();
    expect(narrow).toHaveBeenCalledWith([{ artifactId: artifact.id, version: 1 }]);
  });

  it('shares export admission with imports and leaves cheap reads available', async () => {
    const h = await harness({ workLimitOverrides: { export: { maxConcurrent: 1, maxQueued: 0 } } });
    const owner = await signIn(h, 'portable-gate@example.com');
    const { slug } = await createArtifact(h, owner);
    const archive = await exportPortable(h, owner, slug);
    const gate = h.curio.deps.workLimits.gate('export');
    const held = await gate.acquire();
    try {
      for (const response of [await exportPortable(h, owner, slug), await importPortable(h, owner, archive.bytes)]) {
        expect(response.status).toBe(503);
        expect(response.body).toMatchObject({ error: 'work_overloaded', lane: 'export' });
        expect(response.headers.get('retry-after')).toBe('5');
      }
      expect((await webRequest(h, owner, '/api/v1/artifacts/' + slug)).status).toBe(200);
    } finally {
      held.release();
    }
    expect((await importPortable(h, owner, archive.bytes)).status).toBe(201);
    expect(gate.snapshot().active).toBe(0);
  });

  it('batches preflighted history refs instead of one lookup per version', async () => {
    const source = await harness();
    const owner = await signIn(source, 'portable-history-batch@example.com');
    const artifact = await createArtifact(source, owner, { content: '# v1\n' });
    for (let version = 2; version <= MAX_VERSION_REF_LOOKUP + 1; version += 1) {
      await source.repo.insertVersion({
        id: crypto.randomUUID(),
        artifactId: artifact.id,
        version,
        title: `History ${version}`,
        type: 'text/markdown',
        language: null,
        content: `# v${version}\n`,
        files: null,
        compiledJs: null,
        contentSha256: 'c'.repeat(64),
        byteSize: 8,
        capabilities: [],
        changeNote: null,
        createdBy: owner.userId,
        createdVia: 'web',
        sessionId: null,
        createdAt: Date.now() + version,
      });
    }
    const lookupSpy = vi.spyOn(source.repo, 'findVersionsByRefs');
    const exported = await exportPortable(source, owner, artifact.slug, { include_history: true });
    expect(exported.status, exported.text).toBe(200);
    expect(lookupSpy).toHaveBeenCalledTimes(2);
    const archive = readPortableArchive(exported.bytes);
    expect(archive.history).toHaveLength(MAX_VERSION_REF_LOOKUP + 1);
  });

  it('refuses archived comments on a public artifact (CO-3) and refuses oversized record sets', async () => {
    const source = await harness({ env: { POLICY_PUBLIC_LINKS: 'true' } });
    const owner = await signIn(source, 'portable-co3@example.com');
    const artifact = await createArtifact(source, owner, { content: '# public\n' });
    const published = await webRequest(source, owner, `/api/v1/artifacts/${artifact.slug}/public`, {
      method: 'POST',
      body: { public: true },
    });
    expect(published.status, JSON.stringify(published.body)).toBe(200);

    const comments = await exportPortable(source, owner, artifact.slug, { include_comments: true });
    expect(comments.status).toBe(403);
    expect(comments.body).toMatchObject({ error: 'access_denied' });

    // 201 retained versions exceed the 200-record archive bound; export must fail, not truncate.
    const privateArtifact = await createArtifact(source, owner, { content: '# many\n' });
    for (let version = 2; version <= MAX_PORTABLE_ARCHIVE_RECORDS + 1; version += 1) {
      await source.repo.insertVersion({
        id: crypto.randomUUID(),
        artifactId: privateArtifact.id,
        version,
        title: 'Many versions',
        type: 'text/markdown',
        language: null,
        content: `# v${version}\n`,
        files: null,
        compiledJs: null,
        contentSha256: 'a'.repeat(64),
        byteSize: 8,
        capabilities: [],
        changeNote: null,
        createdBy: owner.userId,
        createdVia: 'web',
        sessionId: null,
        createdAt: Date.now() + version,
      });
    }
    const oversized = await exportPortable(source, owner, privateArtifact.slug, { include_history: true });
    expect(oversized.status).toBe(413);
    expect(oversized.body).toMatchObject({ error: 'payload_too_large' });
    expect((oversized.body as { observed: number }).observed).toBeGreaterThan(MAX_PORTABLE_ARCHIVE_RECORDS);
  });
});

describe('portable import (REST)', () => {
  it('creates a fresh private v1 with preserved source hash and locally resolvable assets', async () => {
    const source = await isolatedHarness();
    const owner = await signIn(source, 'portable-source@example.com');
    const artifact = await htmlArtifactWithAsset(source, owner);
    const comment = await webRequest(source, owner, `/api/v1/artifacts/${artifact.slug}/comments`, {
      method: 'POST',
      body: { body: 'Do not restore me' },
    });
    expect(comment.status, JSON.stringify(comment.body)).toBe(201);
    const exported = await exportPortable(source, owner, artifact.slug, {
      include_history: true,
      include_comments: true,
    });
    expect(exported.status, exported.text).toBe(200);
    const sourceVersion = await source.repo.findVersion(artifact.id, 2);

    const destination = await isolatedHarness();
    const receiver = await signIn(destination, 'portable-receiver@example.com');
    const imported = await importPortable(destination, receiver, exported.bytes);
    expect(imported.status, imported.text).toBe(201);
    expect(imported.body).toEqual({
      slug: expect.any(String),
      url: expect.stringMatching(/^http:\/\/localhost:3000\/a\//),
      version: 1,
      content_sha256: sourceVersion?.contentSha256,
    });
    const receipt = imported.body as { slug: string; url: string; content_sha256: string };
    expect(receipt.url.endsWith(`/a/${receipt.slug}`)).toBe(true);

    const view = await webRequest(destination, receiver, `/api/v1/artifacts/${receipt.slug}`);
    expect(view.status, JSON.stringify(view.body)).toBe(200);
    const viewBody = view.body as {
      capabilities: string[];
      public: boolean;
      owned: boolean;
      current_version: number;
      version: { content: string; content_sha256: string; files: unknown };
    };
    expect(viewBody).toMatchObject({
      capabilities: [],
      public: false,
      owned: true,
      current_version: 1,
    });
    expect(viewBody.version.content).toBe(artifact.content);
    expect(viewBody.version.content_sha256).toBe(receipt.content_sha256);

    // No grants, comments, history, or dependency pins are restored.
    const importedArtifact = await destination.repo.findArtifactBySlug(receipt.slug);
    expect(importedArtifact).toBeTruthy();
    expect(await destination.repo.listGrants(importedArtifact!.id)).toHaveLength(0);
    expect(await destination.repo.listVersions(importedArtifact!.id)).toHaveLength(1);
    expect(await destination.repo.listComments(importedArtifact!.id)).toHaveLength(0);
    expect(await destination.repo.listDependencies(importedArtifact!.id)).toHaveLength(0);

    // Assets are local, clean, and keep the source id so the render pipeline signs them.
    const assets = await jsonRequest(destination.app, `/api/v1/artifacts/${receipt.slug}/assets`, {
      headers: { cookie: `curio_session=${receiver.cookie}` },
    });
    expect(assets.status).toBe(200);
    const assetList = (assets.body as { assets: { id: string; sha256: string; scan_state: string }[] }).assets;
    expect(assetList).toHaveLength(1);
    expect(assetList[0]?.id).toBe(artifact.assetId);
    expect(assetList[0]?.scan_state).toBe('clean');
    expect(assetList[0]?.sha256).toBe(artifact.assetSha);

    const assetRead = await rawRequest(
      destination,
      `/api/v1/artifacts/${receipt.slug}/assets/${artifact.assetId}`,
      { headers: { cookie: `curio_session=${receiver.cookie}` } },
    );
    expect(assetRead.status, assetRead.text).toBe(200);
    expect(assetRead.headers.get('content-type')).toBe('image/png');

    const render = await jsonRequest(destination.app, `/api/v1/artifacts/${receipt.slug}/render-doc`, {
      headers: { cookie: `curio_session=${receiver.cookie}` },
    });
    expect(render.status, JSON.stringify(render.body)).toBe(200);
    expect(JSON.stringify(render.body)).toContain(`/assets/${artifact.assetId}/`);

    // The original remains complete and independent.
    expect(await source.repo.listVersions(artifact.id)).toHaveLength(2);
    expect(await source.repo.listComments(artifact.id)).toHaveLength(1);
    const sourceAssets = await source.repo.listAssets(artifact.id);
    expect(sourceAssets.map((asset) => asset.id)).toContain(artifact.assetId);

    const audits = await destination.repo.listAudit({ action: 'artifact.portable_imported' });
    expect(audits).toHaveLength(1);
    expect(audits[0]?.details).toMatchObject({
      slug: receipt.slug,
      version: 1,
      assets: 1,
      archive_history: true,
      archive_comments: true,
    });

    // A second import into the same store would have to replace an id the source still
    // references; it refuses atomically instead of producing a broken copy.
    const second = await importPortable(destination, receiver, exported.bytes);
    expect(second.status).toBe(422);
    expect(second.body).toMatchObject({ error: 'asset_id_conflict' });
    expect(await destination.repo.listArtifactsForOwner(receiver.userId)).toHaveLength(1);
  });

  it('rejects malformed bodies, wrong media types, and malformed archives without creating anything', async () => {
    const destination = await harness();
    const receiver = await signIn(destination, 'portable-malformed@example.com');
    const before = await destination.repo.listArtifactsForOwner(receiver.userId);

    const wrongType = await importPortable(
      destination,
      receiver,
      new TextEncoder().encode('not a zip'),
      'application/json',
    );
    expect(wrongType.status).toBe(415);

    const empty = await importPortable(destination, receiver, new Uint8Array());
    expect(empty.status).toBe(400);

    const garbage = await importPortable(destination, receiver, new TextEncoder().encode('not a zip'));
    expect(garbage.status).toBe(400);
    expect(garbage.body).toMatchObject({ error: 'portable_archive_invalid' });

    const source = await harness();
    const owner = await signIn(source, 'portable-malformed-source@example.com');
    const artifact = await createArtifact(source, owner, { content: '# valid\n' });
    const exported = await exportPortable(source, owner, artifact.slug);
    expect(exported.status, exported.text).toBe(200);
    const truncated = await importPortable(destination, receiver, exported.bytes.subarray(0, exported.bytes.byteLength - 7));
    expect(truncated.status).toBe(400);
    expect(truncated.body).toMatchObject({ error: 'portable_archive_invalid' });

    expect(await destination.repo.listArtifactsForOwner(receiver.userId)).toEqual(before);
  });

  it('requires an unrestricted write credential and enforces the raw body limit', async () => {
    const source = await harness();
    const owner = await signIn(source, 'portable-auth-source@example.com');
    const artifact = await createArtifact(source, owner, { content: '# auth\n' });
    const exported = await exportPortable(source, owner, artifact.slug);
    expect(exported.status, exported.text).toBe(200);

    const destination = await harness();
    const receiver = await signIn(destination, 'portable-auth-dest@example.com');
    const scoped = await mintScopedToken(destination, receiver.userId, [SCOPE.WRITE], ['other-slug']);
    const scopedImport = await importPortable(destination, { token: scoped }, exported.bytes);
    expect(scopedImport.status).toBe(403);
    expect(scopedImport.body).toMatchObject({ error: 'artifact_scope_violation' });

    const exportOnly = await mintToken(destination, receiver.userId, [SCOPE.EXPORT]);
    const exportImport = await importPortable(destination, { token: exportOnly }, exported.bytes);
    expect(exportImport.status).toBe(403);
    expect(exportImport.body).toMatchObject({ error: 'missing_scope', required_scope: SCOPE.WRITE });

    const oversized = await rawRequest(destination, '/api/v1/artifacts/import', {
      method: 'POST',
      headers: authHeaders(destination, receiver, {
        'content-type': 'application/zip',
        'content-length': String(MAX_PORTABLE_ARCHIVE_BYTES + 1),
      }),
      body: new Uint8Array(0),
    });
    expect(oversized.status).toBe(413);
    expect(oversized.body).toMatchObject({
      error: 'payload_too_large',
      limit: MAX_PORTABLE_ARCHIVE_BYTES,
      observed: MAX_PORTABLE_ARCHIVE_BYTES + 1,
    });
    expect(await destination.repo.listArtifactsForOwner(receiver.userId)).toHaveLength(0);
  });

  it('stops reading on disconnect and releases the portable import slot', async () => {
    const h = await harness();
    const owner = await signIn(h, 'import-disconnect@example.com');
    const gate = h.curio.deps.workLimits.gate('export');
    const controller = new AbortController();
    const cancelled = vi.fn();
    const upload = h.app.request(BASE + '/api/v1/artifacts/import', {
      method: 'POST', headers: authHeaders(h, owner, { 'content-type': 'application/zip' }),
      body: new ReadableStream<Uint8Array>({ cancel: cancelled }), signal: controller.signal,
      // @ts-expect-error Node fetch requires duplex for a streaming request body.
      duplex: 'half',
    });
    await vi.waitFor(() => expect(gate.snapshot().active).toBe(1));
    controller.abort();
    expect((await upload).status).toBe(408);
    expect(cancelled).toHaveBeenCalledOnce();
    expect(gate.snapshot().active).toBe(0);
    expect(await h.repo.listArtifactsForOwner(owner.userId)).toHaveLength(0);
  });

  it('rejects a valid ZIP above the destination archive limit, with or without a declared length', async () => {
    const h = await harness();
    const owner = await signIn(h, 'archive-cap@example.com');
    const { slug } = await createArtifact(h, owner);
    const archive = await exportPortable(h, owner, slug);
    const dest = await harness({ env: { MAX_DOWNLOAD_BYTES: '128' } });
    const receiver = await signIn(dest, 'limited@example.com');
    const variants: Record<string, string>[] = [{}, { 'content-length': String(archive.bytes.length) }];
    for (const headers of variants) {
      const response = await rawRequest(dest, '/api/v1/artifacts/import', {
        method: 'POST', body: archive.bytes,
        headers: authHeaders(dest, receiver, { ...headers, 'content-type': 'application/zip' }),
      });
      expect(response.status).toBe(413);
      expect(response.body).toMatchObject({ limit: 128, observed: archive.bytes.length });
    }
    expect(await dest.repo.listArtifactsForOwner(receiver.userId)).toHaveLength(0);
  });

  it('rolls back the private copy, version and quota on an audit append failure', async () => {
    const h = await isolatedHarness();
    const owner = await signIn(h, 'audit-source@example.com');
    const a = await htmlArtifactWithAsset(h, owner);
    const archive = await exportPortable(h, owner, a.slug);
    const dest = await isolatedHarness();
    const receiver = await signIn(dest, 'audit-target@example.com');
    const append = Repo.prototype.insertAuditRaw;
    const spy = vi.spyOn(Repo.prototype, 'insertAuditRaw').mockImplementation(function (this: Repo, entry) {
      if (entry.action === 'artifact.portable_imported') throw new Error('synthetic audit failure');
      return append.call(this, entry);
    });
    const failed = await importPortable(dest, receiver, archive.bytes);
    spy.mockRestore();
    expect(failed.status).toBe(500);
    expect(await dest.repo.listArtifactsForOwner(receiver.userId)).toHaveLength(0);
    expect(await dest.repo.userAssetBytes(receiver.userId)).toBe(0);
    expect(await dest.repo.findAssetById(a.assetId)).toBeUndefined();
    expect((await importPortable(dest, receiver, archive.bytes)).status).toBe(201);
    expect(await dest.repo.listAudit({ action: 'artifact.portable_imported' })).toHaveLength(1);
    expect((await verifyAuditChain(dest.repo)).ok).toBe(true);
  });

  it.each(['import', 'upload'])('serializes quota when an import races another %s', async (other) => {
    const h = await isolatedHarness();
    const owner = await signIn(h, 'quota-source@example.com');
    const first = await htmlArtifactWithAsset(h, owner);
    const second = await htmlArtifactWithAsset(h, owner);
    const one = (await h.repo.listAssets(first.id))[0]!.bytes;
    const archive = await exportPortable(h, owner, first.slug);
    const another = await exportPortable(h, owner, second.slug);
    // The upload preflight checks the input, while quota accounting charges re-encoded bytes.
    const limit = Math.max(one, (await pngBytes()).byteLength);
    expect(limit).toBeLessThan(one * 2);
    const dest = await isolatedHarness({ MAX_USER_ASSET_BYTES: String(limit) });
    const receiver = await signIn(dest, 'quota-dest@example.com');
    const service = dest.curio.deps.assets;
    const store = service.storeImportedBlob.bind(service);
    let resume!: () => void;
    const wait = new Promise<void>((resolve) => { resume = resolve; });
    let staged!: () => void;
    const ready = new Promise<void>((resolve) => { staged = resolve; });
    vi.spyOn(service, 'storeImportedBlob').mockImplementationOnce(async (...args) => {
      const created = await store(...args);
      staged();
      await wait;
      return created;
    });
    const pending = importPortable(dest, receiver, archive.bytes);
    await ready;
    try {
      if (other === 'upload') {
        const target = await createArtifact(dest, receiver);
        await uploadImage(dest, receiver, target.slug);
      } else {
        expect((await importPortable(dest, receiver, another.bytes)).status).toBe(201);
      }
    } finally {
      resume();
    }
    const loser = await pending;
    expect(loser.status).toBe(413);
    expect(loser.body).toMatchObject({ limit, observed: 2 * one });
    expect(await dest.repo.userAssetBytes(receiver.userId)).toBe(one);
    expect(await dest.repo.listArtifactsForOwner(receiver.userId)).toHaveLength(1);
    expect((await verifyAuditChain(dest.repo)).ok).toBe(true);
  });

  it('keeps different images with identical filenames distinct across a round trip', async () => {
    const source = await isolatedHarness();
    const owner = await signIn(source, 'same-name@example.com');
    const { slug } = await createArtifact(source, owner);
    const first = await uploadImage(source, owner, slug);
    const second = await uploadImage(source, owner, slug, '#bb1133');
    expect(first.id).not.toBe(second.id);
    const content = [first, second].map(({ id }) => '![chart](/api/v1/artifacts/' + slug + '/assets/' + id + ')').join('\n\n');
    expect((await webRequest(source, owner, '/api/v1/artifacts/' + slug, {
      method: 'PUT', body: { content, parent_version: 1 },
    })).status).toBe(200);
    const archive = await exportPortable(source, owner, slug);
    const target = await isolatedHarness();
    const receiver = await signIn(target, 'same-name-target@example.com');
    const result = await importPortable(target, receiver, archive.bytes);
    expect(result.status).toBe(201);
    const copy = await target.repo.findArtifactBySlug((result.body as { slug: string }).slug);
    const images = await target.repo.listAssets(copy!.id);
    expect(images).toHaveLength(2);
    expect(new Set(images.map((row) => row.filename)).size).toBe(1);
    expect(images).toEqual(expect.arrayContaining([first, second].map(({ id, sha256 }) => expect.objectContaining({ id, sha256 }))));
  });

  it('keeps a successful import readable when a concurrent import fails', async () => {
    const source = await isolatedHarness();
    const owner = await signIn(source, 'portable-concurrent-source@example.com');
    const artifact = await htmlArtifactWithAsset(source, owner);
    const exported = await exportPortable(source, owner, artifact.slug);
    expect(exported.status, exported.text).toBe(200);

    const destination = await isolatedHarness();
    const receiver = await signIn(destination, 'portable-concurrent-dest@example.com');
    const assets = destination.curio.deps.assets;

    // Deterministic interleaving: A stages (and therefore owns) the blob, then B stages
    // against the same content-addressed bytes before either commits. A's transaction fails
    // first; B may only commit after A's rollback finished. If A deleted a blob it created,
    // B's committed row would point at nothing.
    let firstStage!: () => void;
    const firstStaged = new Promise<void>((resolve) => {
      firstStage = resolve;
    });
    let bothStaged!: () => void;
    const stagedTwice = new Promise<void>((resolve) => {
      bothStaged = resolve;
    });
    let stageCount = 0;
    const originalStore = assets.storeImportedBlob.bind(assets);
    const storeSpy = vi.spyOn(assets, 'storeImportedBlob').mockImplementation(async (...args) => {
      const created = await originalStore(...args);
      stageCount += 1;
      if (stageCount === 1) firstStage();
      if (stageCount === 2) bothStaged();
      return created;
    });

    let transactionCalls = 0;
    let releaseSecondTransaction!: () => void;
    const secondGate = new Promise<void>((resolve) => {
      releaseSecondTransaction = resolve;
    });
    const originalTransaction = Repo.prototype.transaction;
    const transactionSpy = vi.spyOn(Repo.prototype, 'transaction').mockImplementation(function (
      this: Repo,
      fn,
      options,
    ) {
      transactionCalls += 1;
      if (transactionCalls === 1) {
        return stagedTwice.then(() => {
          throw new Error('synthetic first transaction failure');
        });
      }
      return secondGate.then(() => originalTransaction.call(this, fn, options));
    });

    const originalDefer = assets.deferImportedBlob.bind(assets);
    const deferSpy = vi.spyOn(assets, 'deferImportedBlob').mockImplementation(async (sha) => {
      await originalDefer(sha);
      releaseSecondTransaction();
    });

    let first: Awaited<ReturnType<typeof importPortable>>;
    let second: Awaited<ReturnType<typeof importPortable>>;
    try {
      const firstImport = importPortable(destination, receiver, exported.bytes);
      await firstStaged;
      const secondImport = importPortable(destination, receiver, exported.bytes);
      [first, second] = await Promise.all([firstImport, secondImport]);
    } finally {
      storeSpy.mockRestore();
      transactionSpy.mockRestore();
      // `deferSpy` is restored by afterEach; restoring here would reset its call count.
    }

    expect(first.status).toBe(500);
    expect(second.status, second.text).toBe(201);
    expect(stageCount).toBe(2);
    expect(deferSpy).toHaveBeenCalledTimes(1);
    const artifacts = await destination.repo.listArtifactsForOwner(receiver.userId);
    expect(artifacts).toHaveLength(1);
    const rows = await destination.repo.listAssets(artifacts[0]!.id);
    expect(rows).toHaveLength(1);
    const read = await rawRequest(
      destination,
      `/api/v1/artifacts/${artifacts[0]!.slug}/assets/${rows[0]!.id}`,
      { headers: { cookie: `curio_session=${receiver.cookie}` } },
    );
    expect(read.status, read.text).toBe(200);
    expect(read.bytes.byteLength).toBeGreaterThan(0);
  });

  it('fails the whole import on a failed asset scan or destination policy change', async () => {
    const source = await isolatedHarness();
    const owner = await signIn(source, 'portable-scan-source@example.com');
    const artifact = await htmlArtifactWithAsset(source, owner);
    const exported = await exportPortable(source, owner, artifact.slug);
    expect(exported.status, exported.text).toBe(200);

    const scanDestination = await isolatedHarness();
    const scanReceiver = await signIn(scanDestination, 'portable-scan-dest@example.com');
    scanDestination.curio.deps.assets.setScanner(async () => ({ ok: false, reason: 'synthetic_scan' }));
    const failedScan = await importPortable(scanDestination, scanReceiver, exported.bytes);
    expect(failedScan.status).toBe(422);
    expect(failedScan.body).toMatchObject({ error: 'asset_scan_failed' });
    expect(await scanDestination.repo.listArtifactsForOwner(scanReceiver.userId)).toHaveLength(0);

    const smallDestination = await isolatedHarness({ MAX_ASSET_BYTES: '32' });
    const smallReceiver = await signIn(smallDestination, 'portable-small-dest@example.com');
    const tooLarge = await importPortable(smallDestination, smallReceiver, exported.bytes);
    expect(tooLarge.status).toBe(413);
    expect(tooLarge.body).toMatchObject({ error: 'payload_too_large', limit: 32 });
    expect(await smallDestination.repo.listArtifactsForOwner(smallReceiver.userId)).toHaveLength(0);
  });

  it('scans every export and destination policy for secrets without echoing matches', async () => {
    const secretContent = '# Config\n\nopenai_key = "sk-proj-abcdefghijklmnopqrstuvwxyz0123456789"\n';
    const source = await harness({ env: { SECRET_SCAN_MODE: 'off' } });
    const owner = await signIn(source, 'portable-secret-source@example.com');
    const artifact = await createArtifact(source, owner, { content: secretContent });

    // Deployment scanning is off, but an archive is a new copy: export still refuses, and the
    // matched value is never echoed.
    const refused = await exportPortable(source, owner, artifact.slug);
    expect(refused.status).toBe(422);
    expect(refused.body).toMatchObject({ error: 'secret_detected', credential_findings: 1 });
    expect(JSON.stringify(refused.body)).not.toContain('abcdefghijklmnopqrstuvwxyz0123456789');

    // The same rule applies to a warned source.
    const warnSource = await harness({ env: { SECRET_SCAN_MODE: 'warn' } });
    const warnOwner = await signIn(warnSource, 'portable-secret-warn@example.com');
    const warnArtifact = await createArtifact(warnSource, warnOwner, { content: secretContent });
    const warnRefused = await exportPortable(warnSource, warnOwner, warnArtifact.slug);
    expect(warnRefused.status).toBe(422);
    expect(JSON.stringify(warnRefused.body)).not.toContain('abcdefghijklmnopqrstuvwxyz0123456789');

    // A hand-built archive can still reach a strict destination; normal publish policy blocks it
    // before any artifact row exists.
    const archive = createPortableArchive({
      title: 'Config',
      type: 'text/markdown',
      source: { kind: 'single', content: secretContent },
    });
    const destination = await harness({ env: { SECRET_SCAN_MODE: 'block' } });
    const receiver = await signIn(destination, 'portable-secret-dest@example.com');
    const imported = await importPortable(destination, receiver, archive.bytes);
    expect(imported.status).toBe(422);
    expect(imported.body).toMatchObject({ error: 'secret_detected' });
    expect(await destination.repo.listArtifactsForOwner(receiver.userId)).toHaveLength(0);
  });

  it('rolls back rows and only its own blobs when the transaction or blob store fails', async () => {
    const source = await isolatedHarness();
    const owner = await signIn(source, 'portable-rollback-source@example.com');
    const artifact = await htmlArtifactWithAsset(source, owner);
    const exported = await exportPortable(source, owner, artifact.slug);
    expect(exported.status, exported.text).toBe(200);

    // Transaction failure after the artifact and version rows were inserted.
    const destination = await isolatedHarness();
    const receiver = await signIn(destination, 'portable-rollback-dest@example.com');
    const insertSpy = vi.spyOn(Repo.prototype, 'insertAsset').mockRejectedValue(new Error('synthetic insert failure'));
    try {
      const failed = await importPortable(destination, receiver, exported.bytes);
      expect(failed.status).toBe(500);
    } finally {
      insertSpy.mockRestore();
    }
    expect(await destination.repo.listArtifactsForOwner(receiver.userId)).toHaveLength(0);
    expect(await destination.repo.listAudit({ action: 'artifact.portable_imported' })).toHaveLength(0);

    // A destination that already shares the content-addressed blob must never delete it when
    // its own transaction fails.
    const sharedSource = await harness();
    const sharedOwner = await signIn(sharedSource, 'portable-shared-source@example.com');
    const sharedArtifact = await htmlArtifactWithAsset(sharedSource, sharedOwner);
    const sharedExport = await exportPortable(sharedSource, sharedOwner, sharedArtifact.slug);
    expect(sharedExport.status, sharedExport.text).toBe(200);
    const sharedDestination = await harness();
    const sharedReceiver = await signIn(sharedDestination, 'portable-shared-dest@example.com');
    const sharedSpy = vi.spyOn(Repo.prototype, 'insertAsset').mockRejectedValue(new Error('synthetic insert failure'));
    try {
      const failed = await importPortable(sharedDestination, sharedReceiver, sharedExport.bytes);
      expect(failed.status).toBe(500);
    } finally {
      sharedSpy.mockRestore();
    }
    expect(await sharedDestination.repo.listArtifactsForOwner(sharedReceiver.userId)).toHaveLength(0);
    const sourceAsset = await rawRequest(
      sharedSource,
      `/api/v1/artifacts/${sharedArtifact.slug}/assets/${sharedArtifact.assetId}`,
      { headers: { cookie: `curio_session=${sharedOwner.cookie}` } },
    );
    expect(sourceAsset.status, sourceAsset.text).toBe(200);
    expect(sourceAsset.bytes.byteLength).toBeGreaterThan(0);

    // A blob store that cannot accept bytes fails before the transaction, with no rows.
    const blockedDir = await mkdtemp(path.join(tmpdir(), 'curio-portable-block-'));
    const notADirectory = path.join(blockedDir, 'assets');
    await writeFile(notADirectory, 'occupied');
    cleanup.push(() => rm(blockedDir, { recursive: true, force: true }));
    const blobDestination = await harness({ env: { ASSETS_DIR: notADirectory } });
    const blobReceiver = await signIn(blobDestination, 'portable-blob-dest@example.com');
    const blobFailure = await importPortable(blobDestination, blobReceiver, exported.bytes);
    expect(blobFailure.status).toBe(502);
    expect(blobFailure.body).toMatchObject({ error: 'asset_store_failed' });
    expect(await blobDestination.repo.listArtifactsForOwner(blobReceiver.userId)).toHaveLength(0);
  });
});

describe('portable authorization', () => {
  it('requires export scope, live download rights, and slug restrictions', async () => {
    const source = await isolatedHarness();
    const owner = await signIn(source, 'portable-perm-owner@example.com');
    const editor = await signIn(source, 'portable-perm-editor@example.com');
    const viewer = await signIn(source, 'portable-perm-viewer@example.com');
    const artifact = await createArtifact(source, owner, { content: '# authz\n' });
    await grant(source, artifact.id, editor.email, 'editor');
    await grant(source, artifact.id, viewer.email, 'viewer');

    const anonymous = await rawRequest(source, `/api/v1/artifacts/${artifact.slug}/portable`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    expect(anonymous.status).toBe(403);

    const viewerExport = await exportPortable(source, viewer, artifact.slug);
    expect(viewerExport.status).toBe(403);
    expect(viewerExport.body).toMatchObject({ error: 'access_denied' });

    const editorExport = await exportPortable(source, editor, artifact.slug);
    expect(editorExport.status, editorExport.text).toBe(200);

    const exportOnly = await mintToken(source, owner.userId, [SCOPE.EXPORT]);
    const defaultExport = await exportPortable(source, { token: exportOnly }, artifact.slug);
    expect(defaultExport.status, defaultExport.text).toBe(200);
    const historyNeedsRead = await exportPortable(source, { token: exportOnly }, artifact.slug, {
      include_history: true,
    });
    expect(historyNeedsRead.status).toBe(403);
    expect(historyNeedsRead.body).toMatchObject({ error: 'missing_scope', required_scope: SCOPE.READ });

    const scopedToken = await mintScopedToken(
      source,
      owner.userId,
      [SCOPE.EXPORT, SCOPE.READ],
      ['someone-elses-slug'],
    );
    const scopedExport = await exportPortable(source, { token: scopedToken }, artifact.slug);
    expect(scopedExport.status).toBe(403);
    expect(scopedExport.body).toMatchObject({ error: 'artifact_scope_violation' });

    // A revoked grant fails closed before any read.
    await source.repo.revokeGrant(artifact.id, editor.email, Date.now());
    const revoked = await exportPortable(source, editor, artifact.slug);
    expect(revoked.status).toBe(403);
    expect(revoked.body).toMatchObject({ error: 'access_denied' });
  });

  it('omits visible dependency pins from an export-only agent archive', async () => {
    const source = await harness();
    const owner = await signIn(source, 'portable-pin-owner@example.com');
    const pinned = await createArtifact(source, owner, { title: 'Pinned source', content: '# pin\n' });
    const dependent = await createArtifact(source, owner, { title: 'Dependent', content: '# dependent\n' });
    const now = Date.now();
    const pin = await source.repo.upsertDependency(
      {
        id: crypto.randomUUID(),
        artifactId: dependent.id,
        sourceArtifactId: pinned.id,
        sourceVersion: 1,
        declaredBy: owner.userId,
        createdAt: now,
        updatedAt: now,
      },
      MAX_DEPENDENCIES_PER_ARTIFACT,
    );
    expect(pin.outcome).toBe('declared');

    const exportOnly = await mintToken(source, owner.userId, [SCOPE.EXPORT]);
    const hidden = await exportPortable(source, { token: exportOnly }, dependent.slug);
    expect(hidden.status, hidden.text).toBe(200);
    expect(readPortableArchive(hidden.bytes).manifest.dependencies).toEqual([]);

    const withRead = await mintToken(source, owner.userId, [SCOPE.EXPORT, SCOPE.READ]);
    const visible = await exportPortable(source, { token: withRead }, dependent.slug);
    expect(visible.status, visible.text).toBe(200);
    expect(readPortableArchive(visible.bytes).manifest.dependencies).toEqual([
      { name: pinned.slug, version: '1' },
    ]);
  });
});
