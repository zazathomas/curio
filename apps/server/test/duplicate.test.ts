/**
 * LC-7 duplicate: an owner copies an artifact together with its uploaded assets.
 *
 * Fork copies shared content; duplicate is the owner-only "make my own copy" path, so the
 * cloned rows must keep working after the original is deleted (content-addressed blobs are
 * shared, never re-uploaded, and only removed when the last reference goes away).
 */

import { afterEach, describe, expect, it } from 'vitest';
import sharp from 'sharp';
import { createHarness, jsonRequest, type Harness } from './helpers.js';
import { createArtifact, grant, signIn, webRequest, type Session } from './support.js';

let harness: Harness | undefined;
afterEach(async () => {
  if (harness) await harness.close();
  harness = undefined;
});

async function pngBytes(): Promise<Uint8Array> {
  return new Uint8Array(
    await sharp({ create: { width: 12, height: 12, channels: 3, background: '#8844cc' } })
      .png()
      .toBuffer(),
  );
}

async function uploadAsset(
  h: Harness,
  session: Session,
  slug: string,
  bytes: Uint8Array,
  filename = 'chart.png',
): Promise<{ status: number; body: unknown }> {
  const form = new FormData();
  form.append('file', new Blob([bytes as unknown as BlobPart], { type: 'image/png' }), filename);
  const response = await h.app.fetch(
    new Request(`http://localhost:3000/api/v1/artifacts/${slug}/assets`, {
      method: 'POST',
      headers: { cookie: `curio_session=${session.cookie}`, origin: h.config.baseUrl },
      body: form,
    }),
  );
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
}

describe('duplicate (LC-7)', () => {
  it('copies content and assets for the owner, and the copy survives deleting the original', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'dup-owner@example.com');
    const source = await createArtifact(harness, owner, {
      title: 'Quarterly report',
      content: '# Quarterly report\n\nBody v1.\n',
    });
    const png = await pngBytes();
    const uploaded = await uploadAsset(harness, owner, source.slug, png);
    expect(uploaded.status, JSON.stringify(uploaded.body)).toBe(201);
    const sourceAssetId = (uploaded.body as { asset: { id: string; sha256: string } }).asset.id;

    const duplicated = await webRequest(harness, owner, `/api/v1/artifacts/${source.slug}/duplicate`, {
      method: 'POST',
      body: {},
    });
    expect(duplicated.status, JSON.stringify(duplicated.body)).toBe(201);
    const copy = duplicated.body as {
      slug: string;
      version: number;
      title: string;
      duplicated_from: string;
      duplicated_from_slug: string;
      assets_copied: number;
    };
    expect(copy.slug).not.toBe(source.slug);
    expect(copy.title).toBe('Quarterly report (copy)');
    expect(copy.version).toBe(1);
    expect(copy.duplicated_from_slug).toBe(source.slug);
    expect(copy.assets_copied).toBe(1);

    // Content travels with the duplicate.
    const copyView = await webRequest(harness, owner, `/api/v1/artifacts/${copy.slug}`);
    expect(copyView.status, JSON.stringify(copyView.body)).toBe(200);
    expect((copyView.body as { version: { content: string } }).version.content).toContain('Body v1.');

    // The cloned asset row is a new row that reuses the same content-addressed blob.
    const copyAssets = await webRequest(harness, owner, `/api/v1/artifacts/${copy.slug}/assets`);
    expect(copyAssets.status).toBe(200);
    const copyAsset = (copyAssets.body as { assets: { id: string; sha256: string; bytes: number }[] }).assets[0];
    expect(copyAsset?.sha256).toBe((uploaded.body as { asset: { sha256: string } }).asset.sha256);
    // A cloned row, not the same row: the original's row can disappear independently.
    expect(copyAsset?.id).not.toBe(sourceAssetId);

    // Deleting the original keeps the duplicate's image readable.
    const deleted = await webRequest(harness, owner, `/api/v1/artifacts/${source.slug}`, { method: 'DELETE' });
    expect(deleted.status, JSON.stringify(deleted.body)).toBe(200);
    const assetRead = await jsonRequest(harness.app, `/api/v1/artifacts/${copy.slug}/assets/${copyAsset?.id}`, {
      headers: { cookie: `curio_session=${owner.cookie}` },
    });
    expect(assetRead.status, JSON.stringify(assetRead.body)).toBe(200);
    expect(assetRead.headers.get('content-type')).toBe('image/png');

    const audits = await harness.repo.listAudit({ action: 'artifact.duplicated' });
    expect(audits).toHaveLength(1);
    expect(audits[0]?.details).toMatchObject({
      from_slug: source.slug,
      from_version: 1,
      assets_copied: 1,
    });
  });

  it('rejects non-owners, including editors and viewers', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'dup-source-owner@example.com');
    const editor = await signIn(harness, 'dup-editor@example.com');
    const viewer = await signIn(harness, 'dup-viewer@example.com');
    const source = await createArtifact(harness, owner, { title: 'Shared doc' });
    await grant(harness, source.id, editor.email, 'editor');
    await grant(harness, source.id, viewer.email, 'viewer');

    for (const session of [editor, viewer]) {
      const attempt = await webRequest(harness, session, `/api/v1/artifacts/${source.slug}/duplicate`, {
        method: 'POST',
        body: {},
      });
      expect(attempt.status).toBe(403);
      expect((attempt.body as { error: string }).error).toBe('access_denied');
    }

    // A stranger cannot even learn the slug exists (AC-8).
    const stranger = await signIn(harness, 'dup-stranger@example.com');
    const denied = await webRequest(harness, stranger, `/api/v1/artifacts/${source.slug}/duplicate`, {
      method: 'POST',
      body: {},
    });
    expect(denied.status).toBe(403);
    expect((denied.body as { error: string }).error).toBe('access_denied');
    expect(denied.text).not.toContain('Shared doc');
  });
});
