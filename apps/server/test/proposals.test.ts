/**
 * M24 — staged edit proposals, `agent_proposal_lock`, and `curio_propose`.
 *
 * The milestone's acceptance list: a contributor cannot PUT/PATCH directly (403) but can
 * stage a proposal that an editor merges into v2; with `agent_proposal_lock=true` an agent
 * `curio_patch` creates a proposal instead of mutating v1, and approving it in the UI commits
 * v2; a proposal containing an AWS key is rejected with 422 by the secret scanner.
 */

import { afterEach, describe, expect, it } from 'vitest';
import { createHarness, jsonRequest, type Harness } from './helpers.js';
import { agentRequest, createArtifact, grant, mintToken, signIn, webRequest } from './support.js';

let harness: Harness | undefined;
afterEach(async () => {
  if (harness) await harness.close();
  harness = undefined;
});

const AWS_KEY = 'AKIAIOSFODNN7EXAMPLE';

interface ProposalBody {
  proposals: {
    id: string;
    status: string;
    base_version: number;
    author_email: string | null;
    stale: boolean;
    merged_version: number | null;
  }[];
  current_version: number;
  can_review: boolean;
  can_propose: boolean;
  agent_proposal_lock: boolean;
}

async function listProposals(
  h: Harness,
  session: { cookie: string },
  slug: string,
  status = 'open',
): Promise<ProposalBody> {
  const res = await jsonRequest(h.app, `/api/v1/artifacts/${slug}/proposals?status=${status}`, {
    headers: { cookie: `curio_session=${session.cookie}` },
  });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body as ProposalBody;
}

/* ------------------------------- MCP helpers ------------------------------- */

let messageId = 0;

interface RpcBody {
  result?: { content?: { text: string }[]; structuredContent?: Record<string, unknown>; isError?: boolean };
  error?: { code: number; message: string };
}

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
    ...(sessionId ? { 'mcp-session-id': sessionId } : {}),
  };
  const res = await h.app.fetch(
    new Request('http://localhost:3000/mcp', {
      method: 'POST',
      headers,
      body: JSON.stringify({ jsonrpc: '2.0', id: messageId, method, params }),
    }),
  );
  const text = await res.text();
  return {
    status: res.status,
    sessionId: res.headers.get('mcp-session-id'),
    body: text ? (JSON.parse(text) as RpcBody) : {},
  };
}

async function openSession(h: Harness, token: string): Promise<string> {
  const init = await rpc(h, token, 'initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'vitest', version: '1.0.0' },
  });
  expect(init.status, JSON.stringify(init.body)).toBe(200);
  return init.sessionId as string;
}

/** Call one MCP tool and return its `structuredContent` (errors carry `error`/`message`/details). */
async function callTool(
  h: Harness,
  token: string,
  sessionId: string,
  name: string,
  args: Record<string, unknown>,
): Promise<{ isError: boolean; data: Record<string, unknown> }> {
  const response = await rpc(h, token, 'tools/call', { name, arguments: args }, sessionId);
  const result = response.body.result;
  return { isError: result?.isError === true, data: result?.structuredContent ?? {} };
}

describe('M24 staged edit proposals', () => {
  it('lets a contributor stage a proposal that an editor merges into v2', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'prop-owner@example.com');
    const artifact = await createArtifact(harness, owner);
    await grant(harness, artifact.id, 'prop-contributor@example.com', 'contributor');
    const contributor = await signIn(harness, 'prop-contributor@example.com');

    // A contributor cannot publish directly (AC-2)…
    const direct = await webRequest(harness, contributor, `/api/v1/artifacts/${artifact.slug}`, {
      method: 'PUT',
      body: { content: '# hacked\n', parent_version: 1 },
    });
    expect(direct.status).toBe(403);

    // …but can stage a proposal.
    const staged = await webRequest(harness, contributor, `/api/v1/artifacts/${artifact.slug}/proposals`, {
      method: 'POST',
      body: { base_version: 1, title: 'Sharpen the intro', summary: 'Clearer first line.', content: '# v2 proposed\n' },
    });
    expect(staged.status, JSON.stringify(staged.body)).toBe(201);
    const proposalId = (staged.body as { proposal: { id: string } }).proposal.id;

    // Nothing was published yet.
    const afterStage = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}`);
    expect((afterStage.body as { current_version: number }).current_version).toBe(1);
    expect((afterStage.body as { version: { content: string } }).version.content).toBe('# v1\n');

    const listed = await listProposals(harness, contributor, artifact.slug);
    expect(listed.proposals).toHaveLength(1);
    expect(listed.proposals[0]).toMatchObject({ id: proposalId, status: 'open', base_version: 1, stale: false });
    expect(listed.can_propose).toBe(true);
    expect(listed.can_review).toBe(false);

    // The diff endpoint shows staged vs base.
    const diff = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/proposals/${proposalId}/diff`);
    expect(diff.status).toBe(200);
    const diffBody = diff.body as { unified: string; additions: number; deletions: number };
    expect(diffBody.unified).toContain('# v2 proposed');
    expect(diffBody.additions).toBeGreaterThan(0);

    // The contributor cannot merge their own proposal.
    const selfMerge = await webRequest(
      harness,
      contributor,
      `/api/v1/artifacts/${artifact.slug}/proposals/${proposalId}/merge`,
      { method: 'POST', body: {} },
    );
    expect(selfMerge.status).toBe(403);

    const merged = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/proposals/${proposalId}/merge`, {
      method: 'POST',
      body: {},
    });
    expect(merged.status, JSON.stringify(merged.body)).toBe(200);
    expect((merged.body as { version: number }).version).toBe(2);

    const v2 = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}`);
    expect((v2.body as { version: { content: string } }).version.content).toBe('# v2 proposed\n');

    const mergedList = await listProposals(harness, owner, artifact.slug, 'merged');
    expect(mergedList.proposals[0]).toMatchObject({ status: 'merged', merged_version: 2 });

    const audit = await harness.repo.listAudit({ artifactId: artifact.id, action: 'proposal.merged' });
    expect(audit).toHaveLength(1);
    expect(audit[0]?.details).toMatchObject({ proposal_id: proposalId, merged_version: 2 });
  });

  it('returns 409 with a diff for a stale base version and honours force', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'prop-stale-owner@example.com');
    const artifact = await createArtifact(harness, owner);
    const staged = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/proposals`, {
      method: 'POST',
      body: { content: '# from proposal\n' },
    });
    const proposalId = (staged.body as { proposal: { id: string } }).proposal.id;

    // The owner publishes v2 while the proposal still sits on v1.
    const published = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}`, {
      method: 'PUT',
      body: { content: '# v2 meanwhile\n', parent_version: 1 },
    });
    expect(published.status).toBe(200);

    const conflict = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/proposals/${proposalId}/merge`, {
      method: 'POST',
      body: {},
    });
    expect(conflict.status).toBe(409);
    const payload = conflict.body as { error: string; current_version: number; diff: string };
    expect(payload.error).toBe('version_conflict');
    expect(payload.current_version).toBe(2);
    expect(payload.diff).toContain('# v2 meanwhile');

    const forced = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/proposals/${proposalId}/merge`, {
      method: 'POST',
      body: { force: true },
    });
    expect(forced.status, JSON.stringify(forced.body)).toBe(200);
    expect((forced.body as { version: number }).version).toBe(3);
  });

  it('rejects a proposal that contains an AWS key before anything is stored', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'prop-secret-owner@example.com');
    const artifact = await createArtifact(harness, owner);
    const blocked = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/proposals`, {
      method: 'POST',
      body: { content: `# creds\naws_access_key_id = ${AWS_KEY}\n` },
    });
    expect(blocked.status).toBe(422);
    expect((blocked.body as { error: string }).error).toBe('secret_detected');
    // The raw secret never echoes back into the response.
    expect(JSON.stringify(blocked.body)).not.toContain(AWS_KEY);

    const listed = await listProposals(harness, owner, artifact.slug, 'all');
    expect(listed.proposals).toHaveLength(0);
  });

  it('routes agent curio_patch into a proposal while agent_proposal_lock is on', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'lock-owner@example.com');
    const artifact = await createArtifact(harness, owner);
    await grant(harness, artifact.id, 'lock-editor@example.com', 'editor');
    const editor = await signIn(harness, 'lock-editor@example.com');
    const token = await mintToken(harness, owner.userId, ['curio:read', 'curio:write']);

    const lock = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/proposal-lock`, {
      method: 'POST',
      body: { agent_proposal_lock: true },
    });
    expect(lock.status).toBe(200);
    expect((lock.body as { agent_proposal_lock: boolean }).agent_proposal_lock).toBe(true);

    // MCP session + tools/call.
    const headers: Record<string, string> = {
      authorization: `Bearer ${token}`,
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
    };
    const initRes = await harness.app.fetch(
      new Request('http://localhost:3000/mcp', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'lock', version: '1' } },
        }),
      }),
    );
    expect(initRes.status).toBe(200);
    const sessionId = initRes.headers.get('mcp-session-id') as string;
    const patched = await harness.app.fetch(
      new Request('http://localhost:3000/mcp', {
        method: 'POST',
        headers: { ...headers, 'mcp-session-id': sessionId },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: {
            name: 'curio_patch',
            arguments: {
              artifact: artifact.slug,
              parent_version: 1,
              patches: [{ search: '# v1', replace: '# v1 patched by agent' }],
            },
          },
        }),
      }),
    );
    expect(patched.status).toBe(200);
    const callBody = JSON.parse(await patched.text()) as {
      result: { structuredContent: { status?: string; proposal_id?: string; base_version?: number }; isError?: boolean };
    };
    expect(callBody.result.isError).toBeFalsy();
    expect(callBody.result.structuredContent.status).toBe('proposal_created');
    expect(callBody.result.structuredContent.base_version).toBe(1);

    // v1 is untouched and the change is reviewable.
    const stillV1 = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}`);
    expect((stillV1.body as { current_version: number }).current_version).toBe(1);
    expect((stillV1.body as { version: { content: string } }).version.content).toBe('# v1\n');

    const listed = await listProposals(harness, editor, artifact.slug);
    expect(listed.proposals).toHaveLength(1);
    expect(listed.can_review).toBe(true);
    const proposalId = listed.proposals[0]!.id;

    const proposalDiff = await webRequest(
      harness,
      editor,
      `/api/v1/artifacts/${artifact.slug}/proposals/${proposalId}/diff`,
    );
    expect((proposalDiff.body as { unified: string }).unified).toContain('patched by agent');

    // Security invariant: an agent cannot unlock itself or self-merge while locked.
    const agentUnlock = await harness.app.fetch(
      new Request(`http://localhost:3000/api/v1/artifacts/${artifact.slug}/proposal-lock`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ agent_proposal_lock: false }),
      }),
    );
    expect(agentUnlock.status).toBe(403);

    const agentMerge = await harness.app.fetch(
      new Request(`http://localhost:3000/api/v1/artifacts/${artifact.slug}/proposals/${proposalId}/merge`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({}),
      }),
    );
    expect(agentMerge.status).toBe(403);

    // While proposal lock is on, non-owner editors cannot merge; only the owner can.
    const editorMerge = await webRequest(harness, editor, `/api/v1/artifacts/${artifact.slug}/proposals/${proposalId}/merge`, {
      method: 'POST',
      body: {},
    });
    expect(editorMerge.status).toBe(403);

    const merged = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/proposals/${proposalId}/merge`, {
      method: 'POST',
      body: {},
    });
    expect(merged.status, JSON.stringify(merged.body)).toBe(200);
    const v2 = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}`);
    expect((v2.body as { version: { content: string } }).version.content).toBe('# v1 patched by agent\n');

    // While locked, a non-owner human editor's PUT is also routed into a staged proposal.
    const lockedHumanEdit = await webRequest(harness, editor, `/api/v1/artifacts/${artifact.slug}`, {
      method: 'PUT',
      body: { content: '# v3 proposed by human\n', parent_version: 2 },
    });
    expect(lockedHumanEdit.status, JSON.stringify(lockedHumanEdit.body)).toBe(200);
    expect((lockedHumanEdit.body as { status?: string }).status).toBe('proposal_created');

    // Once unlocked (default state), editors publish directly again.
    await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/proposal-lock`, {
      method: 'POST',
      body: { agent_proposal_lock: false },
    });
    const directEdit = await webRequest(harness, editor, `/api/v1/artifacts/${artifact.slug}`, {
      method: 'PUT',
      body: { content: '# v3 by human\n', parent_version: 2 },
    });
    expect(directEdit.status, JSON.stringify(directEdit.body)).toBe(200);
    expect((directEdit.body as { status?: string }).status).toBeUndefined();
    expect((directEdit.body as { version: number }).version).toBe(3);
  });

  it('lets the author withdraw and an editor reject with a reason', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'prop-reject-owner@example.com');
    const artifact = await createArtifact(harness, owner);
    await grant(harness, artifact.id, 'prop-reject-contrib@example.com', 'contributor');
    const contributor = await signIn(harness, 'prop-reject-contrib@example.com');

    const first = await webRequest(harness, contributor, `/api/v1/artifacts/${artifact.slug}/proposals`, {
      method: 'POST',
      body: { content: '# first\n' },
    });
    const firstId = (first.body as { proposal: { id: string } }).proposal.id;
    const withdrawn = await webRequest(
      harness,
      contributor,
      `/api/v1/artifacts/${artifact.slug}/proposals/${firstId}/reject`,
      { method: 'POST', body: { reason: 'Superseded by my own follow-up' } },
    );
    expect(withdrawn.status).toBe(200);
    const withdrawnBody = withdrawn.body as { proposal: { status: string; rejection_reason: string } };
    expect(withdrawnBody.proposal.status).toBe('rejected');
    expect(withdrawnBody.proposal.rejection_reason).toBe('Superseded by my own follow-up');

    const second = await webRequest(harness, contributor, `/api/v1/artifacts/${artifact.slug}/proposals`, {
      method: 'POST',
      body: { content: '# second\n' },
    });
    const secondId = (second.body as { proposal: { id: string } }).proposal.id;
    const rejected = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/proposals/${secondId}/reject`, {
      method: 'POST',
      body: { reason: 'Out of scope for this doc' },
    });
    expect(rejected.status).toBe(200);

    // A second resolution on the same proposal is a conflict, not a silent no-op.
    const again = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/proposals/${secondId}/reject`, {
      method: 'POST',
      body: {},
    });
    expect(again.status).toBe(409);
    expect((again.body as { error: string }).error).toBe('proposal_not_open');
  });

  it('hides curio_propose from read-only tokens and fences curio_proposals_list', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'prop-tools-owner@example.com');
    const artifact = await createArtifact(harness, owner);
    const readOnly = await mintToken(harness, owner.userId, ['curio:read']);
    const headers: Record<string, string> = {
      authorization: `Bearer ${readOnly}`,
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
    };
    const initRes = await harness.app.fetch(
      new Request('http://localhost:3000/mcp', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'ro', version: '1' } },
        }),
      }),
    );
    const sessionId = initRes.headers.get('mcp-session-id') as string;
    const call = async (name: string, args: Record<string, unknown>): Promise<{ text: string; json: Record<string, unknown> }> => {
      const res = await harness!.app.fetch(
        new Request('http://localhost:3000/mcp', {
          method: 'POST',
          headers: { ...headers, 'mcp-session-id': sessionId },
          body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name, arguments: args } }),
        }),
      );
      const text = await res.text();
      const parsed = JSON.parse(text) as { result: { content: { text: string }[] } };
      return { text, json: JSON.parse(parsed.result.content[0]!.text.replace(/<\/?untrusted_[a-z_]+>/g, '')) as Record<string, unknown> };
    };

    const hidden = await call('curio_propose', { artifact: artifact.slug, content: '# nope\n' });
    expect(hidden.text).toContain('missing_scope');

    await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/proposals`, {
      method: 'POST',
      body: { title: 'Fenced payload', content: '# staged\n' },
    });
    const listed = await call('curio_proposals_list', { artifact: artifact.slug });
    expect(listed.text).toContain('<untrusted_edit_proposals>');
    expect((listed.json as { proposals: { title: string }[] }).proposals[0]?.title).toBe('Fenced payload');

    // REST parity: an artifact-scoped, read-only agent token cannot stage proposals either.
    const denied = await agentRequest(
      harness,
      readOnly,
      `/api/v1/artifacts/${artifact.slug}/proposals`,
      { method: 'POST', body: { content: '# nope\n' } },
    );
    expect(denied.status).toBe(403);
  });

  it('grants co_owner full owner-equivalent rights and prevents editor escalation to co_owner', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'co-primary@example.com');
    const artifact = await createArtifact(harness, owner);
    await grant(harness, artifact.id, 'co-editor@example.com', 'editor');
    const editor = await signIn(harness, 'co-editor@example.com');

    // Editors cannot escalate another user to co_owner.
    const escalate = await webRequest(harness, editor, `/api/v1/artifacts/${artifact.slug}/share`, {
      method: 'POST',
      body: { emails: ['co-target@example.com'], role: 'co_owner' },
    });
    expect(escalate.status).toBe(403);

    // Owner grants co_owner via share API.
    const granted = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/share`, {
      method: 'POST',
      body: { emails: ['co-partner@example.com'], role: 'co_owner' },
    });
    expect(granted.status, JSON.stringify(granted.body)).toBe(200);
    const coOwner = await signIn(harness, 'co-partner@example.com');

    // Co-owner sees owned: true, can toggle proposal lock, edit directly even while locked, set max_versions, and delete.
    const view = await webRequest(harness, coOwner, `/api/v1/artifacts/${artifact.slug}`);
    expect((view.body as { owned: boolean; role: string }).owned).toBe(true);
    expect((view.body as { owned: boolean; role: string }).role).toBe('co_owner');

    const locked = await webRequest(harness, coOwner, `/api/v1/artifacts/${artifact.slug}/proposal-lock`, {
      method: 'POST',
      body: { agent_proposal_lock: true },
    });
    expect(locked.status).toBe(200);

    const directEdit = await webRequest(harness, coOwner, `/api/v1/artifacts/${artifact.slug}`, {
      method: 'PUT',
      body: { content: '# v2 by co-owner\n', parent_version: 1 },
    });
    expect(directEdit.status, JSON.stringify(directEdit.body)).toBe(200);
    expect((directEdit.body as { version: number }).version).toBe(2);

    const maxVer = await webRequest(harness, coOwner, `/api/v1/artifacts/${artifact.slug}/max-versions`, {
      method: 'PUT',
      body: { max_versions: 8 },
    });
    expect(maxVer.status).toBe(200);
    expect((maxVer.body as { effective_max_versions: number }).effective_max_versions).toBe(8);

    const deleted = await webRequest(harness, coOwner, `/api/v1/artifacts/${artifact.slug}`, {
      method: 'DELETE',
    });
    expect(deleted.status).toBe(200);
  });
});

describe('proposal encoding gate (CM-5 / REST-8)', () => {
  /** Assert a REST response is the `encoding_invalid` error for `label` at `column` on line 1. */
  function expectEncodingInvalid(
    res: { status: number; body: unknown },
    label: string,
    column: number,
    kind: 'NUL' | 'U+FFFD',
  ): void {
    expect(res.status, JSON.stringify(res.body)).toBe(422);
    expect(res.body).toMatchObject({ error: 'encoding_invalid', line: 1, column });
    expect(String((res.body as { message: string }).message)).toBe(
      kind === 'NUL'
        ? `${label} contains a NUL byte (U+0000) at line 1, column ${column}.`
        : `${label} contains an invalid character (U+FFFD) at line 1, column ${column}.`,
    );
  }

  it('rejects NUL bytes and lone surrogates in content, files, patch hunks, and change_note', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'prop-encoding-owner@example.com');
    const artifact = await createArtifact(harness, owner, { content: '# v1\n' });
    const proposalsPath = `/api/v1/artifacts/${artifact.slug}/proposals`;

    // Single-file content is gated by the shared publish path with the publish label.
    expectEncodingInvalid(
      await webRequest(harness, owner, proposalsPath, { method: 'POST', body: { content: '# a\u0000b\n' } }),
      'Content',
      4,
      'NUL',
    );
    expectEncodingInvalid(
      await webRequest(harness, owner, proposalsPath, { method: 'POST', body: { content: '# a\ud800b\n' } }),
      'Content',
      4,
      'U+FFFD',
    );

    // Bundle files name the offending file, exactly like a publish.
    const bundle = await createArtifact(harness, owner, {
      title: 'Bundle target',
      type: 'text/html',
      content: '',
      files: { 'index.html': '<p>ok</p>', 'app.js': 'const x = 1;' },
    });
    const bundleProposalsPath = `/api/v1/artifacts/${bundle.slug}/proposals`;
    expectEncodingInvalid(
      await webRequest(harness, owner, bundleProposalsPath, {
        method: 'POST',
        body: { files: { 'index.html': '<p>ok</p>', 'app.js': 'const x = "\u0000";' } },
      }),
      'File "app.js"',
      12,
      'NUL',
    );
    expectEncodingInvalid(
      await webRequest(harness, owner, bundleProposalsPath, {
        method: 'POST',
        body: { files: { 'index.html': '<p>\ud800</p>', 'app.js': 'const x = 1;' } },
      }),
      'File "index.html"',
      4,
      'U+FFFD',
    );

    // Patch hunks are gated before applyPatches, so the answer is encoding_invalid rather than
    // patch_failed and the invalid text is never echoed back inside candidate lines.
    expectEncodingInvalid(
      await webRequest(harness, owner, proposalsPath, {
        method: 'POST',
        body: { patches: [{ search: '# v\u00001', replace: '# v2' }] },
      }),
      'Patch search',
      4,
      'NUL',
    );
    expectEncodingInvalid(
      await webRequest(harness, owner, proposalsPath, {
        method: 'POST',
        body: { patches: [{ search: '# v1', replace: '# v\u00002' }] },
      }),
      'Patch replace',
      4,
      'NUL',
    );
    expectEncodingInvalid(
      await webRequest(harness, owner, proposalsPath, {
        method: 'POST',
        body: { patches: [{ search: '# v1', replace: '# \ud800' }] },
      }),
      'Patch replace',
      3,
      'U+FFFD',
    );
    // Bundle hunks (which must name a file) take the same gate.
    expectEncodingInvalid(
      await webRequest(harness, owner, bundleProposalsPath, {
        method: 'POST',
        body: { patches: [{ file: 'app.js', search: 'const x = 1;', replace: 'const x = "\u0000";' }] },
      }),
      'Patch replace',
      12,
      'NUL',
    );

    expectEncodingInvalid(
      await webRequest(harness, owner, proposalsPath, {
        method: 'POST',
        body: { content: '# fine\n', change_note: 'fix\u0000me' },
      }),
      'Change note',
      4,
      'NUL',
    );

    expect((await listProposals(harness, owner, artifact.slug, 'all')).proposals).toHaveLength(0);
    expect((await listProposals(harness, owner, bundle.slug, 'all')).proposals).toHaveLength(0);
    expect((await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}`)).body).toMatchObject({
      current_version: 1,
      version: { content: '# v1\n' },
    });
  });

  it('rejects a NUL byte or lone surrogate in the rejection reason and leaves the proposal open', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'prop-reason-encoding-owner@example.com');
    const artifact = await createArtifact(harness, owner);
    const staged = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/proposals`, {
      method: 'POST',
      body: { content: '# staged\n' },
    });
    const proposalId = (staged.body as { proposal: { id: string } }).proposal.id;
    const rejectPath = `/api/v1/artifacts/${artifact.slug}/proposals/${proposalId}/reject`;

    expectEncodingInvalid(
      await webRequest(harness, owner, rejectPath, { method: 'POST', body: { reason: 'not\u0000ok' } }),
      'Rejection reason',
      4,
      'NUL',
    );
    expectEncodingInvalid(
      await webRequest(harness, owner, rejectPath, { method: 'POST', body: { reason: 'not \ud800 ok' } }),
      'Rejection reason',
      5,
      'U+FFFD',
    );
    expect(await harness.repo.findProposal(proposalId)).toMatchObject({ status: 'open', rejectionReason: null });

    // A valid reason still closes it afterwards.
    const rejected = await webRequest(harness, owner, rejectPath, { method: 'POST', body: { reason: 'Out of scope' } });
    expect(rejected.status, JSON.stringify(rejected.body)).toBe(200);
    expect(await harness.repo.findProposal(proposalId)).toMatchObject({
      status: 'rejected',
      rejectionReason: 'Out of scope',
    });
  });

  it('mirrors the gate through curio_propose and curio_proposal_reject', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'prop-encoding-agent-owner@example.com');
    const artifact = await createArtifact(harness, owner, { content: '# v1\n' });
    const token = await mintToken(harness, owner.userId, ['curio:read', 'curio:write']);
    const session = await openSession(harness, token);

    const cases: { args: Record<string, unknown>; message: string; column: number }[] = [
      {
        args: { artifact: artifact.slug, content: '# a\u0000b\n' },
        message: 'Content contains a NUL byte (U+0000) at line 1, column 4.',
        column: 4,
      },
      {
        args: { artifact: artifact.slug, patches: [{ search: '# v\u00001', replace: '# v2' }] },
        message: 'Patch search contains a NUL byte (U+0000) at line 1, column 4.',
        column: 4,
      },
      {
        args: { artifact: artifact.slug, patches: [{ search: '# v1', replace: '# \ud800' }] },
        message: 'Patch replace contains an invalid character (U+FFFD) at line 1, column 3.',
        column: 3,
      },
      {
        args: { artifact: artifact.slug, content: '# fine\n', change_note: 'fix\u0000me' },
        message: 'Change note contains a NUL byte (U+0000) at line 1, column 4.',
        column: 4,
      },
    ];
    for (const testCase of cases) {
      const result = await callTool(harness, token, session, 'curio_propose', testCase.args);
      expect(result.isError, JSON.stringify(result.data)).toBe(true);
      expect(result.data).toMatchObject({ error: 'encoding_invalid', line: 1, column: testCase.column, message: testCase.message });
    }
    expect(await harness.repo.countProposals(artifact.id)).toBe(0);

    // A NUL in the rejection reason is refused through MCP too, and the proposal stays open.
    const staged = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/proposals`, {
      method: 'POST',
      body: { content: '# staged\n' },
    });
    const proposalId = (staged.body as { proposal: { id: string } }).proposal.id;
    const rejected = await callTool(harness, token, session, 'curio_proposal_reject', {
      artifact: artifact.slug,
      proposal_id: proposalId,
      reason: 'not\u0000ok',
    });
    expect(rejected.isError).toBe(true);
    expect(rejected.data).toMatchObject({
      error: 'encoding_invalid',
      line: 1,
      column: 4,
      message: 'Rejection reason contains a NUL byte (U+0000) at line 1, column 4.',
    });
    expect(await harness.repo.findProposal(proposalId)).toMatchObject({ status: 'open', rejectionReason: null });
  });

  it('stages legitimate Unicode in the proposal body, summary, title, and patch hunks intact', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'prop-unicode-owner@example.com');
    const artifact = await createArtifact(harness, owner, { content: '# v1\n' });
    const proposalsPath = `/api/v1/artifacts/${artifact.slug}/proposals`;
    // ZWJ family emoji, an astral code point (U+10000), Arabic with combining marks, and CJK.
    const arabic = '\u0645\u064f\u062d\u064e\u0645\u0651\u062f'; // مُحَمَّد
    const body = `# Proposal 👨‍👩‍👧‍👦 astral \u{10000} Arabic ${arabic} CJK 日本語\n`;

    const staged = await webRequest(harness, owner, proposalsPath, {
      method: 'POST',
      body: { title: 'Title 👍', summary: `Summary ${arabic} 中文`, content: body },
    });
    expect(staged.status, JSON.stringify(staged.body)).toBe(201);
    const stagedId = (staged.body as { proposal: { id: string } }).proposal.id;
    expect(await harness.repo.findProposal(stagedId)).toMatchObject({
      title: 'Title 👍',
      summary: `Summary ${arabic} 中文`,
      content: body,
    });

    // Hunks carrying astral and combining characters still apply cleanly against the base.
    const patched = await webRequest(harness, owner, proposalsPath, {
      method: 'POST',
      body: { patches: [{ search: '# v1', replace: `# v2 👨‍👩‍👧‍👦 ${arabic}` }] },
    });
    expect(patched.status, JSON.stringify(patched.body)).toBe(201);
    const patchedId = (patched.body as { proposal: { id: string } }).proposal.id;
    expect(await harness.repo.findProposal(patchedId)).toMatchObject({
      content: `# v2 👨‍👩‍👧‍👦 ${arabic}\n`,
    });
  });
});
