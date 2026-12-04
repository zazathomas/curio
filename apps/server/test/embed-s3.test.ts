/**
 * Phase 3 Milestone 21 — embeddable public artifacts (RD-3, AD-2) and S3 asset offload
 * (CM-7).
 *
 * The embed allowlist may only ever widen `frame-ancestors`; sandbox flags,
 * `default-src 'none'`, and `connect-src 'none'` stay byte-identical. `S3AssetStore`
 * round-trips through an injected fake S3 client (no network in tests).
 */

import { afterEach, describe, expect, it } from 'vitest';
import { createHarness, jsonRequest, type Harness } from './helpers.js';
import {
  LocalFsAssetStore,
  S3AssetStore,
  createAssetStore,
  sha256Hex,
  type S3ClientLike,
} from '../src/services/assetStore.js';
import { buildRenderCsp } from '../src/middleware/security.js';
import { buildSrcdocCsp } from '../src/services/render.js';
import { signIn } from './support.js';
import { tmpdir } from 'node:os';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import path from 'node:path';

let harness: Harness | undefined;

afterEach(async () => {
  if (harness) await harness.close();
  harness = undefined;
});

const BASE_URL = 'http://localhost:3000';
const RENDER_ORIGIN = 'http://render.localhost:3000';
const EMBED_ALLOWED = 'https://docs.example.com';

async function publishPublicArtifact(h: Harness, slugTitle: string): Promise<string> {
  const owner = await signIn(h, 'embed-owner@example.com');
  const created = await jsonRequest(h.app, '/api/v1/artifacts', {
    method: 'POST',
    headers: { cookie: `curio_session=${owner.cookie}` },
    body: JSON.stringify({
      type: 'text/html',
      title: slugTitle,
      content: '<div id="root">x</div>',
      capabilities: ['downloads'],
    }),
  });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const slug = (created.body as { slug: string }).slug;
  const published = await jsonRequest(h.app, `/api/v1/artifacts/${slug}/public`, {
    method: 'POST',
    headers: { cookie: `curio_session=${owner.cookie}`, origin: h.config.baseUrl },
    body: JSON.stringify({ public: true }),
  });
  expect(published.status, JSON.stringify(published.body)).toBe(200);
  return slug;
}

describe('embeddable public artifacts (RD-3, AD-2)', () => {
  it('keeps frame-ancestors strict unless the artifact is public, embed-enabled and allowed', async () => {
    harness = await createHarness({
      env: {
        POLICY_PUBLIC_LINKS: 'true',
        RENDER_ORIGIN,
        EMBED_FRAME_ANCESTORS: EMBED_ALLOWED,
      },
    });
    const owner = await signIn(harness, 'embed-owner@example.com');
    const created = await jsonRequest(harness.app, '/api/v1/artifacts', {
      method: 'POST',
      headers: { cookie: `curio_session=${owner.cookie}` },
      body: JSON.stringify({ type: 'text/html', title: 'Embeddable', content: '<div id="root">x</div>' }),
    });
    const slug = (created.body as { slug: string }).slug;

    // Private artifact: embedding is refused.
    const refused = await jsonRequest(harness.app, `/api/v1/artifacts/${slug}/embed`, {
      method: 'POST',
      headers: { cookie: `curio_session=${owner.cookie}`, origin: harness.config.baseUrl },
      body: JSON.stringify({ embed_enabled: true }),
    });
    expect(refused.status).toBe(400);
    expect(String((refused.body as { message: string }).message)).toContain('public link');

    await jsonRequest(harness.app, `/api/v1/artifacts/${slug}/public`, {
      method: 'POST',
      headers: { cookie: `curio_session=${owner.cookie}`, origin: harness.config.baseUrl },
      body: JSON.stringify({ public: true }),
    });
    const enabled = await jsonRequest(harness.app, `/api/v1/artifacts/${slug}/embed`, {
      method: 'POST',
      headers: { cookie: `curio_session=${owner.cookie}`, origin: harness.config.baseUrl },
      body: JSON.stringify({ embed_enabled: true }),
    });
    expect(enabled.status, JSON.stringify(enabled.body)).toBe(200);
    expect((enabled.body as { allowed_origins: string[] }).allowed_origins).toEqual([EMBED_ALLOWED]);

    // The render origin now widens only frame-ancestors for that artifact.
    const doc = await jsonRequest(harness.app, `/api/v1/artifacts/${slug}/render-doc`);
    const src = (doc.body as { src: string }).src;
    const rendered = await harness.app.fetch(
      new Request(src.replace(RENDER_ORIGIN, BASE_URL), { headers: { host: 'render.localhost:3000' } }),
    );
    expect(rendered.status).toBe(200);
    const csp = rendered.headers.get('content-security-policy') ?? '';
    expect(csp).toContain(`frame-ancestors ${BASE_URL} ${EMBED_ALLOWED}`);
    expect(csp).toContain(`default-src 'none'`);
    expect(csp).toContain(`connect-src 'none'`);
    expect(csp).toContain(`script-src 'self' 'unsafe-inline'`);
    // Embed documents never carry interactive capabilities.
    const html = await rendered.text();
    expect(html).not.toContain('api.storage');
    expect(html).not.toContain('api.ai');
    expect(html).not.toContain('api.connectors');

    // A private artifact (or a disabled embed) keeps the strict value.
    const snippet = await jsonRequest(harness.app, `/api/v1/artifacts/${slug}/embed`, {
      headers: { cookie: `curio_session=${owner.cookie}` },
    });
    expect((snippet.body as { snippet: string }).snippet).toContain('sandbox="allow-scripts"');
    expect((snippet.body as { snippet: string }).snippet).toContain('referrerpolicy="no-referrer"');

    const disabled = await jsonRequest(harness.app, `/api/v1/artifacts/${slug}/embed`, {
      method: 'POST',
      headers: { cookie: `curio_session=${owner.cookie}`, origin: harness.config.baseUrl },
      body: JSON.stringify({ embed_enabled: false }),
    });
    expect(disabled.status).toBe(200);
    const strictRender = await harness.app.fetch(
      new Request(src.replace(RENDER_ORIGIN, BASE_URL), { headers: { host: 'render.localhost:3000' } }),
    );
    expect(strictRender.headers.get('content-security-policy')).toContain(`frame-ancestors ${BASE_URL};`);
    expect(strictRender.headers.get('content-security-policy')).not.toContain(EMBED_ALLOWED);
  });

  it('refuses to enable embedding when the operator allowlist is empty', async () => {
    harness = await createHarness({
      env: { POLICY_PUBLIC_LINKS: 'true', RENDER_ORIGIN, EMBED_FRAME_ANCESTORS: '' },
    });
    const slug = await publishPublicArtifact(harness, 'No allowlist');
    const owner = await signIn(harness, 'embed-owner@example.com');
    const response = await jsonRequest(harness.app, `/api/v1/artifacts/${slug}/embed`, {
      method: 'POST',
      headers: { cookie: `curio_session=${owner.cookie}`, origin: harness.config.baseUrl },
      body: JSON.stringify({ embed_enabled: true }),
    });
    expect(response.status).toBe(400);
    expect(String((response.body as { message: string }).message)).toContain('EMBED_FRAME_ANCESTORS');
  });

  it('drops the widest value immediately when public links are disabled (AD-2)', async () => {
    harness = await createHarness({
      env: {
        POLICY_PUBLIC_LINKS: 'true',
        RENDER_ORIGIN,
        EMBED_FRAME_ANCESTORS: EMBED_ALLOWED,
        OPERATOR_EMAILS: 'ad2-ops@example.com',
      },
    });
    const slug = await publishPublicArtifact(harness, 'Reconciled embed');
    const owner = await signIn(harness, 'embed-owner@example.com');
    await jsonRequest(harness.app, `/api/v1/artifacts/${slug}/embed`, {
      method: 'POST',
      headers: { cookie: `curio_session=${owner.cookie}`, origin: harness.config.baseUrl },
      body: JSON.stringify({ embed_enabled: true }),
    });
    const doc = await jsonRequest(harness.app, `/api/v1/artifacts/${slug}/render-doc`);
    const src = (doc.body as { src: string }).src;

    const ops = await signIn(harness, 'ad2-ops@example.com');
    const policyUpdate = await jsonRequest(harness.app, '/api/v1/admin/policies', {
      method: 'PUT',
      headers: { cookie: `curio_session=${ops.cookie}`, origin: harness.config.baseUrl },
      body: JSON.stringify({ POLICY_PUBLIC_LINKS: false }),
    });
    expect(policyUpdate.status).toBe(200);

    const artifact = await harness.repo.findArtifactBySlug(slug);
    expect(artifact?.public).toBe(false);
    expect(artifact?.embedEnabled).toBe(false);
    const rendered = await harness.app.fetch(
      new Request(src.replace(RENDER_ORIGIN, BASE_URL), { headers: { host: 'render.localhost:3000' } }),
    );
    expect(rendered.headers.get('content-security-policy')).not.toContain(EMBED_ALLOWED);
  });

  it('builds the CSP deterministically, with srcdoc unchanged', () => {
    const config = { baseUrl: BASE_URL, renderOrigin: RENDER_ORIGIN } as never;
    const policy = { CDN_ALLOWLIST: [] };
    expect(buildRenderCsp(config, policy)).toContain(`frame-ancestors ${BASE_URL}`);
    expect(buildRenderCsp(config, policy, [EMBED_ALLOWED])).toContain(
      `frame-ancestors ${BASE_URL} ${EMBED_ALLOWED}`,
    );
    // The srcdoc fallback never gets a frame-ancestors directive at all.
    expect(buildSrcdocCsp(config, policy)).not.toContain('frame-ancestors');
  });
});

/* ------------------------------- S3 assets ------------------------------- */

interface FakeObject {
  body: Uint8Array;
  contentType: string;
  metadata: Record<string, string>;
}

/** In-memory stand-in for `@aws-sdk/client-s3` so the round-trip needs no network. */
function fakeS3Client(options: { failPut?: boolean; corruptGet?: boolean } = {}): {
  client: S3ClientLike;
  objects: Map<string, FakeObject>;
  calls: string[];
  commands: {
    PutObjectCommand: new (input: Record<string, unknown>) => unknown;
    GetObjectCommand: new (input: Record<string, unknown>) => unknown;
    HeadObjectCommand: new (input: Record<string, unknown>) => unknown;
    DeleteObjectCommand: new (input: Record<string, unknown>) => unknown;
  };
} {
  const objects = new Map<string, FakeObject>();
  const calls: string[] = [];
  class Command {
    constructor(
      readonly input: Record<string, unknown>,
      readonly kind: 'put' | 'get' | 'head' | 'delete',
    ) {}
  }
  class PutObjectCommand extends Command {
    constructor(input: Record<string, unknown>) {
      super(input, 'put');
    }
  }
  class GetObjectCommand extends Command {
    constructor(input: Record<string, unknown>) {
      super(input, 'get');
    }
  }
  class HeadObjectCommand extends Command {
    constructor(input: Record<string, unknown>) {
      super(input, 'head');
    }
  }
  class DeleteObjectCommand extends Command {
    constructor(input: Record<string, unknown>) {
      super(input, 'delete');
    }
  }
  const client: S3ClientLike = {
    async send(command: unknown) {
      const { kind, input } = command as Command;
      const key = String(input.Key);
      calls.push(`${kind}:${key}`);
      if (kind === 'put') {
        if (options.failPut) throw Object.assign(new Error('put failed'), { name: 'AccessDenied' });
        objects.set(key, {
          body: input.Body as Uint8Array,
          contentType: String(input.ContentType),
          metadata: (input.Metadata ?? {}) as Record<string, string>,
        });
        return {};
      }
      if (kind === 'head') {
        if (!objects.has(key)) throw Object.assign(new Error('not found'), { name: 'NotFound' });
        return {};
      }
      if (kind === 'get') {
        const object = objects.get(key);
        if (!object) throw Object.assign(new Error('not found'), { name: 'NoSuchKey' });
        const body = options.corruptGet ? new Uint8Array([1, 2, 3]) : object.body;
        return { Body: { transformToByteArray: async () => body } };
      }
      objects.delete(key);
      return {};
    },
  };
  return { client, objects, calls, commands: { PutObjectCommand, GetObjectCommand, HeadObjectCommand, DeleteObjectCommand } };
}

describe('S3 asset store (CM-7 offload)', () => {
  it('round-trips put/exists/get/delete and verifies the content hash', async () => {
    const fake = fakeS3Client();
    const store = new S3AssetStore({
      bucket: 'curio-assets',
      prefix: 'curio/assets',
      client: fake.client,
      commands: fake.commands,
    });
    const bytes = new TextEncoder().encode('hello asset');
    const sha = sha256Hex(bytes);

    await store.put(sha, bytes, 'text/plain');
    expect(fake.objects.has(`curio/assets/${sha.slice(0, 2)}/${sha}`)).toBe(true);
    expect(fake.objects.get(`curio/assets/${sha.slice(0, 2)}/${sha}`)?.metadata.sha256).toBe(sha);
    expect(await store.exists(sha)).toBe(true);
    const read = await store.get(sha);
    expect(new TextDecoder().decode(read)).toBe('hello asset');
    await store.delete(sha);
    expect(await store.exists(sha)).toBe(false);
  });

  it('fails closed on a corrupt object and surfaces put/head failures', async () => {
    const corrupt = fakeS3Client({ corruptGet: true });
    const store = new S3AssetStore({
      bucket: 'b',
      prefix: 'p',
      client: corrupt.client,
      commands: corrupt.commands,
    });
    const bytes = new TextEncoder().encode('payload');
    const sha = sha256Hex(bytes);
    await store.put(sha, bytes, 'text/plain');
    await expect(store.get(sha)).rejects.toThrow(/SHA-256/);

    const failing = fakeS3Client({ failPut: true });
    const failingStore = new S3AssetStore({
      bucket: 'b',
      prefix: 'p',
      client: failing.client,
      commands: failing.commands,
    });
    await expect(failingStore.put(sha, bytes, 'text/plain')).rejects.toThrow(/put failed/);

    const empty = fakeS3Client();
    const emptyStore = new S3AssetStore({ bucket: 'b', prefix: 'p', client: empty.client, commands: empty.commands });
    await expect(emptyStore.get(sha)).rejects.toThrow(/not found|missing/);
  });

  it('defaults to local filesystem storage and switches to S3 when configured', async () => {
    harness = await createHarness();
    const localStore = await createAssetStore(harness.config);
    expect(localStore.kind).toBe('local');

    const dir = await mkdtemp(path.join(tmpdir(), 'curio-assets-'));
    try {
      const fsStore = new LocalFsAssetStore(dir);
      const bytes = new TextEncoder().encode('local bytes');
      const sha = sha256Hex(bytes);
      await fsStore.put(sha, bytes);
      expect(await fsStore.exists(sha)).toBe(true);
      expect(new TextDecoder().decode(await fsStore.get(sha))).toBe('local bytes');
      expect(new Uint8Array(await readFile(path.join(dir, sha.slice(0, 2), sha)))).toHaveLength(bytes.byteLength);
      await fsStore.delete(sha);
      expect(await fsStore.exists(sha)).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }

    const s3 = await createAssetStore({
      ...harness.config,
      ASSET_STORE: 's3',
      S3_BUCKET: 'bucket',
      S3_REGION: 'us-east-1',
    });
    expect(s3.kind).toBe('s3');
  });
});
