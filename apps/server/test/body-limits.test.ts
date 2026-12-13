/**
 * O-06 request body limits and O-07 response compression.
 */

import { afterEach, describe, expect, it } from 'vitest';
import { MAX_PORTABLE_ARCHIVE_BYTES } from '@curio/shared';
import { bodyLimitFor, classifyBodyLimit, DEFAULT_BODY_LIMIT_BYTES } from '../src/middleware/limits.js';
import { createHarness, type Harness } from './helpers.js';
import { createArtifact, signIn } from './support.js';

let harness: Harness | undefined;

afterEach(async () => {
  if (harness) await harness.close();
  harness = undefined;
});

const policy = { MAX_CONTENT_BYTES: 10 * 1024 * 1024, MAX_ASSET_BYTES: 20 * 1024 * 1024, MAX_STORAGE_VALUE_BYTES: 262_144 };

describe('request body limits', () => {
  it('classifies routes into content, asset, storage and default families', () => {
    expect(classifyBodyLimit('GET', '/api/v1/artifacts')).toBeNull();
    expect(classifyBodyLimit('POST', '/mcp')).toBeNull();
    expect(classifyBodyLimit('POST', '/api/v1/artifacts')).toBe('content');
    expect(classifyBodyLimit('PUT', '/api/v1/artifacts/doc-1')).toBe('content');
    expect(classifyBodyLimit('PATCH', '/api/v1/artifacts/doc-1')).toBe('content');
    expect(classifyBodyLimit('POST', '/api/v1/artifacts/doc-1/proposals')).toBe('content');
    expect(classifyBodyLimit('POST', '/api/v1/artifacts/doc-1/fork')).toBe('content');
    expect(classifyBodyLimit('POST', '/api/v1/artifacts/doc-1/assets')).toBe('asset');
    expect(classifyBodyLimit('POST', '/api/v1/artifacts/import')).toBe('portable');
    expect(classifyBodyLimit('PUT', '/api/v1/artifacts/doc-1/storage/key')).toBe('storage');
    expect(classifyBodyLimit('POST', '/api/v1/artifacts/doc-1/comments')).toBe('default');
    expect(classifyBodyLimit('POST', '/auth/local-login')).toBe('default');
    expect(classifyBodyLimit('POST', '/oauth/token')).toBe('default');
    expect(classifyBodyLimit('POST', '/scim/v2/Users')).toBe('default');
    expect(bodyLimitFor('content', policy)).toEqual({ limit: 12 * 1024 * 1024, knob: 'MAX_CONTENT_BYTES' });
    expect(bodyLimitFor('asset', policy)).toEqual({ limit: 21 * 1024 * 1024, knob: 'MAX_ASSET_BYTES' });
    expect(bodyLimitFor('storage', policy)).toEqual({ limit: 262_144 + 256 * 1024, knob: 'MAX_STORAGE_VALUE_BYTES' });
    expect(bodyLimitFor('portable', policy)).toEqual({
      limit: MAX_PORTABLE_ARCHIVE_BYTES,
      knob: 'MAX_PORTABLE_ARCHIVE_BYTES',
    });
    expect(bodyLimitFor('default', policy)).toEqual({ limit: DEFAULT_BODY_LIMIT_BYTES, knob: 'request body' });
  });

  it('refuses oversized JSON on ordinary routes with the limit and observed size, before any parsing', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'limits@example.com');
    const artifact = await createArtifact(harness, owner, { title: 'Limits', content: '# x\n' });
    const huge = JSON.stringify({ body: 'a'.repeat(2 * 1024 * 1024) });
    const res = await harness.app.request(`http://localhost:3000/api/v1/artifacts/${artifact.slug}/comments`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: `curio_session=${owner.cookie}`,
        origin: 'http://localhost:3000',
        'content-length': String(Buffer.byteLength(huge)),
      },
      body: huge,
    });
    expect(res.status).toBe(413);
    const body = (await res.json()) as { error: string; message: string; limit: number; observed: number };
    expect(body.error).toBe('payload_too_large');
    expect(body.limit).toBe(DEFAULT_BODY_LIMIT_BYTES);
    expect(body.observed).toBe(Buffer.byteLength(huge));
    expect(body.message).toContain(`${Buffer.byteLength(huge)} bytes`);
    expect(body.message).toContain(`${DEFAULT_BODY_LIMIT_BYTES} bytes`);

    // Chunked uploads with no content-length are cut off as soon as the cap is crossed.
    const chunk = new TextEncoder().encode('{"body":"' + 'b'.repeat(64 * 1024));
    let sent = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent >= 40) {
          controller.close();
          return;
        }
        sent += 1;
        controller.enqueue(chunk);
      },
    });
    const chunked = await harness.app.request(`http://localhost:3000/api/v1/artifacts/${artifact.slug}/comments`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: `curio_session=${owner.cookie}`, origin: 'http://localhost:3000' },
      body: stream,
      // @ts-expect-error Node fetch needs duplex for streaming request bodies.
      duplex: 'half',
    });
    expect(chunked.status).toBe(413);
    expect(sent).toBeLessThan(40);

    // Artifact content routes keep their larger allowance: a 2 MiB document still publishes.
    const big = await harness.app.request('http://localhost:3000/api/v1/artifacts', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: `curio_session=${owner.cookie}`, origin: 'http://localhost:3000' },
      body: JSON.stringify({ title: 'Big', type: 'text/markdown', content: `# Big\n\n${'word '.repeat(400_000)}` }),
    });
    expect(big.status, await big.clone().text()).toBe(201);
  });

  it('cuts off chunked portable imports at the ZIP profile bound', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'portable-limits@example.com');
    const chunk = new Uint8Array(256 * 1024);
    chunk.fill(0x50);
    // 25 MiB / 256 KiB = 100 chunks; send comfortably past the cap and stop counting when the
    // server aborts the request.
    const totalChunks = 120;
    let sent = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent >= totalChunks) {
          controller.close();
          return;
        }
        sent += 1;
        controller.enqueue(chunk);
      },
    });
    const res = await harness.app.request('http://localhost:3000/api/v1/artifacts/import', {
      method: 'POST',
      headers: {
        'content-type': 'application/zip',
        cookie: `curio_session=${owner.cookie}`,
        origin: 'http://localhost:3000',
      },
      body: stream,
      // @ts-expect-error Node fetch needs duplex for streaming request bodies.
      duplex: 'half',
    });
    expect(res.status).toBe(413);
    const body = (await res.json()) as { error: string; limit: number; observed?: number };
    expect(body.error).toBe('payload_too_large');
    expect(body.limit).toBe(MAX_PORTABLE_ARCHIVE_BYTES);
    expect(sent).toBeLessThan(totalChunks);
  });
});

describe('response compression', () => {
  it('gzips large JSON when the client accepts it and never touches event streams', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'gzip@example.com');
    const artifact = await createArtifact(harness, owner, { title: 'Gzip', content: `# Doc\n\n${'text '.repeat(2_000)}` });
    const res = await harness.app.request(`http://localhost:3000/api/v1/artifacts/${artifact.slug}`, {
      headers: { cookie: `curio_session=${owner.cookie}`, 'accept-encoding': 'gzip, deflate' },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-encoding')).toBe('gzip');
    expect(res.headers.get('vary')).toMatch(/accept-encoding/i);
    const gunzipped = new TextDecoder().decode(
      await new Response(res.body!.pipeThrough(new DecompressionStream('gzip'))).arrayBuffer(),
    );
    expect(JSON.parse(gunzipped)).toMatchObject({ slug: artifact.slug });

    const plain = await harness.app.request(`http://localhost:3000/api/v1/artifacts/${artifact.slug}`, {
      headers: { cookie: `curio_session=${owner.cookie}` },
    });
    expect(plain.headers.get('content-encoding')).toBeNull();

    const sse = await harness.app.request(`http://localhost:3000/api/artifacts/${artifact.slug}/events`, {
      headers: { cookie: `curio_session=${owner.cookie}`, 'accept-encoding': 'gzip' },
    });
    expect(sse.status).toBe(200);
    expect(sse.headers.get('content-type')).toMatch(/text\/event-stream/);
    expect(sse.headers.get('content-encoding')).toBeNull();
    await sse.body?.cancel();
  });
});
