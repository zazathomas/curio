/**
 * Milestone 13: uploaded image assets — magic-byte sniffing, re-encoding, scan gating.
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
    await sharp({ create: { width: 16, height: 16, channels: 3, background: '#3366ff' } })
      .png()
      .toBuffer(),
  );
}

async function jpegBytes(): Promise<Uint8Array> {
  return new Uint8Array(
    await sharp({ create: { width: 24, height: 24, channels: 3, background: '#22aa55' } })
      .jpeg()
      .toBuffer(),
  );
}

async function upload(
  h: Harness,
  session: Session,
  slug: string,
  input: { bytes: Uint8Array; filename: string; type?: string },
): Promise<{ status: number; body: unknown }> {
  const form = new FormData();
  const blob = new Blob([input.bytes as unknown as BlobPart], { type: input.type ?? 'application/octet-stream' });
  form.append('file', blob, input.filename);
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

interface UploadedAsset {
  id: string;
  mime: string;
  bytes: number;
  filename: string;
  sha256: string;
  scan_state: string;
}

describe('asset sniffing and re-encoding (CM-7)', () => {
  it('re-encodes a polyglot JPEG and strips the trailing HTML payload', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'assets-owner@example.com');
    const artifact = await createArtifact(harness, owner, { content: '# Doc\n' });

    const jpeg = await jpegBytes();
    const polyglot = Buffer.concat([
      Buffer.from(jpeg),
      Buffer.from('<html><script>alert("polyglot")</script></html>'),
    ]);
    const response = await upload(harness, owner, artifact.slug, {
      bytes: new Uint8Array(polyglot),
      filename: 'photo.jpg',
      type: 'image/jpeg',
    });
    expect(response.status, JSON.stringify(response.body)).toBe(201);
    const asset = (response.body as { asset: UploadedAsset }).asset;
    expect(asset.mime).toBe('image/jpeg');
    expect(asset.scan_state).toBe('clean');
    // Re-encoding may shuffle compressed sizes, but the trailing payload is gone.
    expect(asset.bytes).toBeGreaterThan(0);

    const served = await harness.app.fetch(
      new Request(`http://localhost:3000/api/v1/artifacts/${artifact.slug}/assets/${asset.id}`, {
        headers: { cookie: `curio_session=${owner.cookie}` },
      }),
    );
    expect(served.status).toBe(200);
    expect(served.headers.get('x-content-type-options')).toBe('nosniff');
    expect(served.headers.get('content-security-policy')).toContain("default-src 'none'");
    const stored = Buffer.from(await served.arrayBuffer());
    expect(stored.toString('latin1')).not.toContain('<html');
    expect(stored.toString('latin1')).not.toContain('polyglot');
  });

  it('trusts magic bytes over the declared Content-Type and rejects disguised HTML', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'assets-mime@example.com');
    const artifact = await createArtifact(harness, owner, { content: '# Doc\n' });

    // Valid PNG bytes announced as text/html: sniffing wins and it is stored as PNG.
    const png = await pngBytes();
    const accepted = await upload(harness, owner, artifact.slug, {
      bytes: png,
      filename: 'picture.dat',
      type: 'text/html',
    });
    expect(accepted.status).toBe(201);
    expect((accepted.body as { asset: UploadedAsset }).asset.mime).toBe('image/png');

    // HTML bytes named .png are refused even though the browser sent image/png.
    const disguised = await upload(harness, owner, artifact.slug, {
      bytes: new TextEncoder().encode('<html><body>not an image</body></html>'),
      filename: 'evil.png',
      type: 'image/png',
    });
    expect(disguised.status).toBe(415);
    expect(disguised.body).toMatchObject({ error: 'unsupported_media_type' });
    expect((await harness.repo.listAssets(artifact.id)).map((asset) => asset.mime)).toEqual(['image/png']);
  });

  it('sanitizes SVG uploads before storing them', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'assets-svg@example.com');
    const artifact = await createArtifact(harness, owner, { content: '# Doc\n' });
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" onload="alert(1)">
      <script>alert('xss')</script>
      <a href="https://evil.example/x"><rect width="10" height="10"/></a>
    </svg>`;
    const response = await upload(harness, owner, artifact.slug, {
      bytes: new TextEncoder().encode(svg),
      filename: 'diagram.svg',
      type: 'image/svg+xml',
    });
    expect(response.status, JSON.stringify(response.body)).toBe(201);
    const asset = (response.body as { asset: UploadedAsset }).asset;
    expect(asset.mime).toBe('image/svg+xml');
    expect(asset.scan_state).toBe('clean');

    const served = await harness.app.fetch(
      new Request(`http://localhost:3000/api/v1/artifacts/${artifact.slug}/assets/${asset.id}`, {
        headers: { cookie: `curio_session=${owner.cookie}` },
      }),
    );
    const stored = await served.text();
    expect(stored).toContain('<svg');
    expect(stored.toLowerCase()).not.toContain('<script');
    expect(stored.toLowerCase()).not.toContain('onload');
    expect(stored).not.toContain('evil.example');
  });

  it('enforces MAX_ASSET_BYTES with an actionable error', async () => {
    harness = await createHarness({ env: { MAX_ASSET_BYTES: '64' } });
    const owner = await signIn(harness, 'assets-size@example.com');
    const artifact = await createArtifact(harness, owner, { content: '# Doc\n' });
    const response = await upload(harness, owner, artifact.slug, {
      bytes: await pngBytes(),
      filename: 'big.png',
      type: 'image/png',
    });
    expect(response.status).toBe(413);
    expect(response.body).toMatchObject({ error: 'payload_too_large', limit: 64 });
    expect(await harness.repo.listAssets(artifact.id)).toHaveLength(0);
  });
});

describe('scan gating and sharing (CM-7)', () => {
  it('blocks external invites and public links until every asset is clean', async () => {
    harness = await createHarness({ env: { POLICY_PUBLIC_LINKS: 'true' } });
    const owner = await signIn(harness, 'assets-gate@example.com');
    const artifact = await createArtifact(harness, owner, { content: '# Doc\n' });

    // A scanner that fails produces a `failed` asset.
    harness.curio.deps.assets.setScanner(async () => ({ ok: false, reason: 'av_hit' }));
    const failedUpload = await upload(harness, owner, artifact.slug, {
      bytes: await pngBytes(),
      filename: 'flagged.png',
      type: 'image/png',
    });
    expect(failedUpload.status).toBe(201);
    expect((failedUpload.body as { asset: UploadedAsset }).asset.scan_state).toBe('failed');

    const external = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/share`, {
      method: 'POST',
      body: { emails: ['someone@other.test'], role: 'viewer' },
    });
    expect(external.status).toBe(200);
    expect((external.body as { results: { status: string; reason?: string }[] }).results[0]).toMatchObject({
      status: 'blocked',
      reason: 'assets_not_scanned',
    });

    const internalDomain = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/share`, {
      method: 'POST',
      body: { emails: ['teammate@example.com'], role: 'viewer' },
    });
    expect((internalDomain.body as { results: { status: string }[] }).results[0]?.status).toBe('invited');

    const publicLink = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/public`, {
      method: 'POST',
      body: { public: true },
    });
    expect(publicLink.status).toBe(409);
    expect(publicLink.body).toMatchObject({ error: 'assets_not_scanned' });

    // Once the artifact's assets are clean, both paths open up again.
    harness.curio.deps.assets.setScanner(async () => ({ ok: true }));
    const cleanArtifact = await createArtifact(harness, owner, { content: '# Clean\n' });
    const cleanUpload = await upload(harness, owner, cleanArtifact.slug, {
      bytes: await pngBytes(),
      filename: 'ok.png',
      type: 'image/png',
    });
    expect((cleanUpload.body as { asset: UploadedAsset }).asset.scan_state).toBe('clean');
    const allowed = await webRequest(harness, owner, `/api/v1/artifacts/${cleanArtifact.slug}/public`, {
      method: 'POST',
      body: { public: true },
    });
    expect(allowed.status).toBe(200);
  });

  it('serves clean assets only, requires read access, and deletes content-addressed files', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'assets-serve@example.com');
    const stranger = await signIn(harness, 'assets-stranger@example.com');
    const viewer = await signIn(harness, 'assets-viewer@example.com');
    const artifact = await createArtifact(harness, owner, { content: '# Doc\n' });
    await grant(harness, artifact.id, 'assets-viewer@example.com', 'viewer');
    const created = await upload(harness, owner, artifact.slug, {
      bytes: await pngBytes(),
      filename: 'chart.png',
      type: 'image/png',
    });
    const asset = (created.body as { asset: UploadedAsset }).asset;

    const viewerRead = await harness.app.fetch(
      new Request(`http://localhost:3000/api/v1/artifacts/${artifact.slug}/assets/${asset.id}`, {
        headers: { cookie: `curio_session=${viewer.cookie}` },
      }),
    );
    expect(viewerRead.status).toBe(200);
    const strangerRead = await jsonRequest(harness.app, `/api/v1/artifacts/${artifact.slug}/assets/${asset.id}`, {
      headers: { cookie: `curio_session=${stranger.cookie}` },
    });
    expect(strangerRead.status).toBe(403);

    // Manually inserted pending assets are never served.
    await harness.repo.setAssetScanState(asset.id, 'pending');
    const pendingRead = await jsonRequest(harness.app, `/api/v1/artifacts/${artifact.slug}/assets/${asset.id}`, {
      headers: { cookie: `curio_session=${owner.cookie}` },
    });
    expect(pendingRead.status).toBe(403);
    expect(pendingRead.body).toMatchObject({ error: 'asset_not_clean' });

    await harness.repo.setAssetScanState(asset.id, 'clean');
    const removed = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/assets/${asset.id}`, {
      method: 'DELETE',
    });
    expect(removed.status).toBe(200);
    const after = await jsonRequest(harness.app, `/api/v1/artifacts/${artifact.slug}/assets/${asset.id}`, {
      headers: { cookie: `curio_session=${owner.cookie}` },
    });
    expect(after.status).toBe(404);
  });

  it('serves clean assets through a signed render-origin path', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'assets-signed@example.com');
    const artifact = await createArtifact(harness, owner, { content: '# Doc\n' });
    const created = await upload(harness, owner, artifact.slug, {
      bytes: await pngBytes(),
      filename: 'logo.png',
      type: 'image/png',
    });
    const asset = (created.body as { asset: UploadedAsset }).asset;
    const { issueAssetToken } = await import('../src/services/render.js');

    const token = issueAssetToken(harness.config.sessionSecret, asset.id);
    const ok = await harness.app.fetch(new Request(`http://localhost:3000/assets/${asset.id}/${token}`));
    expect(ok.status).toBe(200);
    expect(ok.headers.get('content-security-policy')).toContain("default-src 'none'");
    expect(ok.headers.get('x-content-type-options')).toBe('nosniff');

    const tampered = await harness.app.fetch(
      new Request(`http://localhost:3000/assets/${asset.id}/${token.slice(0, -2)}xx`),
    );
    expect(tampered.status).toBe(404);
  });

  it('reports asset storage usage to operators only', async () => {
    harness = await createHarness({ env: { OPERATOR_EMAILS: 'assets-op@example.com' } });
    const operator = await signIn(harness, 'assets-op@example.com');
    const user = await signIn(harness, 'assets-plain@example.com');
    const artifact = await createArtifact(harness, user, { content: '# Doc\n' });
    await upload(harness, user, artifact.slug, {
      bytes: await pngBytes(),
      filename: 'one.png',
      type: 'image/png',
    });

    const summary = await webRequest(harness, operator, '/api/v1/admin/storage');
    expect(summary.status).toBe(200);
    const body = summary.body as { total_assets: number; total_bytes: number; by_user: { email: string }[] };
    expect(body.total_assets).toBe(1);
    expect(body.total_bytes).toBeGreaterThan(0);
    expect(body.by_user[0]?.email).toBe('assets-plain@example.com');

    const denied = await webRequest(harness, user, '/api/v1/admin/storage');
    expect(denied.status).toBe(403);
  });
});
