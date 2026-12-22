/**
 * M24 — staged edit proposals, `agent_proposal_lock`, and `curio_propose`.
 *
 * The milestone's acceptance list: a contributor cannot PUT/PATCH directly (403) but can
 * stage a proposal that an editor merges into v2; with `agent_proposal_lock=true` an agent
 * `curio_patch` creates a proposal instead of mutating v1, and approving it in the UI commits
 * v2; a proposal containing an AWS key is rejected with 422 by the secret scanner.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHarness, jsonRequest, type Harness } from './helpers.js';
import { agentRequest, createArtifact, grant, mintToken, signIn, webRequest, type Session } from './support.js';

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
    reapply: { eligible: boolean; reason: string | null };
  }[];
  current_version: number;
  can_review: boolean;
  can_propose: boolean;
  agent_proposal_lock: boolean;
}

async function listProposals(
  h: Harness,
  session: Session,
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
    expect((staged.body as { proposal_url: string }).proposal_url).toBe(
      `/a/${artifact.slug}?proposals=1&proposal=${proposalId}`,
    );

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
      result: { structuredContent: { status?: string; proposal_id?: string; proposal_url?: string; base_version?: number }; isError?: boolean };
    };
    expect(callBody.result.isError).toBeFalsy();
    expect(callBody.result.structuredContent.status).toBe('proposal_created');
    expect(callBody.result.structuredContent.base_version).toBe(1);
    expect(callBody.result.structuredContent.proposal_url).toBe(
      `${harness.config.baseUrl}/a/${artifact.slug}?proposals=1&proposal=${callBody.result.structuredContent.proposal_id}`,
    );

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
    const routedHumanEdit = lockedHumanEdit.body as { status?: string; proposal_id?: string; proposal_url?: string };
    expect(routedHumanEdit.status).toBe('proposal_created');
    expect(routedHumanEdit.proposal_url).toBe(
      `${harness.config.baseUrl}/a/${artifact.slug}?proposals=1&proposal=${routedHumanEdit.proposal_id}`,
    );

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

describe('proposal lineage and reapply (REST)', () => {
  const HUNK = { search: '# v1', replace: '# v1 patched' };

  async function publish(h: Harness, session: Session, slug: string, parent: number, content: string): Promise<void> {
    const res = await webRequest(h, session, `/api/v1/artifacts/${slug}`, { method: 'PUT', body: { content, parent_version: parent } });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
  }

  async function stagePatch(h: Harness, session: Session, slug: string, title = 'Rename'): Promise<string> {
    const res = await webRequest(h, session, `/api/v1/artifacts/${slug}/proposals`, { method: 'POST', body: { title, patches: [HUNK] } });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    return (res.body as { proposal: { id: string } }).proposal.id;
  }

  /** A proposal staged from whole content: it has no hunks and can never be reapplied. */
  async function stageContent(h: Harness, session: Session, slug: string, title = 'Whole file'): Promise<string> {
    const res = await webRequest(h, session, `/api/v1/artifacts/${slug}/proposals`, { method: 'POST', body: { title, content: '# v1 whole\n' } });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    return (res.body as { proposal: { id: string } }).proposal.id;
  }

  function reapply(h: Harness, session: Session, slug: string, proposalId: string, expected: number): Promise<Awaited<ReturnType<typeof webRequest>>> {
    return webRequest(h, session, `/api/v1/artifacts/${slug}/proposals/${proposalId}/reapply`, {
      method: 'POST',
      body: { expected_current_version: expected },
    });
  }

  async function proposalMetrics(h: Harness): Promise<Record<string, number>> {
    const res = await jsonRequest(h.app, '/metrics');
    const out: Record<string, number> = {};
    for (const line of res.text.split('\n')) {
      const match = line.match(/^curio_(proposals_\w+)_total (\d+)$/);
      if (match) out[match[1]!] = Number(match[2]);
    }
    return out;
  }

  it('keeps the ordered hunks and exposes safe eligibility, lineage and current version metadata', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'lineage-owner@example.com');
    const artifact = await createArtifact(harness, owner, { content: '# v1\n' });
    const patched = await stagePatch(harness, owner, artifact.slug);
    const plain = await stageContent(harness, owner, artifact.slug);

    expect(await harness.repo.findProposal(patched)).toMatchObject({ patches: [HUNK], predecessorId: null, linkKind: null });
    expect(await harness.repo.findProposal(plain)).toMatchObject({ patches: null, predecessorId: null, linkKind: null });

    const listed = await listProposals(harness, owner, artifact.slug, 'all');
    const byId = new Map(listed.proposals.map((proposal) => [proposal.id, proposal]));
    expect(listed.current_version).toBe(1);
    expect(byId.get(patched)).toMatchObject({
      current_version: 1,
      stale: false,
      revises_proposal_id: null,
      link_kind: null,
      hunk_count: 1,
      reapply: { eligible: false, reason: 'not_stale' },
    });
    expect(byId.get(plain)).toMatchObject({ hunk_count: null, reapply: { eligible: false, reason: 'no_patches' } });

    // A patch proposal becomes eligible once the artifact moves past its base version.
    await publish(harness, owner, artifact.slug, 1, '# v1\n\nmore\n');
    const moved = await listProposals(harness, owner, artifact.slug);
    expect(moved.proposals.find((proposal) => proposal.id === patched)).toMatchObject({
      stale: true,
      reapply: { eligible: true, reason: null },
    });
    const audit = await harness.repo.listAudit({ artifactId: artifact.id, action: 'proposal.created' });
    expect(audit.map((entry) => entry.details?.hunks).sort()).toEqual([0, 1]);
  });

  it('reapplies a stale patch proposal onto the current version and leaves the original untouched', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'reapply-owner@example.com');
    const artifact = await createArtifact(harness, owner, { content: '# v1\n' });
    const original = await stagePatch(harness, owner, artifact.slug);
    await publish(harness, owner, artifact.slug, 1, '# v1\n\nadded meanwhile\n');

    const res = await reapply(harness, owner, artifact.slug, original, 2);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const body = res.body as { proposal: Record<string, unknown>; reapplied_from: string; version: number; applied_hunks: number };
    expect(body).toMatchObject({ reapplied_from: original, version: 2, applied_hunks: 1 });
    expect(body.proposal).toMatchObject({
      status: 'open',
      base_version: 2,
      current_version: 2,
      stale: false,
      revises_proposal_id: original,
      link_kind: 'reapply',
      hunk_count: 1,
      title: 'Rename (reapplied to v2)',
      reapply: { eligible: false, reason: 'not_stale' },
      successors: [],
    });
    const reapplied = await harness.repo.findProposal(body.proposal.id as string);
    expect(reapplied).toMatchObject({
      content: '# v1 patched\n\nadded meanwhile\n',
      patches: [HUNK],
      predecessorId: original,
      linkKind: 'reapply',
      authorId: owner.userId,
      baseVersion: 2,
    });

    // The original is immutable and still open; nothing was merged.
    expect(await harness.repo.findProposal(original)).toMatchObject({
      status: 'open',
      baseVersion: 1,
      content: '# v1 patched\n',
      resolvedAt: null,
      mergedVersion: null,
    });
    expect((await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}`)).body).toMatchObject({
      current_version: 2,
      version: { content: '# v1\n\nadded meanwhile\n' },
    });
    const diff = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/proposals/${original}/diff`);
    expect((diff.body as { proposal: { successors: unknown[] } }).proposal.successors).toEqual([
      { id: reapplied!.id, link_kind: 'reapply', status: 'open', base_version: 2 },
    ]);
    const audit = await harness.repo.listAudit({ artifactId: artifact.id, action: 'proposal.reapplied' });
    expect(audit).toHaveLength(1);
    expect(audit[0]?.details).toMatchObject({
      proposal_id: reapplied!.id,
      reapplied_from: original,
      source_status: 'open',
      base_version: 2,
      hunks: 1,
    });
    expect(JSON.stringify(audit)).not.toContain('# v1 patched');
  });

  it('reports the first hunk that no longer matches by index and writes nothing', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'reapply-mismatch-owner@example.com');
    const artifact = await createArtifact(harness, owner, { content: '# v1\nbody\n' });
    const original = await stagePatch(harness, owner, artifact.slug);
    await publish(harness, owner, artifact.slug, 1, '# renamed\nbody\n');

    const res = await reapply(harness, owner, artifact.slug, original, 2);
    expect(res.status).toBe(422);
    expect(res.body).toMatchObject({
      error: 'patch_failed',
      proposal_id: original,
      current_version: 2,
      index: 0,
      reason: 'not_found',
    });
    expect((res.body as { message: string }).message).toContain('Hunk 0 of "Rename"');
    expect((res.body as { candidates: { line: number }[] }).candidates[0]?.line).toBe(1);
    expect(await harness.repo.countProposals(artifact.id)).toBe(1);
    expect(await harness.repo.listAudit({ artifactId: artifact.id, action: 'proposal.reapplied' })).toEqual([]);
  });

  it('accepts only stale-open or superseded patch sources on the same artifact', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'reapply-gate-owner@example.com');
    const artifact = await createArtifact(harness, owner, { content: '# v1\n' });
    const other = await createArtifact(harness, owner, { title: 'Other doc', content: '# v1\n' });
    const content = await stageContent(harness, owner, artifact.slug);
    const fresh = await stagePatch(harness, owner, artifact.slug, 'Fresh');

    expect(await reapply(harness, owner, artifact.slug, content, 1)).toMatchObject({
      status: 422,
      body: { error: 'reapply_unsupported', proposal_id: content },
    });
    expect(await reapply(harness, owner, artifact.slug, fresh, 1)).toMatchObject({
      status: 409,
      body: { error: 'reapply_not_stale', current_version: 1 },
    });
    // A proposal id that belongs to another artifact is simply not found.
    expect((await reapply(harness, owner, artifact.slug, await stagePatch(harness, owner, other.slug), 1)).status).toBe(404);

    // Rejected and merged originals are ineligible, by name.
    const rejected = await stagePatch(harness, owner, artifact.slug, 'Doomed');
    expect((await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/proposals/${rejected}/reject`, { method: 'POST', body: {} })).status).toBe(200);
    expect(await reapply(harness, owner, artifact.slug, rejected, 1)).toMatchObject({
      status: 409,
      body: { error: 'reapply_ineligible', status: 'rejected' },
    });
    const merged = await stagePatch(harness, owner, artifact.slug, 'Winner');
    expect((await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/proposals/${merged}/merge`, { method: 'POST', body: {} })).status).toBe(200);
    expect(await reapply(harness, owner, artifact.slug, merged, 2)).toMatchObject({
      status: 409,
      body: { error: 'reapply_ineligible', status: 'merged' },
    });
    expect(await harness.repo.countProposals(artifact.id)).toBe(4);
    // Unknown or missing expectation is a validation error, never an implicit "current".
    expect((await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/proposals/${fresh}/reapply`, { method: 'POST', body: {} })).status).toBe(400);
  });

  it('guards the target version: a stale expectation and a lost race both answer 409 version_conflict', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'reapply-race-owner@example.com');
    const artifact = await createArtifact(harness, owner, { content: '# v1\n' });
    const original = await stagePatch(harness, owner, artifact.slug);
    await publish(harness, owner, artifact.slug, 1, '# v1\n\nv2\n');

    const stale = await reapply(harness, owner, artifact.slug, original, 1);
    expect(stale.status).toBe(409);
    expect(stale.body).toMatchObject({ error: 'version_conflict', current_version: 2, parent_version: 1 });
    expect((stale.body as { diff: string }).diff).toContain('+v2');
    expect(await harness.repo.countProposals(artifact.id)).toBe(1);

    // The caller read v2 correctly, but a publish lands between the hunks being applied and the
    // reapplication transaction starting: the locked compare-and-insert reads the live version
    // again and refuses.
    const h: Harness = harness;
    const transaction = h.repo.transaction.bind(h.repo);
    const spy = vi.spyOn(h.repo, 'transaction').mockImplementationOnce(async (fn, options) => {
      await publish(h, owner, artifact.slug, 2, '# v1\n\nv2\n\nv3\n');
      return transaction(fn, options);
    });
    const raced = await reapply(harness, owner, artifact.slug, original, 2);
    spy.mockRestore();
    expect(raced.status).toBe(409);
    expect(raced.body).toMatchObject({ error: 'version_conflict', current_version: 3, parent_version: 2 });
    expect(await harness.repo.countProposals(artifact.id)).toBe(1);

    // Re-reading and retrying against the version that won succeeds.
    const retry = await reapply(harness, owner, artifact.slug, original, 3);
    expect(retry.status, JSON.stringify(retry.body)).toBe(201);
    expect((retry.body as { proposal: { base_version: number } }).proposal.base_version).toBe(3);
  });

  it('isolates reapply by role, agent scope and public state', async () => {
    harness = await createHarness({ env: { POLICY_PUBLIC_LINKS: 'true' } });
    const owner = await signIn(harness, 'reapply-isolation-owner@example.com');
    const artifact = await createArtifact(harness, owner, { content: '# v1\n' });
    await grant(harness, artifact.id, 'reapply-viewer@example.com', 'viewer');
    const viewer = await signIn(harness, 'reapply-viewer@example.com');
    const outsider = await signIn(harness, 'reapply-outsider@example.com');
    const original = await stagePatch(harness, owner, artifact.slug);
    await publish(harness, owner, artifact.slug, 1, '# v1\n\nv2\n');

    expect((await reapply(harness, viewer, artifact.slug, original, 2)).status).toBe(403);
    expect((await reapply(harness, outsider, artifact.slug, original, 2)).body).toEqual({
      error: 'access_denied',
      message: 'You do not have access to this artifact.',
    });
    const readOnly = await mintToken(harness, owner.userId, ['curio:read']);
    const denied = await agentRequest(harness, readOnly, `/api/v1/artifacts/${artifact.slug}/proposals/${original}/reapply`, {
      method: 'POST',
      body: { expected_current_version: 2 },
    });
    expect(denied.status).toBe(403);
    expect(denied.body).toMatchObject({ error: 'missing_scope', required_scope: 'curio:write' });
    const writer = await mintToken(harness, owner.userId, ['curio:read', 'curio:write']);
    const allowed = await agentRequest(harness, writer, `/api/v1/artifacts/${artifact.slug}/proposals/${original}/reapply`, {
      method: 'POST',
      body: { expected_current_version: 2 },
    });
    expect(allowed.status, JSON.stringify(allowed.body)).toBe(201);
    expect(await harness.repo.listAudit({ artifactId: artifact.id, action: 'proposal.reapplied' })).toMatchObject([
      { actorType: 'agent', actorId: owner.userId },
    ]);

    // Proposals are disabled while a public link is on, reapply included.
    expect((await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/public`, { method: 'POST', body: { public: true } })).status).toBe(200);
    const locked = await reapply(harness, owner, artifact.slug, original, 2);
    expect(locked.status).toBe(400);
    expect((locked.body as { error: string }).error).toBe('invalid_request');
  });

  it('counts distinct superseded proposals reapplied once, ignoring retries and stale-open sources', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'reapply-metric-owner@example.com');
    const artifact = await createArtifact(harness, owner, { content: '# v1\n' });
    const first = await stagePatch(harness, owner, artifact.slug, 'First');
    const second = await stagePatch(harness, owner, artifact.slug, 'Second');
    // Merging the first publishes v2 and supersedes the second.
    expect((await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/proposals/${first}/merge`, { method: 'POST', body: {} })).status).toBe(200);
    expect(await harness.repo.findProposal(second)).toMatchObject({ status: 'superseded' });
    expect((await listProposals(harness, owner, artifact.slug, 'all')).proposals.find((proposal) => proposal.id === second)?.reapply).toEqual({
      eligible: true,
      reason: null,
    });
    // The merged winner is not a candidate; the superseded one is.
    expect((await listProposals(harness, owner, artifact.slug, 'all')).proposals.find((proposal) => proposal.id === first)?.reapply).toEqual({
      eligible: false,
      reason: 'merged',
    });

    const once = await reapply(harness, owner, artifact.slug, second, 2);
    expect(once.status, JSON.stringify(once.body)).toBe(201);
    expect(await proposalMetrics(harness)).toEqual({ proposals_reapplied: 1 });
    expect((await jsonRequest(harness.app, '/metrics')).text).toContain(
      '# HELP curio_proposals_reapplied_total ',
    );
    expect(await harness.repo.listProposalCheckOutcomes(artifact.id)).toEqual([
      { artifactId: artifact.id, proposalId: second, kind: 'reapplied', resolvedAt: expect.any(Number), successorId: (once.body as { proposal: { id: string } }).proposal.id },
    ]);
    // A retry against the same original creates another proposal but never counts twice.
    const retry = await reapply(harness, owner, artifact.slug, second, 2);
    expect(retry.status).toBe(201);
    expect(await proposalMetrics(harness)).toEqual({ proposals_reapplied: 1 });

    // A stale-but-open original is reapplied too, but is not part of the superseded count.
    await publish(harness, owner, artifact.slug, 2, '# v1 patched\n\nv3\n');
    const stale = (once.body as { proposal: { id: string } }).proposal.id;
    expect((await reapply(harness, owner, artifact.slug, stale, 3)).status).toBe(201);
    expect(await proposalMetrics(harness)).toEqual({ proposals_reapplied: 1 });
  });

  it('links a revision to a visible predecessor on the same artifact without touching it', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'revision-link-owner@example.com');
    const artifact = await createArtifact(harness, owner, { content: '# v1\n' });
    const other = await createArtifact(harness, owner, { title: 'Other doc', content: '# v1\n' });
    const predecessor = await stagePatch(harness, owner, artifact.slug);

    const cross = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/proposals`, {
      method: 'POST',
      body: { title: 'Wrong artifact', revises_proposal_id: await stagePatch(harness, owner, other.slug), content: '# nope\n' },
    });
    expect(cross.status).toBe(404);
    expect(await harness.repo.countProposals(artifact.id)).toBe(1);

    const revision = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/proposals`, {
      method: 'POST',
      body: { title: 'Better', revises_proposal_id: predecessor, patches: [{ search: '# v1', replace: '# v1 much better' }] },
    });
    expect(revision.status, JSON.stringify(revision.body)).toBe(201);
    expect((revision.body as { proposal: Record<string, unknown> }).proposal).toMatchObject({
      revises_proposal_id: predecessor,
      link_kind: 'revision',
      hunk_count: 1,
    });
    expect(await harness.repo.findProposal(predecessor)).toMatchObject({ status: 'open', predecessorId: null, linkKind: null });
    expect((await harness.repo.listAudit({ artifactId: artifact.id, action: 'proposal.created' }))[0]?.details).toMatchObject({
      revises: predecessor,
      hunks: 1,
    });
  });
});
