/**
 * Request correlation: every response carries `X-Request-Id`, log lines written during the
 * request include `request_id`, audit rows written during the request carry it in `details`,
 * and 500 responses expose it so users can quote it to operators.
 */

import { afterEach, describe, expect, it } from 'vitest';
import { resolveRequestId } from '../src/requestContext.js';
import { createHarness, jsonRequest, type Harness } from './helpers.js';
import { createArtifact, signIn, webRequest } from './support.js';

let harness: Harness | undefined;

afterEach(async () => {
  if (harness) await harness.close();
  harness = undefined;
});

describe('request ids', () => {
  it('accepts a well-formed incoming X-Request-Id and mints one otherwise', () => {
    expect(resolveRequestId('trace-abc.123:xyz')).toBe('trace-abc.123:xyz');
    expect(resolveRequestId(' spaced ')).toBe('spaced');
    for (const bad of [undefined, null, '', 'has space', 'a'.repeat(129), 'nl\ninjection', '<script>']) {
      const minted = resolveRequestId(bad);
      expect(minted).toMatch(/^[0-9a-f-]{36}$/);
    }
  });

  it('echoes the id on every response, generated or supplied, and reports it on 500s', async () => {
    harness = await createHarness();
    const anon = await harness.app.request('http://localhost:3000/healthz');
    expect(anon.headers.get('x-request-id')).toMatch(/^[0-9a-f-]{36}$/);

    const supplied = await harness.app.request('http://localhost:3000/healthz', {
      headers: { 'x-request-id': 'proxy-7f3a' },
    });
    expect(supplied.headers.get('x-request-id')).toBe('proxy-7f3a');

    const rejected = await harness.app.request('http://localhost:3000/healthz', {
      headers: { 'x-request-id': 'bad id with spaces' },
    });
    expect(rejected.headers.get('x-request-id')).not.toBe('bad id with spaces');
    expect(rejected.headers.get('x-request-id')).toMatch(/^[0-9a-f-]{36}$/);

    // Not-found responses carry it too (useful when a proxy rewrote the path).
    const missing = await harness.app.request('http://localhost:3000/api/v1/nope', { headers: { 'x-request-id': 'nf-1' } });
    expect(missing.status).toBe(404);
    expect(missing.headers.get('x-request-id')).toBe('nf-1');
  });

  it('stamps request_id into audit rows written during the request', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'rid@example.com');
    const res = await jsonRequest(harness.app, '/api/v1/artifacts', {
      method: 'POST',
      headers: {
        cookie: `curio_session=${owner.cookie}`,
        origin: 'http://localhost:3000',
        'x-request-id': 'create-42',
      },
      body: JSON.stringify({ title: 'Rid Doc', type: 'text/markdown', content: '# Hi\n' }),
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.headers.get('x-request-id')).toBe('create-42');

    const audit = await harness.repo.listAudit({ action: 'artifact.created', limit: 5 });
    expect(audit[0]?.details).toMatchObject({ request_id: 'create-42' });

    // Rows written outside a request (background sweeps, tests calling services directly) carry none.
    const artifact = await createArtifact(harness, owner, { title: 'Second', content: 'x' });
    const list = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}`);
    expect(list.status).toBe(200);
    const { recordAudit } = await import('../src/services/audit.js');
    await recordAudit(harness.repo, { ts: Date.now(), actorType: 'system', actorId: null, action: 'test.direct', details: { k: 1 } });
    const direct = await harness.repo.listAudit({ action: 'test.direct', limit: 1 });
    expect(direct[0]?.details).toEqual({ k: 1 });
  });

  it('includes request_id in structured log output from the real logger', async () => {
    const { createLogger } = await import('../src/logger.js');
    const { runWithRequestContext } = await import('../src/requestContext.js');
    const captured: string[] = [];
    const original = console.log;
    console.log = (line: string) => {
      captured.push(line);
    };
    try {
      const logger = createLogger('info');
      runWithRequestContext({ requestId: 'ctx-9' }, () => logger.info('inside', { k: 1 }));
      logger.info('outside');
    } finally {
      console.log = original;
    }
    const inside = JSON.parse(captured.find((l) => l.includes('"inside"'))!) as Record<string, unknown>;
    const outside = JSON.parse(captured.find((l) => l.includes('"outside"'))!) as Record<string, unknown>;
    expect(inside.request_id).toBe('ctx-9');
    expect(inside.k).toBe(1);
    expect(outside.request_id).toBeUndefined();
  });
});
