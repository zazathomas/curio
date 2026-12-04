/**
 * Milestone 9: additive restore (VS-4) and fork with lineage + forking switch (LC-7).
 */

import { afterEach, describe, expect, it } from 'vitest';
import { createHarness, jsonRequest, type Harness } from './helpers.js';
import { createArtifact, grant, mintToken, signIn, webRequest } from './support.js';

let harness: Harness | undefined;
let messageId = 0;
afterEach(async () => {
  if (harness) await harness.close();
  harness = undefined;
});

interface RpcBody {
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

/** Minimal Streamable HTTP MCP client: initialize, then one request per call. */
async function rpc(
  h: Harness,
  token: string,
  method: string,
  params: Record<string, unknown> = {},
  sessionId?: string,
): Promise<{ status: number; sessionId: string | null; body: RpcBody }> {
  messageId += 1;
  const headers: Record<string, string> = {
    authorization: `Bearer ${token}`,
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
  };
  if (sessionId) headers['mcp-session-id'] = sessionId;
  const res = await h.app.fetch(
    new Request('http://localhost:3000/mcp', {
      method: 'POST',
      headers,
      body: JSON.stringify({ jsonrpc: '2.0', id: messageId, method, params }),
    }),
  );
  const text = await res.text();
  return { status: res.status, sessionId: res.headers.get('mcp-session-id'), body: text ? (JSON.parse(text) as RpcBody) : {} };
}

async function openSession(h: Harness, token: string): Promise<string> {
  const init = await rpc(h, token, 'initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'vitest', version: '1.0.0' },
  });
  expect(init.status).toBe(200);
  return init.sessionId as string;
}

async function callTool(
  h: Harness,
  token: string,
  sessionId: string,
  name: string,
  args: Record<string, unknown>,
): Promise<{ isError: boolean; data: Record<string, unknown> }> {
  const response = await rpc(h, token, 'tools/call', { name, arguments: args }, sessionId);
  const result = response.body.result as
    | { structuredContent?: Record<string, unknown>; isError?: boolean }
    | undefined;
  return { isError: result?.isError === true, data: result?.structuredContent ?? {} };
}

describe('additive restore (VS-4)', () => {
  it('writes v3 equal to v1 and keeps v2 intact', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'restore-owner@example.com');
    const artifact = await createArtifact(harness, owner, { content: '# one\n' });

    const v2 = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}`, {
      method: 'PUT',
      body: { content: '# two\n', parent_version: 1 },
    });
    expect(v2.status).toBe(200);
    const v3 = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}`, {
      method: 'PUT',
      body: { content: '# three\n', parent_version: 2 },
    });
    expect(v3.status).toBe(200);

    const restored = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/restore`, {
      method: 'POST',
      body: { version: 1 },
    });
    expect(restored.status, JSON.stringify(restored.body)).toBe(200);
    const body = restored.body as { version: number; change_note: string; restored_from?: number };
    expect(body.version).toBe(4);
    expect(body.change_note).toBe('Restored from version 1');

    const current = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}`);
    expect((current.body as { version: { content: string } }).version.content).toBe('# one\n');

    // History is append-only: v2 and v3 still hold their own content.
    const v2Read = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/versions/2`);
    expect((v2Read.body as { version: { content: string } }).version.content).toBe('# two\n');
    const v3Read = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/versions/3`);
    expect((v3Read.body as { version: { content: string } }).version.content).toBe('# three\n');

    const audits = await harness.repo.listAudit({ artifactId: artifact.id });
    expect(audits.map((entry) => entry.action)).toContain('artifact.restored');
  });

  it('restores bundle files and refuses non-editors', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'restore-bundle@example.com');
    const viewer = await signIn(harness, 'restore-viewer@example.com');
    const artifact = await createArtifact(harness, owner, {
      title: 'Bundle',
      type: 'text/html',
      content: '',
      files: { 'index.html': '<h1>one</h1>' },
    });
    await grant(harness, artifact.id, 'restore-viewer@example.com', 'viewer');

    const updated = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}`, {
      method: 'PUT',
      body: { files: { 'index.html': '<h1>two</h1>' }, parent_version: 1 },
    });
    expect(updated.status).toBe(200);

    const denied = await webRequest(harness, viewer, `/api/v1/artifacts/${artifact.slug}/restore`, {
      method: 'POST',
      body: { version: 1 },
    });
    expect(denied.status).toBe(403);

    const restored = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/restore`, {
      method: 'POST',
      body: { version: 1 },
    });
    expect(restored.status).toBe(200);
    const current = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}`);
    expect((current.body as { version: { files: Record<string, string> } }).version.files).toEqual({
      'index.html': '<h1>one</h1>',
    });
  });

  it('exposes curio_restore over MCP with the write scope', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'restore-mcp@example.com');
    const artifact = await createArtifact(harness, owner, { content: '# v1\n' });
    await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}`, {
      method: 'PUT',
      body: { content: '# v2\n', parent_version: 1 },
    });
    const token = await mintToken(harness, owner.userId, ['curio:read']);
    const readSession = await openSession(harness, token);
    const missing = await callTool(harness, token, readSession, 'curio_restore', {
      artifact: artifact.slug,
      version: 1,
    });
    expect(missing.isError).toBe(true);
    expect(missing.data.error).toBe('missing_scope');

    const writer = await mintToken(harness, owner.userId, ['curio:read', 'curio:write']);
    const writeSession = await openSession(harness, writer);
    const restored = await callTool(harness, writer, writeSession, 'curio_restore', {
      artifact: artifact.slug,
      version: 1,
    });
    expect(restored.isError).toBe(false);
    expect(restored.data.version).toBe(3);
    expect(restored.data.restored_from).toBe(1);
  });
});

describe('fork with lineage (LC-7)', () => {
  it('lets a viewer fork into their own library and records forked_from', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'fork-owner@example.com');
    const viewer = await signIn(harness, 'fork-viewer@example.com');
    const artifact = await createArtifact(harness, owner, { title: 'Original', content: '# original\n' });
    await grant(harness, artifact.id, 'fork-viewer@example.com', 'viewer');

    const forked = await webRequest(harness, viewer, `/api/v1/artifacts/${artifact.slug}/fork`, {
      method: 'POST',
      body: { title: 'My copy' },
    });
    expect(forked.status, JSON.stringify(forked.body)).toBe(201);
    const body = forked.body as { slug: string; version: number; forked_from: string; forked_from_slug: string };
    expect(body.version).toBe(1);
    expect(body.forked_from).toBe(artifact.id);
    expect(body.forked_from_slug).toBe(artifact.slug);

    const copy = await harness.repo.findArtifactBySlug(body.slug);
    expect(copy?.ownerId).toBe(viewer.userId);
    expect(copy?.forkedFrom).toBe(artifact.id);
    expect(copy?.title).toBe('My copy');
    const copyVersion = await harness.repo.findVersion(copy!.id, 1);
    expect(copyVersion?.content).toBe('# original\n');
    expect(copyVersion?.changeNote).toBe(`Forked from ${artifact.slug} v1`);

    const audits = await harness.repo.listAudit({ artifactId: copy!.id });
    expect(audits.some((entry) => entry.action === 'artifact.forked')).toBe(true);
  });

  it('fails when the owner disabled forking, and lets the owner re-enable it', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'forklock-owner@example.com');
    const viewer = await signIn(harness, 'forklock-viewer@example.com');
    const artifact = await createArtifact(harness, owner);
    await grant(harness, artifact.id, 'forklock-viewer@example.com', 'viewer');

    const locked = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/fork-lock`, {
      method: 'POST',
      body: { forking_disabled: true },
    });
    expect(locked.status).toBe(200);
    expect((locked.body as { forking_disabled: boolean }).forking_disabled).toBe(true);

    const denied = await webRequest(harness, viewer, `/api/v1/artifacts/${artifact.slug}/fork`, {
      method: 'POST',
      body: {},
    });
    expect(denied.status).toBe(403);
    expect(denied.body).toMatchObject({ error: 'forking_disabled' });

    // Only the owner may flip the switch.
    const foreign = await webRequest(harness, viewer, `/api/v1/artifacts/${artifact.slug}/fork-lock`, {
      method: 'POST',
      body: { forking_disabled: false },
    });
    expect(foreign.status).toBe(403);

    await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/fork-lock`, {
      method: 'POST',
      body: { forking_disabled: false },
    });
    const allowed = await webRequest(harness, viewer, `/api/v1/artifacts/${artifact.slug}/fork`, {
      method: 'POST',
      body: {},
    });
    expect(allowed.status).toBe(201);
  });

  it('exposes curio_fork over MCP and hides it from read-only tokens', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'fork-mcp@example.com');
    const artifact = await createArtifact(harness, owner);

    const readOnly = await mintToken(harness, owner.userId, ['curio:read']);
    const readSession = await openSession(harness, readOnly);
    const hidden = await rpc(harness, readOnly, 'tools/list', {}, readSession);
    const toolNames = ((hidden.body.result?.tools ?? []) as { name: string }[]).map((tool) => tool.name);
    expect(toolNames).not.toContain('curio_fork');

    const writer = await mintToken(harness, owner.userId, ['curio:read', 'curio:write']);
    const writeSession = await openSession(harness, writer);
    const forked = await callTool(harness, writer, writeSession, 'curio_fork', { artifact: artifact.slug });
    expect(forked.isError).toBe(false);
    expect(forked.data.forked_from).toBe(artifact.slug);
    expect(forked.data.slug).not.toBe(artifact.slug);
  });
});

void jsonRequest;
