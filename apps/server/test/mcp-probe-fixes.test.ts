/**
 * Regression tests for server-side MCP probe report fixes (Bugs #1-#4, #6,
 * proposal stale/diff, publish-time HTML/React checks, and storage error clarity).
 */

import { afterEach, describe, expect, it } from 'vitest';
import { createHarness, type Harness } from './helpers.js';
import { agentRequest, createArtifact, grant, mintToken, signIn, webRequest } from './support.js';
import { MAX_SECRET_FINDINGS, scanForSecrets, scanText } from '../src/services/secretScan.js';
import { MAX_PROPOSAL_LIST_DIFF_BYTES } from '../src/services/proposals.js';
import { ANONYMOUS } from '../src/context.js';

let harness: Harness | undefined;
let rpcSeq = 0;

afterEach(async () => {
  if (harness) await harness.close();
  harness = undefined;
});

const AWS_KEY_ID = 'AKIAIOSFODNN7EXAMPLE';
const AWS_SECRET_KEY = 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY';
const GITHUB_TOKEN = 'ghp_1234567890abcdefghijklmnopqrstuvwxyzABCD';

async function mcpCall(
  h: Harness,
  token: string,
  toolName: string,
  args: Record<string, unknown>,
): Promise<{ isError: boolean; data: Record<string, unknown>; text: string }> {
  const headers: Record<string, string> = {
    authorization: `Bearer ${token}`,
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
  };
  rpcSeq += 1;
  const initRes = await h.app.fetch(
    new Request('http://localhost:3000/mcp', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: rpcSeq,
        method: 'initialize',
        params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'probe-test', version: '1.0' } },
      }),
    }),
  );
  expect(initRes.status).toBe(200);
  const sessionId = initRes.headers.get('mcp-session-id') as string;
  rpcSeq += 1;
  const callRes = await h.app.fetch(
    new Request('http://localhost:3000/mcp', {
      method: 'POST',
      headers: { ...headers, 'mcp-session-id': sessionId },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: rpcSeq,
        method: 'tools/call',
        params: { name: toolName, arguments: args },
      }),
    }),
  );
  expect(callRes.status).toBe(200);
  const parsed = JSON.parse(await callRes.text()) as {
    result: { isError?: boolean; structuredContent?: Record<string, unknown>; content?: { text: string }[] };
  };
  return {
    isError: parsed.result.isError === true,
    data: parsed.result.structuredContent ?? {},
    text: parsed.result.content?.[0]?.text ?? '',
  };
}

describe('Bug #1: comments secret scanning', () => {
  it('blocks comments containing secrets under SECRET_SCAN_MODE=block across REST, edit, and MCP', async () => {
    harness = await createHarness({ env: { SECRET_SCAN_MODE: 'block' } });
    const owner = await signIn(harness, 'comment-sec-owner@example.com');
    const artifact = await createArtifact(harness, owner, { content: '# Clean doc\n' });
    const token = await mintToken(harness, owner.userId, ['curio:read', 'curio:comment']);

    // REST POST comment with AWS key is blocked with 422 secret_detected and never stored.
    const restBlocked = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/comments`, {
      method: 'POST',
      body: { body: `Here is my key: ${AWS_KEY_ID}` },
    });
    expect(restBlocked.status).toBe(422);
    expect(restBlocked.body).toMatchObject({ error: 'secret_detected' });
    expect(JSON.stringify(restBlocked.body)).not.toContain(AWS_KEY_ID);

    // MCP curio_comment_add with GitHub token is also blocked.
    const mcpBlocked = await mcpCall(harness, token, 'curio_comment_add', {
      artifact: artifact.slug,
      body: `token=${GITHUB_TOKEN}`,
    });
    expect(mcpBlocked.isError).toBe(true);
    expect(mcpBlocked.data.error).toBe('secret_detected');
    expect(mcpBlocked.text).not.toContain(GITHUB_TOKEN);

    // Clean comment succeeds, then editing it to add a secret is also blocked.
    const clean = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/comments`, {
      method: 'POST',
      body: { body: 'Looks good so far.' },
    });
    expect(clean.status).toBe(201);
    const commentId = (clean.body as { comment: { id: string } }).comment.id;

    const editBlocked = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/comments/${commentId}`, {
      method: 'PATCH',
      body: { body: `Updated with secret ${AWS_KEY_ID}` },
    });
    expect(editBlocked.status).toBe(422);
    expect(editBlocked.body).toMatchObject({ error: 'secret_detected' });
    expect(JSON.stringify(editBlocked.body)).not.toContain(AWS_KEY_ID);

    // Verify only the clean comment was persisted and audit never stored raw secrets.
    const comments = await harness.repo.listComments(artifact.id);
    expect(comments).toHaveLength(1);
    expect(comments[0]?.body).toBe('Looks good so far.');

    const audits = await harness.repo.listAudit({ artifactId: artifact.id, action: 'secret.blocked' });
    expect(audits).toHaveLength(3);
    expect(JSON.stringify(audits)).not.toContain(AWS_KEY_ID);
    expect(JSON.stringify(audits)).not.toContain(GITHUB_TOKEN);
  });

  it('audits and allows comments under SECRET_SCAN_MODE=warn, and skips when off', async () => {
    harness = await createHarness({ env: { SECRET_SCAN_MODE: 'warn' } });
    const owner = await signIn(harness, 'comment-warn@example.com');
    const artifact = await createArtifact(harness, owner, { content: '# Doc\n' });

    const warned = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/comments`, {
      method: 'POST',
      body: { body: `Testing key ${AWS_KEY_ID}` },
    });
    expect(warned.status).toBe(201);
    const audits = await harness.repo.listAudit({ artifactId: artifact.id, action: 'secret.detected' });
    expect(audits).toHaveLength(1);
    expect(audits[0]?.details).toMatchObject({ mode: 'warn', surface: 'comment', count: 1 });
    expect(JSON.stringify(audits[0]?.details)).not.toContain(AWS_KEY_ID);

    const offHarness = await createHarness({ env: { SECRET_SCAN_MODE: 'off' } });
    try {
      const offOwner = await signIn(offHarness, 'comment-off@example.com');
      const offArtifact = await createArtifact(offHarness, offOwner, { content: '# Off\n' });
      const res = await webRequest(offHarness, offOwner, `/api/v1/artifacts/${offArtifact.slug}/comments`, {
        method: 'POST',
        body: { body: `Testing key ${AWS_KEY_ID}` },
      });
      expect(res.status).toBe(201);
      expect(await offHarness.repo.listAudit({ artifactId: offArtifact.id, action: 'secret.detected' })).toHaveLength(0);
    } finally {
      await offHarness.close();
    }
  });
});

describe('Bug #6: multi-finding secret reporting', () => {
  it('returns all matching patterns and multiple occurrences, strictly redacted and capped at 50', () => {
    const content = [
      `AWS_ACCESS_KEY_ID=${AWS_KEY_ID}`,
      `AWS_SECRET_ACCESS_KEY=${AWS_SECRET_KEY}`,
      `GITHUB_TOKEN=${GITHUB_TOKEN}`,
      `SECOND_AWS=AKIA1234567890ABCDEF`,
    ].join('\n');

    const findings = scanText(content, null);
    expect(findings.map((f) => f.rule)).toEqual([
      'aws_access_key_id',
      'aws_secret_access_key',
      'github_token',
      'aws_access_key_id',
    ]);
    const serialized = JSON.stringify(findings);
    expect(serialized).not.toContain(AWS_KEY_ID);
    expect(serialized).not.toContain(AWS_SECRET_KEY);
    expect(serialized).not.toContain(GITHUB_TOKEN);
    expect(serialized).not.toContain('AKIA1234567890ABCDEF');

    // Cap at MAX_SECRET_FINDINGS (50) across many matches and bundle files.
    const many = Array.from({ length: 70 }, (_, i) => `k${i}=AKIA${String(i).padStart(16, '0')}`).join('\n');
    expect(scanText(many, null)).toHaveLength(MAX_SECRET_FINDINGS);
    expect(scanForSecrets({ content: null, files: { 'a.txt': many, 'b.txt': many } })).toHaveLength(
      MAX_SECRET_FINDINGS,
    );
  });

  it('includes all detected findings in the 422 secret_detected payload and message', async () => {
    harness = await createHarness({ env: { SECRET_SCAN_MODE: 'block' } });
    const owner = await signIn(harness, 'multi-sec@example.com');
    const res = await webRequest(harness, owner, '/api/v1/artifacts', {
      method: 'POST',
      body: {
        title: 'Multi secret',
        type: 'text/plain',
        content: `AWS_ACCESS_KEY_ID=${AWS_KEY_ID}\nAWS_SECRET_ACCESS_KEY=${AWS_SECRET_KEY}\n`,
      },
    });
    expect(res.status).toBe(422);
    const body = res.body as { error: string; message: string; findings: { rule: string }[] };
    expect(body.error).toBe('secret_detected');
    expect(body.findings.map((f) => f.rule)).toEqual(['aws_access_key_id', 'aws_secret_access_key']);
    expect(body.message).toContain('aws_access_key_id');
    expect(body.message).toContain('aws_secret_access_key');
    expect(JSON.stringify(body)).not.toContain(AWS_KEY_ID);
    expect(JSON.stringify(body)).not.toContain(AWS_SECRET_KEY);
  });
});

describe('Bug #2: no-op curio_patch short-circuit', () => {
  it('returns no_op: true without minting a version or pruning history', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'noop-patch@example.com');
    const artifact = await createArtifact(harness, owner, {
      content: 'alpha\nbeta\ngamma\n',
      max_versions: 2,
    });
    // Advance to v2 so history has [v1, v2] at the 2-version limit.
    const v2 = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}`, {
      method: 'PUT',
      body: { content: 'alpha\nbeta-2\ngamma\n', parent_version: 1 },
    });
    expect(v2.status).toBe(200);

    // No-op REST PATCH: replaces 'beta-2' with 'beta-2'.
    const restPatch = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}`, {
      method: 'PATCH',
      body: {
        parent_version: 2,
        patches: [{ search: 'beta-2', replace: 'beta-2' }],
      },
    });
    expect(restPatch.status).toBe(200);
    expect(restPatch.body).toMatchObject({ version: 2, applied_hunks: 1, no_op: true });

    // No-op via ArtifactService.patch directly and via MCP curio_patch keeps version at 2 and preserves v1.
    const ownerUser = await harness.repo.findUserById(owner.userId);
    const serviceNoOp = await harness.curio.deps.artifacts.patch(
      {
        kind: 'agent',
        userId: owner.userId,
        email: ownerUser!.email,
        user: ownerUser!,
        scopes: ['curio:read', 'curio:write'],
        artifactScope: null,
        tokenId: null,
        tokenName: null,
        sessionId: null,
        clientSessionId: null,
        clientName: 'probe-test',
        via: 'agent',
        ip: null,
        userAgent: null,
      },
      artifact.slug,
      { parent_version: 2, patches: [{ search: 'gamma', replace: 'gamma' }] },
    );
    expect(serviceNoOp).toMatchObject({ version: 2, applied_hunks: 1, no_op: true });

    const token = await mintToken(harness, owner.userId, ['curio:read', 'curio:write']);
    const mcpResult = await mcpCall(harness, token, 'curio_patch', {
      artifact: artifact.slug,
      parent_version: 2,
      patches: [{ search: 'alpha', replace: 'alpha' }],
    });
    expect(mcpResult.isError).toBe(false);
    expect(mcpResult.data.version).toBe(2);
    expect(mcpResult.data.applied_hunks).toBe(1);

    const versions = await harness.repo.listVersionMetadata(artifact.id);
    expect(versions.map((v) => v.version).sort((a, b) => a - b)).toEqual([1, 2]);
  });
});

describe('Bug #3: pruned versions vs never-existed', () => {
  it('throws 404 version_pruned with retention window explanation when a historical version was pruned', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'pruned-ver@example.com');
    const artifact = await createArtifact(harness, owner, {
      content: '# v1\n',
      max_versions: 2,
    });
    await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}`, {
      method: 'PUT',
      body: { content: '# v2\n', parent_version: 1 },
    });
    await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}`, {
      method: 'PUT',
      body: { content: '# v3\n', parent_version: 2 },
    });

    // v1 was pruned by the rolling 2-version retention window.
    const pruned = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/versions/1`);
    expect(pruned.status).toBe(404);
    expect(pruned.body).toMatchObject({
      error: 'version_pruned',
      requested_version: 1,
      current_version: 3,
      retention_limit: 2,
    });
    expect(String((pruned.body as { message: string }).message)).toBe(
      'Version 1 was pruned by the rolling 2-version retention window (current version is v3).',
    );

    // Version that never existed still returns generic 404 not_found.
    const neverExisted = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/versions/99`);
    expect(neverExisted.status).toBe(404);
    expect(neverExisted.body).toMatchObject({ error: 'not_found', message: 'Version not found.' });
  });
});

describe('Bug #4: curio_share email & expiry validation', () => {
  it('rejects invalid emails with 400 invalid_email and past expires_at with 400 invalid_expiry before HL-2 gating', async () => {
    harness = await createHarness({ env: { POLICY_AGENT_SHARE_CONFIRMATION: 'all' } });
    const owner = await signIn(harness, 'share-val@example.com');
    const artifact = await createArtifact(harness, owner);
    const token = await mintToken(harness, owner.userId, ['curio:read', 'curio:share']);

    const ownerUser = await harness.repo.findUserById(owner.userId);
    await expect(
      harness.curio.deps.sharing.invite(
        {
          kind: 'human',
          userId: owner.userId,
          email: ownerUser!.email,
          user: ownerUser!,
          scopes: [],
          artifactScope: null,
          tokenId: null,
          tokenName: null,
          sessionId: null,
          clientSessionId: null,
          clientName: 'web',
          via: 'web',
          ip: null,
          userAgent: null,
        },
        artifact.slug,
        { emails: ['not-an-email'], role: 'viewer' },
      ),
    ).rejects.toMatchObject({ status: 400, code: 'invalid_email' });

    const badEmailRest = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/share`, {
      method: 'POST',
      body: { emails: ['not-an-email'], role: 'viewer' },
    });
    expect(badEmailRest.status).toBe(400);

    const badEmailMcp = await mcpCall(harness, token, 'curio_share', {
      artifact: artifact.slug,
      emails: ['not-an-email'],
      role: 'viewer',
    });
    expect(badEmailMcp.isError).toBe(true);
    expect(['invalid_email', 'validation_error']).toContain(badEmailMcp.data.error);

    const pastIso = new Date(Date.now() - 60_000).toISOString();
    const pastRest = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/share`, {
      method: 'POST',
      body: { emails: ['valid@example.com'], role: 'viewer', expires_at: pastIso },
    });
    expect(pastRest.status).toBe(400);
    expect(pastRest.body).toMatchObject({ error: 'invalid_expiry' });

    // Agent under POLICY_AGENT_SHARE_CONFIRMATION=all must also get 400 invalid_expiry, NOT a pending confirmation!
    const pastAgent = await agentRequest(harness, token, `/api/v1/artifacts/${artifact.slug}/share`, {
      method: 'POST',
      body: { emails: ['valid@example.com'], role: 'viewer', expires_at: pastIso },
    });
    expect(pastAgent.status).toBe(400);
    expect(pastAgent.body).toMatchObject({ error: 'invalid_expiry' });
    expect(await harness.repo.listPendingActionsForUser(owner.userId)).toHaveLength(0);
  });
});

describe('Proposals: stale flag & bounded unified diff in list()', () => {
  it('returns stale: true and a bounded unified diff on listed proposals', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'prop-list-owner@example.com');
    const artifact = await createArtifact(harness, owner, { content: 'line 1\nline 2\n' });
    await grant(harness, artifact.id, 'prop-list-contrib@example.com', 'contributor');
    const contributor = await signIn(harness, 'prop-list-contrib@example.com');

    // Stage a small proposal against v1.
    const stagedSmall = await webRequest(harness, contributor, `/api/v1/artifacts/${artifact.slug}/proposals`, {
      method: 'POST',
      body: { title: 'Small edit', content: 'line 1\nline 2 updated\n' },
    });
    expect(stagedSmall.status).toBe(201);

    // Stage a huge proposal against v1 (> 16 KiB diff).
    const hugeLines = Array.from({ length: 600 }, (_, i) => `added line ${i}: ${'x'.repeat(40)}`).join('\n');
    const stagedHuge = await webRequest(harness, contributor, `/api/v1/artifacts/${artifact.slug}/proposals`, {
      method: 'POST',
      body: { title: 'Huge edit', content: `${hugeLines}\n` },
    });
    expect(stagedHuge.status).toBe(201);

    // Advance artifact to v2 so both proposals become stale.
    const v2 = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}`, {
      method: 'PUT',
      body: { content: 'line 1\nline 2 v2\n', parent_version: 1 },
    });
    expect(v2.status).toBe(200);

    const listed = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/proposals`);
    expect(listed.status).toBe(200);
    const body = listed.body as {
      proposals: { title: string; stale: boolean; diff: string | null; diff_truncated?: boolean }[];
    };
    const small = body.proposals.find((p) => p.title === 'Small edit')!;
    const huge = body.proposals.find((p) => p.title === 'Huge edit')!;

    expect(small.stale).toBe(true);
    expect(small.diff).toContain('+line 2 updated');
    expect(small.diff_truncated).toBe(false);

    expect(huge.stale).toBe(true);
    expect(huge.diff_truncated).toBe(true);
    expect(Buffer.byteLength(huge.diff ?? '', 'utf8')).toBeLessThanOrEqual(MAX_PROPOSAL_LIST_DIFF_BYTES);
    expect(huge.diff).toContain('... [truncated]');
  });
});

describe('Publish-time warnings & React bare-specifier validation', () => {
  it('rejects non-vendored bare imports in React single-file and bundle artifacts with vendored list', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'react-bare@example.com');

    for (const spec of ['axios', 'fs', 'left-pad']) {
      const single = await webRequest(harness, owner, '/api/v1/artifacts', {
        method: 'POST',
        body: {
          title: `Bad ${spec}`,
          type: 'application/vnd.curio.react',
          content: `import pkg from '${spec}';\nexport default function App() { return <div>{String(pkg)}</div>; }\n`,
        },
      });
      expect(single.status).toBe(422);
      expect(single.body).toMatchObject({ error: 'transpile_failed', file: 'App.tsx' });
      expect(String((single.body as { message: string }).message)).toContain(spec);
      expect(String((single.body as { message: string }).message)).toContain('recharts');
      expect(String((single.body as { message: string }).message)).toContain('lucide-react');
    }

    // Bundle bare-specifier rejection inside a secondary file.
    const bundle = await webRequest(harness, owner, '/api/v1/artifacts', {
      method: 'POST',
      body: {
        title: 'Bad bundle',
        type: 'application/vnd.curio.react',
        files: {
          'App.tsx': "import { fetchIt } from './net';\nexport default function App() { return <p>{String(fetchIt)}</p>; }\n",
          'net.ts': "import axios from 'axios';\nexport const fetchIt = axios;\n",
        },
      },
    });
    expect(bundle.status).toBe(422);
    expect(bundle.body).toMatchObject({ error: 'transpile_failed', file: 'net.ts' });
    expect(String((bundle.body as { message: string }).message)).toContain('axios');

    // Unused bare import (import fs from 'fs') must be rejected even when tree-shaken.
    const unusedBare = await webRequest(harness, owner, '/api/v1/artifacts', {
      method: 'POST',
      body: {
        title: 'Unused fs import',
        type: 'application/vnd.curio.react',
        content: "import fs from 'fs';\nexport default () => <i />;\n",
      },
    });
    expect(unusedBare.status, JSON.stringify(unusedBare.body)).toBe(422);
    expect(unusedBare.body).toMatchObject({ error: 'transpile_failed' });

    // Unresolved relative import in single-file React must be rejected.
    const missingSingle = await webRequest(harness, owner, '/api/v1/artifacts', {
      method: 'POST',
      body: {
        title: 'Missing relative single',
        type: 'application/vnd.curio.react',
        content: "import { x } from './missing';\nexport default () => <i />;\n",
      },
    });
    expect(missingSingle.status, JSON.stringify(missingSingle.body)).toBe(422);
    expect(missingSingle.body).toMatchObject({ error: 'transpile_failed' });

    // Unresolved relative import in a bundle must be rejected.
    const missingBundle = await webRequest(harness, owner, '/api/v1/artifacts', {
      method: 'POST',
      body: {
        title: 'Missing relative bundle',
        type: 'application/vnd.curio.react',
        files: {
          'App.tsx': "import { x } from './nope';\nexport default () => <i />;\n",
        },
      },
    });
    expect(missingBundle.status, JSON.stringify(missingBundle.body)).toBe(422);
    expect(missingBundle.body).toMatchObject({ error: 'transpile_failed' });

    // Type-only imports and vendored imports still succeed.
    const valid = await webRequest(harness, owner, '/api/v1/artifacts', {
      method: 'POST',
      body: {
        title: 'Good React',
        type: 'application/vnd.curio.react',
        content: [
          "import type { AxiosInstance } from 'axios';",
          "import { Activity } from 'lucide-react';",
          "const note = 'import x from \"left-pad\"';",
          'export default function App() { return <div><Activity />{note}</div>; }',
        ].join('\n'),
      },
    });
    expect(valid.status, JSON.stringify(valid.body)).toBe(201);
  });

  it('surfaces warnings for external script tags and inline CDN URLs on HTML create/update/patch', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'html-warn@example.com');

    const created = await webRequest(harness, owner, '/api/v1/artifacts', {
      method: 'POST',
      body: {
        title: 'External CDN HTML',
        type: 'text/html',
        content: '<!doctype html><script src="https://cdn.example.com/app.js"></script><p>hi</p>',
      },
    });
    expect(created.status).toBe(201);
    const createdWarnings = (created.body as { warnings?: string[] }).warnings;
    expect(Array.isArray(createdWarnings)).toBe(true);
    expect(createdWarnings?.some((w) => w.includes('https://cdn.example.com/app.js'))).toBe(true);
    const slug = (created.body as { slug: string }).slug;

    const updated = await webRequest(harness, owner, `/api/v1/artifacts/${slug}`, {
      method: 'PUT',
      body: {
        parent_version: 1,
        content: '<!doctype html><script>const cdn = "https://cdn.jsdelivr.net/npm/chart.js";</script><p>v2</p>',
      },
    });
    expect(updated.status).toBe(200);
    const updatedWarnings = (updated.body as { warnings?: string[] }).warnings;
    expect(updatedWarnings?.some((w) => w.includes('https://cdn.jsdelivr.net/npm/chart.js'))).toBe(true);

    const patched = await webRequest(harness, owner, `/api/v1/artifacts/${slug}`, {
      method: 'PATCH',
      body: {
        parent_version: 2,
        patches: [
          {
            search: 'https://cdn.jsdelivr.net/npm/chart.js',
            replace: 'https://unpkg.com/d3@7',
          },
        ],
      },
    });
    expect(patched.status).toBe(200);
    const patchedWarnings = (patched.body as { warnings?: string[] }).warnings;
    expect(patchedWarnings?.some((w) => w.includes('https://unpkg.com/d3@7'))).toBe(true);
  });
});

describe('Storage capability error clarity', () => {
  it('explains missing storage capability even when CAP_STORAGE policy is disabled', async () => {
    harness = await createHarness({ env: { CAP_STORAGE: 'false' } });
    const owner = await signIn(harness, 'storage-msg@example.com');
    const artifact = await createArtifact(harness, owner, { type: 'text/html', content: '<p>no storage</p>' });

    const res = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/storage?key=k`);
    expect(res.status).toBe(422);
    expect(res.body).toMatchObject({ error: 'capability_blocked', capability: 'storage' });
    const message = String((res.body as { message: string }).message);
    expect(message).toContain('This artifact does not declare the storage capability.');
    expect(message).not.toContain('CAP_STORAGE');
    // A read/write is not an attempt to enable the capability: it names the fix instead.
    expect(message).toContain('capabilities');
    expect(message).not.toContain('cannot be enabled');

    // Direct service check with anonymous on a non-public artifact preserves non-enumeration (access_denied).
    await expect(harness.curio.deps.storage.list(ANONYMOUS, artifact.slug)).rejects.toMatchObject({
      status: 403,
      code: 'access_denied',
    });
  });
});
