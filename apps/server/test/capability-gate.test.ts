/**
 * Regression suite for PHASE-1-VALIDATION items 6 and 7.
 *
 * 6. HL-2 executors must not swap the shared confirmation gate (TOCTOU).
 * 7. Adding a privileged capability (`storage`, `ai.complete`, `connectors` — RT-5) to a shared
 *    artifact needs a human confirmation, and approval commits the queued version.
 */

import { afterEach, describe, expect, it } from 'vitest';
import { createHarness, type Harness } from './helpers.js';
import { describePendingPrivilegeChange, pendingPrivilegeChange } from '../src/services/confirmations.js';
import { agentRequest, createArtifact, grant, mintToken, signIn, webRequest } from './support.js';

/** The shared `connectorToolRefSchema` allows 200 characters; a valid expansion must survive intact. */
const LONG_CONNECTOR_TOOL = `${'a'.repeat(60)}/${'b'.repeat(139)}`;

let harness: Harness | undefined;
afterEach(async () => {
  if (harness) await harness.close();
  harness = undefined;
});

interface PendingBody {
  pending_confirmation?: boolean;
  confirmation_id?: string;
  confirmation_url?: string;
  code?: string;
  version: number;
  capabilities: string[];
}

describe('RT-5 privileged capability confirmation (HL-2)', () => {
  // `storage` is a privileged capability (RT-5) and needs operator policy to be enabled.
  const privileged = { env: { CAP_STORAGE: 'true' } };

  it('queues an agent capability addition on a shared artifact and applies it on approval', async () => {
    harness = await createHarness(privileged);
    const owner = await signIn(harness, 'rt5-owner@example.com');
    const artifact = await createArtifact(harness, owner);
    await grant(harness, artifact.id, 'teammate@example.com', 'viewer');
    const token = await mintToken(harness, owner.userId, ['curio:read', 'curio:write']);

    const res = await agentRequest(harness, token, `/api/v1/artifacts/${artifact.slug}`, {
      method: 'PUT',
      body: { capabilities: ['storage'], parent_version: 1 },
    });
    expect(res.status).toBe(200);
    const body = res.body as PendingBody;
    expect(body.pending_confirmation).toBe(true);
    expect(body.confirmation_url).toContain('/confirm/');
    // Nothing was written yet.
    expect(body.version).toBe(1);
    expect(body.capabilities).toEqual([]);
    const before = await harness.repo.findArtifactBySlug(artifact.slug);
    expect(before?.currentVersion).toBe(1);
    expect(before?.capabilities).toEqual([]);
    const pending = await harness.repo.listPendingActionsForUser(owner.userId);
    expect(pending).toHaveLength(1);
    expect(pending[0]?.kind).toBe('capability');

    const approved = await webRequest(harness, owner, `/api/v1/confirmations/${body.confirmation_id}/approve`, {
      method: 'POST',
    });
    expect(approved.status).toBe(200);
    const after = await harness.repo.findArtifactBySlug(artifact.slug);
    expect(after?.currentVersion).toBe(2);
    expect(after?.capabilities).toEqual(['storage']);
    const version = await harness.repo.findVersion(artifact.id, 2);
    expect(version?.capabilities).toEqual(['storage']);
    expect(version?.content).toBe('# v1\n');

    // The approval is audited as a human decision, and the queued write as an agent one.
    const actions = (await harness.repo.listAudit({ artifactId: artifact.id })).map((entry) => entry.action);
    expect(actions).toContain('confirmation.requested');
    expect(actions).toContain('confirmation.approved');
    expect(actions).toContain('artifact.updated');
  });

  it('does not queue when nobody else can reach the artifact', async () => {
    harness = await createHarness(privileged);
    const owner = await signIn(harness, 'rt5-unshared@example.com');
    const artifact = await createArtifact(harness, owner);
    const token = await mintToken(harness, owner.userId, ['curio:read', 'curio:write']);

    const res = await agentRequest(harness, token, `/api/v1/artifacts/${artifact.slug}`, {
      method: 'PUT',
      body: { capabilities: ['storage'], parent_version: 1 },
    });
    expect(res.status).toBe(200);
    expect((res.body as PendingBody).pending_confirmation).toBeUndefined();
    expect((res.body as PendingBody).version).toBe(2);
    expect((await harness.repo.findArtifactBySlug(artifact.slug))?.capabilities).toEqual(['storage']);
    expect(await harness.repo.listPendingActionsForUser(owner.userId)).toHaveLength(0);
  });

  it('does not queue a capability the artifact already declares', async () => {
    harness = await createHarness(privileged);
    const owner = await signIn(harness, 'rt5-existing@example.com');
    const artifact = await createArtifact(harness, owner, { capabilities: ['storage'] });
    await grant(harness, artifact.id, 'reader@example.com', 'viewer');
    const token = await mintToken(harness, owner.userId, ['curio:read', 'curio:write']);

    const res = await agentRequest(harness, token, `/api/v1/artifacts/${artifact.slug}`, {
      method: 'PUT',
      body: { capabilities: ['storage'], content: '# v2\n', parent_version: 1 },
    });
    expect(res.status).toBe(200);
    expect((res.body as PendingBody).pending_confirmation).toBeUndefined();
    expect((res.body as PendingBody).version).toBe(2);
    expect(await harness.repo.listPendingActionsForUser(owner.userId)).toHaveLength(0);
  });

  it('queues a capability added through curio_patch and applies it on approval', async () => {
    harness = await createHarness(privileged);
    const owner = await signIn(harness, 'rt5-patch@example.com');
    const artifact = await createArtifact(harness, owner);
    await grant(harness, artifact.id, 'reviewer@example.com', 'contributor');
    const token = await mintToken(harness, owner.userId, ['curio:read', 'curio:write']);

    const res = await agentRequest(harness, token, `/api/v1/artifacts/${artifact.slug}`, {
      method: 'PATCH',
      body: {
        parent_version: 1,
        capabilities: ['storage'],
        patches: [{ search: '# v1', replace: '# v2 patched' }],
      },
    });
    expect(res.status).toBe(200);
    const body = res.body as PendingBody;
    expect(body.pending_confirmation).toBe(true);
    expect(body.version).toBe(1);
    expect((await harness.repo.findArtifactBySlug(artifact.slug))?.currentVersion).toBe(1);

    const approved = await webRequest(harness, owner, `/api/v1/confirmations/${body.confirmation_id}/approve`, {
      method: 'POST',
    });
    expect(approved.status).toBe(200);
    const after = await harness.repo.findArtifactBySlug(artifact.slug);
    expect(after?.currentVersion).toBe(2);
    expect(after?.capabilities).toEqual(['storage']);
    expect((await harness.repo.findVersion(artifact.id, 2))?.content).toBe('# v2 patched\n');
  });

  it('still enforces the artifact role before queueing anything', async () => {
    harness = await createHarness(privileged);
    const owner = await signIn(harness, 'rt5-role-owner@example.com');
    const artifact = await createArtifact(harness, owner);
    await grant(harness, artifact.id, 'viewer-agent@example.com', 'viewer');
    const viewer = await signIn(harness, 'viewer-agent@example.com');
    const token = await mintToken(harness, viewer.userId, ['curio:read', 'curio:write']);

    const res = await agentRequest(harness, token, `/api/v1/artifacts/${artifact.slug}`, {
      method: 'PUT',
      body: { capabilities: ['storage'], parent_version: 1 },
    });
    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ error: 'access_denied' });
    expect(await harness.repo.listPendingActionsForUser(viewer.userId)).toHaveLength(0);
  });
});

describe('HL-2 confirmation privilege view', () => {
  it('shows the exact capability additions queued for owner approval, and nothing changes before it', async () => {
    harness = await createHarness({ env: { CAP_STORAGE: 'true' } });
    const owner = await signIn(harness, 'privilege-owner@example.com');
    const artifact = await createArtifact(harness, owner);
    await grant(harness, artifact.id, 'reader@example.com', 'viewer');
    const token = await mintToken(harness, owner.userId, ['curio:read', 'curio:write']);

    const queued = await agentRequest(harness, token, `/api/v1/artifacts/${artifact.slug}`, {
      method: 'PUT',
      body: { capabilities: ['storage'], parent_version: 1 },
    });
    expect(queued.status, JSON.stringify(queued.body)).toBe(200);
    const confirmationId = (queued.body as PendingBody).confirmation_id as string;

    const view = await webRequest(harness, owner, `/api/v1/confirmations/${confirmationId}`);
    expect(view.status, JSON.stringify(view.body)).toBe(200);
    expect(view.body).toMatchObject({
      privilege_changes: {
        kind: 'capability',
        changes_access: true,
        added_capabilities: ['storage'],
        added_connector_tools: [],
        added_connector_tools_known: true,
        declared_connector_tools: [],
        grants: [],
        truncated: false,
      },
    });
    // The view is descriptive: approval has not run and the artifact still has no capability.
    expect((await harness.repo.findArtifactBySlug(artifact.slug))?.capabilities).toEqual([]);
    expect((await harness.repo.findArtifactBySlug(artifact.slug))?.currentVersion).toBe(1);

    const approved = await webRequest(harness, owner, `/api/v1/confirmations/${confirmationId}/approve`, {
      method: 'POST',
    });
    expect(approved.status, JSON.stringify(approved.body)).toBe(200);
    expect(approved.body).toMatchObject({
      details: { privilege_changes: { added_capabilities: ['storage'], changes_access: true } },
    });
    expect((await harness.repo.findArtifactBySlug(artifact.slug))?.capabilities).toEqual(['storage']);
  });

  it('lists added connector tools and share grants from the queued payload', async () => {
    harness = await createHarness({ env: { POLICY_AGENT_SHARE_CONFIRMATION: 'all' } });
    const owner = await signIn(harness, 'privilege-tools@example.com');
    const artifact = await createArtifact(harness, owner);
    const now = Date.now();
    await harness.repo.insertPendingAction({
      id: crypto.randomUUID(),
      kind: 'capability',
      artifactId: artifact.id,
      payload: {
        summary: 'Add connector tool',
        added: ['connectors'],
        added_connector_tools: [LONG_CONNECTOR_TOOL],
        capabilities: ['connectors'],
        connector_tools: [LONG_CONNECTOR_TOOL],
      },
      code: 'ABC123',
      requestedBy: owner.userId,
      tokenId: null,
      expiresAt: now + 60_000,
      resolvedAt: null,
      resolvedBy: null,
      resolution: null,
    });
    const pending = (await harness.repo.listPendingActionsForUser(owner.userId))[0];
    const view = await webRequest(harness, owner, `/api/v1/confirmations/${pending?.id}`);
    expect(view.status, JSON.stringify(view.body)).toBe(200);
    expect(view.body).toMatchObject({
      privilege_changes: {
        changes_access: true,
        added_capabilities: ['connectors'],
        added_connector_tools: [LONG_CONNECTOR_TOOL],
        added_connector_tools_known: true,
        declared_connector_tools: [LONG_CONNECTOR_TOOL],
      },
    });

    const shareToken = await mintToken(harness, owner.userId, ['curio:read', 'curio:share']);
    const queuedShare = await agentRequest(harness, shareToken, `/api/v1/artifacts/${artifact.slug}/share`, {
      method: 'POST',
      body: { emails: ['new-reader@example.com'], groups: [], role: 'viewer' },
    });
    expect(queuedShare.status, JSON.stringify(queuedShare.body)).toBe(200);
    const shareId = (queuedShare.body as { pending: { id: string } }).pending.id;
    const shareView = await webRequest(harness, owner, `/api/v1/confirmations/${shareId}`);
    expect(shareView.status, JSON.stringify(shareView.body)).toBe(200);
    expect(shareView.body).toMatchObject({
      privilege_changes: {
        kind: 'share',
        changes_access: true,
        added_capabilities: [],
        added_connector_tools: [],
        grants: [{ principal: 'new-reader@example.com', principal_kind: 'email', role: 'viewer' }],
      },
    });
    expect(await harness.repo.findGrant(artifact.id, 'new-reader@example.com')).toBeUndefined();
  });

  it('queues only the new connector tool on a real approval, names it in the summary, and applies both on approval', async () => {
    harness = await createHarness({ env: { CAP_CONNECTORS: 'true' } });
    const owner = await signIn(harness, 'privilege-connector@example.com');
    const now = Date.now();
    await harness.repo.insertConnector({
      id: crypto.randomUUID(),
      name: 'github',
      url: 'http://127.0.0.1:1/mcp',
      authKind: 'none',
      authSecretRef: null,
      allowedTools: ['search_issues', 'comment_on_issue'],
      enabled: true,
      createdAt: now,
      updatedAt: now,
    });
    const artifact = await createArtifact(harness, owner, {
      content: '# v1\n',
      capabilities: ['connectors'],
      connector_tools: ['github/search_issues'],
    });
    await grant(harness, artifact.id, 'connector-reader@example.com', 'viewer');
    const token = await mintToken(harness, owner.userId, ['curio:read', 'curio:write']);

    const queued = await agentRequest(harness, token, `/api/v1/artifacts/${artifact.slug}`, {
      method: 'PUT',
      body: {
        content: '# v2\n',
        connector_tools: ['github/search_issues', 'github/comment_on_issue'],
        parent_version: 1,
      },
    });
    expect(queued.status, JSON.stringify(queued.body)).toBe(200);
    expect((queued.body as PendingBody).pending_confirmation).toBe(true);
    const pending = (await harness.repo.listPendingActionsForUser(owner.userId))[0];
    expect(pending?.payload.added_connector_tools).toEqual(['github/comment_on_issue']);
    const summary = String(pending?.payload.summary ?? '');
    expect(summary).toContain('github/comment_on_issue');
    expect(summary).not.toContain('github/search_issues');
    expect(summary.length).toBeLessThanOrEqual(200);

    const view = await webRequest(harness, owner, `/api/v1/confirmations/${pending?.id}`);
    expect(view.status, JSON.stringify(view.body)).toBe(200);
    expect(view.body).toMatchObject({
      privilege_changes: {
        added_connector_tools: ['github/comment_on_issue'],
        added_connector_tools_known: true,
        declared_connector_tools: ['github/search_issues', 'github/comment_on_issue'],
      },
    });
    // Nothing was written before approval.
    expect((await harness.repo.findArtifactBySlug(artifact.slug))?.connectorTools).toEqual(['github/search_issues']);

    const approved = await webRequest(harness, owner, `/api/v1/confirmations/${pending?.id}/approve`, {
      method: 'POST',
    });
    expect(approved.status, JSON.stringify(approved.body)).toBe(200);
    const after = await harness.repo.findArtifactBySlug(artifact.slug);
    expect(after?.currentVersion).toBe(2);
    expect(after?.connectorTools).toEqual(['github/search_issues', 'github/comment_on_issue']);
  });

  it('describes an older payload honestly and counts truncation across all grant lists', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'privilege-legacy@example.com');
    const artifact = await createArtifact(harness, owner);
    const now = Date.now();
    const legacy = crypto.randomUUID();
    await harness.repo.insertPendingAction({
      id: legacy,
      kind: 'capability',
      artifactId: artifact.id,
      payload: {
        summary: 'Older queued connector expansion',
        added: ['connectors'],
        capabilities: ['connectors'],
        connector_tools: [LONG_CONNECTOR_TOOL],
      },
      code: 'LEGACY',
      requestedBy: owner.userId,
      tokenId: null,
      expiresAt: now + 60_000,
      resolvedAt: null,
      resolvedBy: null,
      resolution: null,
    });
    const legacyView = await webRequest(harness, owner, `/api/v1/confirmations/${legacy}`);
    expect(legacyView.status, JSON.stringify(legacyView.body)).toBe(200);
    expect(legacyView.body).toMatchObject({
      privilege_changes: {
        changes_access: true,
        added_connector_tools: [],
        added_connector_tools_known: false,
        declared_connector_tools: [LONG_CONNECTOR_TOOL],
      },
    });

    const share = crypto.randomUUID();
    const emails = Array.from({ length: 51 }, (_, index) => `reader-${index}@example.com`);
    await harness.repo.insertPendingAction({
      id: share,
      kind: 'share',
      artifactId: artifact.id,
      payload: { summary: 'Large share', emails, groups: [], role: 'viewer' },
      code: 'LARGE1',
      requestedBy: owner.userId,
      tokenId: null,
      expiresAt: now + 60_000,
      resolvedAt: null,
      resolvedBy: null,
      resolution: null,
    });
    const shareView = await webRequest(harness, owner, `/api/v1/confirmations/${share}`);
    expect(shareView.status, JSON.stringify(shareView.body)).toBe(200);
    expect((shareView.body as { privilege_changes: { grants: unknown[]; truncated: boolean } }).privilege_changes.grants).toHaveLength(50);
    expect((shareView.body as { privilege_changes: { truncated: boolean } }).privilege_changes.truncated).toBe(true);
  });

  it('keeps a 200-character connector tool in the privilege delta and inline details', () => {
    expect(LONG_CONNECTOR_TOOL).toHaveLength(200);
    const current = pendingPrivilegeChange('capability', {
      added: [],
      added_connector_tools: [LONG_CONNECTOR_TOOL],
      capabilities: ['connectors'],
      connector_tools: [LONG_CONNECTOR_TOOL],
    });
    expect(current.added_connector_tools).toEqual([LONG_CONNECTOR_TOOL]);
    expect(current.added_connector_tools_known).toBe(true);
    expect(current.changes_access).toBe(true);
    expect(describePendingPrivilegeChange(current)).toContain(LONG_CONNECTOR_TOOL);

    const legacy = pendingPrivilegeChange('capability', {
      added: ['connectors'],
      capabilities: ['connectors'],
      connector_tools: [LONG_CONNECTOR_TOOL],
    });
    expect(legacy.declared_connector_tools).toEqual([LONG_CONNECTOR_TOOL]);
    expect(legacy.added_connector_tools_known).toBe(false);
    expect(legacy.changes_access).toBe(true);
    expect(describePendingPrivilegeChange(legacy)).toContain(LONG_CONNECTOR_TOOL);
  });

  it('does not invent connector-tool additions when a restore re-adds a capability', async () => {
    harness = await createHarness({ env: { CAP_STORAGE: 'true' } });
    const owner = await signIn(harness, 'privilege-restore@example.com');
    const artifact = await createArtifact(harness, owner, { capabilities: ['storage'] });
    await grant(harness, artifact.id, 'restore-reader@example.com', 'viewer');
    const removed = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}`, {
      method: 'PUT',
      body: { content: '# v2\n', capabilities: [], parent_version: 1 },
    });
    expect(removed.status, JSON.stringify(removed.body)).toBe(200);
    const token = await mintToken(harness, owner.userId, ['curio:read', 'curio:write']);

    const restored = await agentRequest(harness, token, `/api/v1/artifacts/${artifact.slug}/restore`, {
      method: 'POST',
      body: { version: 1 },
    });
    expect(restored.status, JSON.stringify(restored.body)).toBe(200);
    expect((restored.body as PendingBody).pending_confirmation).toBe(true);
    const pending = (await harness.repo.listPendingActionsForUser(owner.userId))[0];
    expect(pending?.payload.added).toEqual(['storage']);
    expect(pending?.payload.added_connector_tools).toEqual([]);
    expect(String(pending?.payload.summary ?? '')).not.toContain('connector tool');
    expect((await harness.repo.findArtifactBySlug(artifact.slug))?.currentVersion).toBe(2);
  });
});

describe('HL-2 executors never swap the shared gate (TOCTOU)', () => {
  it('approves a share without calling sharing.setGate and keeps gating later agent calls', async () => {
    harness = await createHarness({ env: { POLICY_AGENT_SHARE_CONFIRMATION: 'all' } });
    const owner = await signIn(harness, 'toctou-owner@example.com');
    const artifact = await createArtifact(harness, owner);
    const token = await mintToken(harness, owner.userId, ['curio:read', 'curio:share']);

    const first = await agentRequest(harness, token, `/api/v1/artifacts/${artifact.slug}/share`, {
      method: 'POST',
      body: { emails: ['first@example.com'], role: 'viewer' },
    });
    const firstPending = (first.body as { pending: { id: string } }).pending.id;

    const sharing = harness.curio.deps.sharing;
    let gateSwaps = 0;
    const install = sharing.setGate.bind(sharing);
    sharing.setGate = (gate) => {
      gateSwaps += 1;
      install(gate);
    };

    const approved = await webRequest(harness, owner, `/api/v1/confirmations/${firstPending}/approve`, {
      method: 'POST',
    });
    expect(approved.status).toBe(200);
    expect(gateSwaps).toBe(0);
    expect((await harness.repo.findGrant(artifact.id, 'first@example.com'))?.status).toBe('pending');

    // The gate is still armed for the next agent call.
    const second = await agentRequest(harness, token, `/api/v1/artifacts/${artifact.slug}/share`, {
      method: 'POST',
      body: { emails: ['second@example.com'], role: 'editor' },
    });
    expect(second.status).toBe(200);
    expect((second.body as { results: { status: string }[] }).results[0]?.status).toBe('pending_confirmation');
    expect(await harness.repo.findGrant(artifact.id, 'second@example.com')).toBeUndefined();
  });

  it('applies two parallel approvals without letting a third agent call slip past', async () => {
    harness = await createHarness({ env: { POLICY_AGENT_SHARE_CONFIRMATION: 'all' } });
    const owner = await signIn(harness, 'toctou-parallel@example.com');
    const artifact = await createArtifact(harness, owner);
    const token = await mintToken(harness, owner.userId, ['curio:read', 'curio:share']);

    const pendingIds: string[] = [];
    for (const email of ['a@example.com', 'b@example.com']) {
      const res = await agentRequest(harness, token, `/api/v1/artifacts/${artifact.slug}/share`, {
        method: 'POST',
        body: { emails: [email], role: 'viewer' },
      });
      pendingIds.push((res.body as { pending: { id: string } }).pending.id);
    }

    // `afterEach` resets the module-level handle, so pin it for the closure below.
    const active = harness as Harness;
    const approvals = await Promise.all(
      pendingIds.map((id) =>
        webRequest(active, owner, `/api/v1/confirmations/${id}/approve`, { method: 'POST' }),
      ),
    );
    expect(approvals.map((res) => res.status)).toEqual([200, 200]);
    expect(await harness.repo.countGrants(artifact.id)).toBe(2);

    const third = await agentRequest(harness, token, `/api/v1/artifacts/${artifact.slug}/share`, {
      method: 'POST',
      body: { emails: ['c@example.com'], role: 'viewer' },
    });
    expect((third.body as { results: { status: string }[] }).results[0]?.status).toBe('pending_confirmation');
    expect(await harness.repo.findGrant(artifact.id, 'c@example.com')).toBeUndefined();
  });

  it('keeps gating public-link enablement after an approval', async () => {
    harness = await createHarness({ env: { POLICY_PUBLIC_LINKS: 'true' } });
    const owner = await signIn(harness, 'toctou-public@example.com');
    const artifact = await createArtifact(harness, owner);
    const token = await mintToken(harness, owner.userId, ['curio:read', 'curio:share']);

    const enable = await agentRequest(harness, token, `/api/v1/artifacts/${artifact.slug}/public`, {
      method: 'POST',
      body: { public: true },
    });
    const pendingId = (enable.body as { confirmation_id: string }).confirmation_id;
    const sharing = harness.curio.deps.sharing;
    let gateSwaps = 0;
    const install = sharing.setGate.bind(sharing);
    sharing.setGate = (gate) => {
      gateSwaps += 1;
      install(gate);
    };

    const approved = await webRequest(harness, owner, `/api/v1/confirmations/${pendingId}/approve`, {
      method: 'POST',
    });
    expect(approved.status).toBe(200);
    expect(gateSwaps).toBe(0);
    expect((await harness.repo.findArtifactBySlug(artifact.slug))?.public).toBe(true);

    // A later enablement still queues (nothing to execute, but the gate must answer).
    await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/public`, {
      method: 'POST',
      body: { public: false },
    });
    const again = await agentRequest(harness, token, `/api/v1/artifacts/${artifact.slug}/public`, {
      method: 'POST',
      body: { public: true },
    });
    expect((again.body as { pending_confirmation?: boolean }).pending_confirmation).toBe(true);
    expect((await harness.repo.findArtifactBySlug(artifact.slug))?.public).toBe(false);
  });
});
