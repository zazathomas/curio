/**
 * Optional 24-hour idempotency for sharing mutations (invite, revoke, public link).
 *
 * These suites call the services directly (route rollout comes later) and assert the retry
 * contract for sharing: one grant/revoke/toggle and one side-effect set per key, gated
 * requests queue exactly one HL-2 action (web or inline), and a replay can never bypass a
 * revoked role, a tightened policy or a human denial.
 */

import { afterEach, describe, expect, it } from 'vitest';
import type { Actor } from '../src/context.js';
import type { Elicitor } from '../src/services/confirmations.js';
import { idempotencyInputHash } from '../src/services/idempotency.js';
import { inviteRetryInput } from '../src/services/shareRetries.js';
import { createHarness, type Harness } from './helpers.js';
import { createArtifact, grant, signIn, webRequest, type Session } from './support.js';

let harness: Harness | undefined;
afterEach(async () => {
  if (harness) await harness.close();
  harness = undefined;
});

async function webActor(h: Harness, session: Session): Promise<Actor> {
  return {
    kind: 'human',
    userId: session.userId,
    email: session.email,
    user: (await h.repo.findUserById(session.userId)) ?? null,
    scopes: [],
    artifactScope: null,
    tokenId: null,
    tokenName: null,
    sessionId: null,
    clientSessionId: null,
    clientName: 'web',
    via: 'web',
    authSource: 'session',
    ip: null,
    userAgent: null,
  };
}

async function agentActor(h: Harness, session: Session, clientName = 'vitest'): Promise<Actor> {
  const user = await h.repo.findUserById(session.userId);
  return {
    kind: 'agent',
    userId: session.userId,
    email: session.email,
    user: user ?? null,
    scopes: ['curio:read', 'curio:share'],
    artifactScope: null,
    tokenId: null,
    tokenName: 'sharing-retries',
    sessionId: null,
    clientSessionId: 'session-1',
    clientName,
    via: 'agent',
    authSource: 'token',
    ip: null,
    userAgent: null,
  };
}

async function mailCount(h: Harness, kind: string): Promise<number> {
  const messages = await h.curio.deps.email.listLocalMessages();
  return messages.filter((message) => message.kind === kind).length;
}

async function auditCount(h: Harness, artifactId: string, action: string): Promise<number> {
  return (await h.repo.listAudit({ artifactId, action, limit: 100 })).length;
}

async function openPendingCount(h: Harness, userId: string): Promise<number> {
  return (await h.repo.listPendingActionsForUser(userId)).length;
}

async function onlyOpenPendingId(h: Harness, userId: string): Promise<string> {
  const open = await h.repo.listPendingActionsForUser(userId);
  expect(open).toHaveLength(1);
  return open[0]!.id;
}

describe('invite retry input canonicalization', () => {
  const base = { emails: ['a@example.com'], groups: [], role: 'viewer' };
  const hash = (input: Record<string, unknown>): string => idempotencyInputHash('share.invite', 'artifact', input);

  it('keeps the legacy omitted shape and hash while distinguishing explicit unlimited', () => {
    const omitted = inviteRetryInput(base);
    expect(omitted).toEqual({
      emails: ['a@example.com'],
      groups: [],
      role: 'viewer',
      expires_in_hours: null,
      expires_at: null,
      delivery: null,
    });
    // Pinned legacy hash: an omitted request must keep replaying existing retry records.
    expect(hash(omitted)).toBe('7632d6d24f1d8c30841ad0e0c08007ec05be0bac1d769ae8cc003f689fa8f011');

    const explicitUndefined = inviteRetryInput({ ...base, expires_in_hours: undefined, expires_at: undefined });
    expect(explicitUndefined).toEqual(omitted);
    expect(hash(explicitUndefined)).toBe(hash(omitted));

    const nullHours = inviteRetryInput({ ...base, expires_in_hours: null });
    const nullAt = inviteRetryInput({ ...base, expires_at: null });
    const bothNull = inviteRetryInput({ ...base, expires_in_hours: null, expires_at: null });
    expect(nullHours).toEqual({ ...omitted, never_expires: true });
    expect(nullAt).toEqual(nullHours);
    expect(bothNull).toEqual(nullHours);
    expect(hash(nullHours)).toBe(hash(nullAt));
    expect(hash(bothNull)).toBe(hash(nullHours));
    expect(hash(nullHours)).not.toBe(hash(omitted));
  });
});

describe('invite retries', () => {
  it('collapses concurrent same-key invites into one grant, one mail and one audit row', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'retry-invite-owner@example.com');
    const artifact = await createArtifact(harness, owner);
    const actor = await webActor(harness, owner);
    const input = { emails: ['retry-invitee@example.com'], role: 'viewer' as const };

    const [first, second] = await Promise.all([
      harness.curio.deps.sharing.invite(actor, artifact.slug, input, {}, 'invite-concurrent'),
      harness.curio.deps.sharing.invite(actor, artifact.slug, input, {}, 'invite-concurrent'),
    ]);

    expect(first.results).toEqual(second.results);
    expect(first.results[0]).toMatchObject({ email: 'retry-invitee@example.com', status: 'invited' });
    expect(await harness.repo.countGrants(artifact.id)).toBe(1);
    expect(await mailCount(harness, 'invitation')).toBe(1);
    expect(await auditCount(harness, artifact.id, 'share.invited')).toBe(1);
  });

  it('replays a lost response without re-granting, re-mailing or re-auditing', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'retry-replay-owner@example.com');
    const artifact = await createArtifact(harness, owner);
    const actor = await webActor(harness, owner);
    const input = { emails: ['retry-replay@example.com'], role: 'editor' as const, expires_in_hours: 12 };

    const first = await harness.curio.deps.sharing.invite(actor, artifact.slug, input, {}, 'invite-replay');
    const replayed = await harness.curio.deps.sharing.invite(actor, artifact.slug, input, {}, 'invite-replay');

    expect(replayed).toEqual(first);
    expect(await harness.repo.countGrants(artifact.id)).toBe(1);
    expect(await mailCount(harness, 'invitation')).toBe(1);
    expect(await auditCount(harness, artifact.id, 'share.invited')).toBe(1);
  });

  it('rejects a key reused for a different invite payload', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'retry-mismatch-owner@example.com');
    const artifact = await createArtifact(harness, owner);
    const actor = await webActor(harness, owner);

    await harness.curio.deps.sharing.invite(
      actor,
      artifact.slug,
      { emails: ['mismatch-a@example.com'], role: 'viewer' },
      {},
      'invite-mismatch',
    );
    await expect(
      harness.curio.deps.sharing.invite(
        actor,
        artifact.slug,
        { emails: ['mismatch-b@example.com'], role: 'viewer' },
        {},
        'invite-mismatch',
      ),
    ).rejects.toMatchObject({ status: 409, code: 'idempotency_mismatch' });
  });

  it('rejects a key reused for the same invite with explicit unlimited expiry', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'retry-unlimited-owner@example.com');
    const artifact = await createArtifact(harness, owner);
    const actor = await webActor(harness, owner);
    const emails = ['retry-unlimited@example.com'];

    await harness.curio.deps.sharing.invite(actor, artifact.slug, { emails, role: 'viewer' }, {}, 'invite-unlimited');
    await expect(
      harness.curio.deps.sharing.invite(
        actor,
        artifact.slug,
        { emails, role: 'viewer', expires_at: null },
        {},
        'invite-unlimited',
      ),
    ).rejects.toMatchObject({ status: 409, code: 'idempotency_mismatch' });
  });

  it('reauthorizes a replay so a revoked inviter cannot use a stale key', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'retry-authz-owner@example.com');
    const editor = await signIn(harness, 'retry-authz-editor@example.com');
    const artifact = await createArtifact(harness, owner);
    await grant(harness, artifact.id, editor.email, 'editor');
    const editorActor = await webActor(harness, editor);

    await harness.curio.deps.sharing.invite(
      editorActor,
      artifact.slug,
      { emails: ['authz-invitee@example.com'], role: 'viewer' },
      {},
      'invite-authz',
    );
    await harness.curio.deps.sharing.revoke(editorActor, artifact.slug, [editor.email]);

    await expect(
      harness.curio.deps.sharing.invite(
        editorActor,
        artifact.slug,
        { emails: ['authz-invitee@example.com'], role: 'viewer' },
        {},
        'invite-authz',
      ),
    ).rejects.toMatchObject({ status: 403, code: 'access_denied' });
  });
});

describe('revoke retries', () => {
  it('collapses concurrent same-key revocations into one revoke and one audit row', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'retry-revoke-owner@example.com');
    const artifact = await createArtifact(harness, owner);
    await grant(harness, artifact.id, 'retry-revokee@example.com', 'viewer');
    const actor = await webActor(harness, owner);

    const [first, second] = await Promise.all([
      harness.curio.deps.sharing.revoke(actor, artifact.slug, ['retry-revokee@example.com'], [], 'revoke-concurrent'),
      harness.curio.deps.sharing.revoke(actor, artifact.slug, ['retry-revokee@example.com'], [], 'revoke-concurrent'),
    ]);

    expect(first).toEqual(second);
    expect(first.results[0]).toMatchObject({ status: 'revoked' });
    expect(await harness.repo.findGrant(artifact.id, 'retry-revokee@example.com')).toMatchObject({
      status: 'revoked',
    });
    expect(await auditCount(harness, artifact.id, 'share.revoked')).toBe(1);
  });

  it('reauthorizes a revoke replay for the caller\'s current role', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'retry-revoke-authz-owner@example.com');
    const editor = await signIn(harness, 'retry-revoke-authz-editor@example.com');
    const artifact = await createArtifact(harness, owner);
    await grant(harness, artifact.id, editor.email, 'editor');
    await grant(harness, artifact.id, 'retry-revoke-authz-target@example.com', 'viewer');
    const editorActor = await webActor(harness, editor);

    await harness.curio.deps.sharing.revoke(
      editorActor,
      artifact.slug,
      ['retry-revoke-authz-target@example.com'],
      [],
      'revoke-authz',
    );
    await harness.curio.deps.sharing.revoke(editorActor, artifact.slug, [editor.email]);

    await expect(
      harness.curio.deps.sharing.revoke(
        editorActor,
        artifact.slug,
        ['retry-revoke-authz-target@example.com'],
        [],
        'revoke-authz',
      ),
    ).rejects.toMatchObject({ status: 403, code: 'access_denied' });
  });
});

describe('public link retries', () => {
  it('replays the enablement without a second audit row', async () => {
    harness = await createHarness({ env: { POLICY_PUBLIC_LINKS: 'true' } });
    const owner = await signIn(harness, 'retry-public-owner@example.com');
    const artifact = await createArtifact(harness, owner);
    const actor = await webActor(harness, owner);

    const first = await harness.curio.deps.sharing.setPublic(actor, artifact.slug, true, {}, 'public-replay');
    const replayed = await harness.curio.deps.sharing.setPublic(actor, artifact.slug, true, {}, 'public-replay');

    expect(first).toEqual({ public: true });
    expect(replayed).toEqual({ public: true });
    expect((await harness.repo.findArtifactBySlug(artifact.slug))?.public).toBe(true);
    expect(await auditCount(harness, artifact.id, 'share.public_link_enabled')).toBe(1);
  });

  it('refuses to replay an enablement after POLICY_PUBLIC_LINKS is turned off', async () => {
    harness = await createHarness({ env: { POLICY_PUBLIC_LINKS: 'true' } });
    const owner = await signIn(harness, 'retry-public-policy@example.com');
    const artifact = await createArtifact(harness, owner);
    const actor = await webActor(harness, owner);

    await harness.curio.deps.sharing.setPublic(actor, artifact.slug, true, {}, 'public-policy');
    await harness.curio.deps.policy.update({ POLICY_PUBLIC_LINKS: false }, null);
    harness.curio.deps.policy.invalidate();

    await expect(
      harness.curio.deps.sharing.setPublic(actor, artifact.slug, true, {}, 'public-policy'),
    ).rejects.toMatchObject({ status: 400 });
  });
});

describe('gated share retries (HL-2)', () => {
  it('queues one pending action for concurrent same-key gated invites, then replays the applied result', async () => {
    harness = await createHarness({ env: { POLICY_AGENT_SHARE_CONFIRMATION: 'all' } });
    const owner = await signIn(harness, 'retry-gate-owner@example.com');
    const artifact = await createArtifact(harness, owner);
    const agent = await agentActor(harness, owner);
    const input = { emails: ['retry-gate-invitee@example.com'], role: 'viewer' as const };

    const [first, second] = await Promise.all([
      harness.curio.deps.sharing.invite(agent, artifact.slug, input, {}, 'gate-concurrent'),
      harness.curio.deps.sharing.invite(agent, artifact.slug, input, {}, 'gate-concurrent'),
    ]);

    expect(first.results[0]?.status).toBe('pending_confirmation');
    expect(second.results[0]?.status).toBe('pending_confirmation');
    expect(second.pending?.id).toBe(first.pending?.id);
    expect(await openPendingCount(harness, owner.userId)).toBe(1);
    // SMTP is a local sink in tests: one queued action is visible as exactly one audit row.
    expect(await auditCount(harness, artifact.id, 'confirmation.requested')).toBe(1);
    expect(await harness.repo.findGrant(artifact.id, 'retry-gate-invitee@example.com')).toBeUndefined();

    const approved = await webRequest(
      harness,
      owner,
      `/api/v1/confirmations/${first.pending?.id}/approve`,
      { method: 'POST' },
    );
    expect(approved.status).toBe(200);
    expect(await harness.repo.findGrant(artifact.id, 'retry-gate-invitee@example.com')).toMatchObject({
      status: 'pending',
      role: 'viewer',
    });

    const replayed = await harness.curio.deps.sharing.invite(agent, artifact.slug, input, {}, 'gate-concurrent');
    expect(replayed.pending).toBeUndefined();
    expect(replayed.results[0]).toMatchObject({ status: 'invited' });
    expect(await harness.repo.countGrants(artifact.id)).toBe(1);
    expect(await mailCount(harness, 'invitation')).toBe(1);
    expect(await auditCount(harness, artifact.id, 'share.invited')).toBe(1);
    expect(await openPendingCount(harness, owner.userId)).toBe(0);
  });

  it('treats a legacy pending row with expires_at null and no never_expires as the standard invite window', async () => {
    harness = await createHarness({ env: { POLICY_AGENT_SHARE_CONFIRMATION: 'all' } });
    const owner = await signIn(harness, 'retry-legacy-owner@example.com');
    const artifact = await createArtifact(harness, owner);
    const now = Date.now();
    await harness.repo.insertPendingAction({
      id: crypto.randomUUID(),
      kind: 'share',
      artifactId: artifact.id,
      payload: {
        summary: `Share "Regression doc" with legacy-standard@example.com as viewer`,
        emails: ['legacy-standard@example.com'],
        groups: [],
        role: 'viewer',
        expires_in_hours: null,
        expires_at: null,
        delivery: null,
        blocked: [],
      },
      code: 'ABC234',
      requestedBy: owner.userId,
      tokenId: null,
      expiresAt: now + 60_000,
      resolvedAt: null,
      resolvedBy: null,
      resolution: null,
    });
    const pending = (await harness.repo.listPendingActionsForUser(owner.userId))[0];
    expect(pending).toBeTruthy();
    const before = Date.now();
    const approved = await webRequest(harness, owner, `/api/v1/confirmations/${pending!.id}/approve`, {
      method: 'POST',
    });
    expect(approved.status, JSON.stringify(approved.body)).toBe(200);
    const policy = await harness.curio.deps.policy.get();
    const expectedWindow = policy.INVITE_EXPIRY_DAYS * 24 * 3600 * 1000;
    const stored = await harness.repo.findGrant(artifact.id, 'legacy-standard@example.com');
    expect(stored?.status).toBe('pending');
    expect(stored?.expiresAt).not.toBeNull();
    expect((stored?.expiresAt ?? 0) - before).toBeGreaterThanOrEqual(expectedWindow - 2000);
    expect((stored?.expiresAt ?? 0) - before).toBeLessThanOrEqual(expectedWindow + 5000);
  });

  it('replays a human denial instead of executing the queued share', async () => {
    harness = await createHarness({ env: { POLICY_AGENT_SHARE_CONFIRMATION: 'all' } });
    const owner = await signIn(harness, 'retry-gate-deny-owner@example.com');
    const artifact = await createArtifact(harness, owner);
    const agent = await agentActor(harness, owner);
    const input = { emails: ['retry-gate-denied@example.com'], role: 'viewer' as const };

    const queued = await harness.curio.deps.sharing.invite(agent, artifact.slug, input, {}, 'gate-deny');
    const denied = await webRequest(
      harness,
      owner,
      `/api/v1/confirmations/${queued.pending?.id}/deny`,
      { method: 'POST' },
    );
    expect(denied.status).toBe(200);

    await expect(
      harness.curio.deps.sharing.invite(agent, artifact.slug, input, {}, 'gate-deny'),
    ).rejects.toMatchObject({ status: 403, code: 'confirmation_denied' });
    expect(await harness.repo.findGrant(artifact.id, 'retry-gate-denied@example.com')).toBeUndefined();
    expect(await harness.repo.countGrants(artifact.id)).toBe(0);
  });

  it('executes once when the MCP host approves inline and replays without a second prompt', async () => {
    harness = await createHarness({ env: { POLICY_AGENT_SHARE_CONFIRMATION: 'all' } });
    const owner = await signIn(harness, 'retry-elicit-owner@example.com');
    const artifact = await createArtifact(harness, owner);
    const agent = await agentActor(harness, owner);
    const input = { emails: ['retry-elicit-invitee@example.com'], role: 'viewer' as const };
    let prompts = 0;
    const elicitor: Elicitor = async () => {
      prompts += 1;
      return { action: 'accept', content: { decision: 'allow' } };
    };

    const first = await harness.curio.deps.confirmations.runWithElicitor(elicitor, () =>
      harness!.curio.deps.sharing.invite(agent, artifact.slug, input, {}, 'elicit-allow'),
    );
    expect(first.results[0]?.status).toBe('invited');
    expect(prompts).toBe(1);
    expect(await harness.repo.findGrant(artifact.id, 'retry-elicit-invitee@example.com')).toMatchObject({
      status: 'pending',
    });
    const all = await harness.repo.listPendingActionsForUser(owner.userId, true);
    expect(all).toHaveLength(1); // staged once and resolved inline, never reopened
    const pending = all;
    expect(pending[0]?.resolution).toBe('approved');
    expect(await mailCount(harness, 'invitation')).toBe(1);

    const replayed = await harness.curio.deps.sharing.invite(agent, artifact.slug, input, {}, 'elicit-allow');
    expect(replayed).toEqual(first);
    expect(prompts).toBe(1);
    expect(await harness.repo.countGrants(artifact.id)).toBe(1);
    expect(await mailCount(harness, 'invitation')).toBe(1);
  });

  it('replays an inline denial and never prompts again', async () => {
    harness = await createHarness({ env: { POLICY_AGENT_SHARE_CONFIRMATION: 'all' } });
    const owner = await signIn(harness, 'retry-elicit-deny-owner@example.com');
    const artifact = await createArtifact(harness, owner);
    const agent = await agentActor(harness, owner);
    const input = { emails: ['retry-elicit-denied@example.com'], role: 'viewer' as const };
    let prompts = 0;
    const elicitor: Elicitor = async () => {
      prompts += 1;
      return { action: 'accept', content: { decision: 'deny' } };
    };

    await expect(
      harness.curio.deps.confirmations.runWithElicitor(elicitor, () =>
        harness!.curio.deps.sharing.invite(agent, artifact.slug, input, {}, 'elicit-deny'),
      ),
    ).rejects.toMatchObject({ status: 403, code: 'confirmation_denied' });
    expect(prompts).toBe(1);
    expect(await harness.repo.findGrant(artifact.id, 'retry-elicit-denied@example.com')).toBeUndefined();

    await expect(
      harness.curio.deps.sharing.invite(agent, artifact.slug, input, {}, 'elicit-deny'),
    ).rejects.toMatchObject({ status: 403, code: 'confirmation_denied' });
    expect(prompts).toBe(1);
    expect(await harness.repo.countGrants(artifact.id)).toBe(0);
  });

  it('replays an expired queued share as expired instead of executing it', async () => {
    harness = await createHarness({ env: { POLICY_AGENT_SHARE_CONFIRMATION: 'all' } });
    const owner = await signIn(harness, 'retry-gate-expiry-owner@example.com');
    const artifact = await createArtifact(harness, owner);
    const agent = await agentActor(harness, owner);
    const input = { emails: ['retry-gate-expired@example.com'], role: 'viewer' as const };

    await harness.curio.deps.sharing.invite(agent, artifact.slug, input, {}, 'gate-expiry');
    // The TTL sweeper marks the queued action expired; the retry must observe that.
    await harness.repo.expirePendingActions(Date.now() + 25 * 3600 * 1000);

    await expect(
      harness.curio.deps.sharing.invite(agent, artifact.slug, input, {}, 'gate-expiry'),
    ).rejects.toMatchObject({ status: 400, code: 'confirmation_expired' });
    expect(await harness.repo.findGrant(artifact.id, 'retry-gate-expired@example.com')).toBeUndefined();
  });

  it('replays a denied public link instead of enabling it', async () => {
    harness = await createHarness({ env: { POLICY_PUBLIC_LINKS: 'true' } });
    const owner = await signIn(harness, 'retry-public-deny-owner@example.com');
    const artifact = await createArtifact(harness, owner);
    const agent = await agentActor(harness, owner);

    const queued = (await harness.curio.deps.sharing.setPublic(agent, artifact.slug, true, {}, 'public-deny')) as {
      pending_confirmation: true;
      confirmation_id: string;
    };
    const denied = await webRequest(harness, owner, `/api/v1/confirmations/${queued.confirmation_id}/deny`, {
      method: 'POST',
    });
    expect(denied.status).toBe(200);

    await expect(
      harness.curio.deps.sharing.setPublic(agent, artifact.slug, true, {}, 'public-deny'),
    ).rejects.toMatchObject({ status: 403, code: 'confirmation_denied' });
    expect((await harness.repo.findArtifactBySlug(artifact.slug))?.public).toBe(false);
  });

  it('fails closed when an inline approval loses to a concurrent web denial', async () => {
    harness = await createHarness({ env: { POLICY_AGENT_SHARE_CONFIRMATION: 'all' } });
    const owner = await signIn(harness, 'retry-race-deny-owner@example.com');
    const artifact = await createArtifact(harness, owner);
    const agent = await agentActor(harness, owner);
    const input = { emails: ['retry-race-denied@example.com'], role: 'viewer' as const };
    const elicitor: Elicitor = async () => {
      const id = await onlyOpenPendingId(harness as Harness, owner.userId);
      const denied = await webRequest(harness as Harness, owner, `/api/v1/confirmations/${id}/deny`, {
        method: 'POST',
      });
      expect(denied.status).toBe(200);
      // The host answers "allow" only after the human already denied in the browser.
      return { action: 'accept', content: { decision: 'allow' } };
    };

    await expect(
      harness.curio.deps.confirmations.runWithElicitor(elicitor, () =>
        harness!.curio.deps.sharing.invite(agent, artifact.slug, input, {}, 'race-deny'),
      ),
    ).rejects.toMatchObject({ status: 403, code: 'confirmation_denied' });
    expect(await harness.repo.countGrants(artifact.id)).toBe(0);
    // A lost inline answer may not be recorded as the decision, and it may not execute.
    expect(await auditCount(harness, artifact.id, 'confirmation.elicited_approved')).toBe(0);

    await expect(
      harness.curio.deps.sharing.invite(agent, artifact.slug, input, {}, 'race-deny'),
    ).rejects.toMatchObject({ status: 403, code: 'confirmation_denied' });
    expect(await harness.repo.countGrants(artifact.id)).toBe(0);
  });

  it('executes exactly once when an inline approval loses to a concurrent web approval', async () => {
    harness = await createHarness({ env: { POLICY_AGENT_SHARE_CONFIRMATION: 'all' } });
    const owner = await signIn(harness, 'retry-race-approve-owner@example.com');
    const artifact = await createArtifact(harness, owner);
    const agent = await agentActor(harness, owner);
    const input = { emails: ['retry-race-approved@example.com'], role: 'viewer' as const };
    const elicitor: Elicitor = async () => {
      const id = await onlyOpenPendingId(harness as Harness, owner.userId);
      const approved = await webRequest(harness as Harness, owner, `/api/v1/confirmations/${id}/approve`, {
        method: 'POST',
      });
      expect(approved.status).toBe(200);
      return { action: 'accept', content: { decision: 'allow' } };
    };

    await expect(
      harness.curio.deps.confirmations.runWithElicitor(elicitor, () =>
        harness!.curio.deps.sharing.invite(agent, artifact.slug, input, {}, 'race-approve'),
      ),
    ).rejects.toMatchObject({ status: 409, code: 'confirmation_conflict' });
    expect(await harness.repo.countGrants(artifact.id)).toBe(1);
    expect(await mailCount(harness, 'invitation')).toBe(1);
    expect(await auditCount(harness, artifact.id, 'confirmation.elicited_approved')).toBe(0);
    expect(await auditCount(harness, artifact.id, 'share.invited')).toBe(1);

    // The durable outcome is the web approval; a keyed retry replays it without re-mailing.
    const replayed = await harness.curio.deps.sharing.invite(agent, artifact.slug, input, {}, 'race-approve');
    expect(replayed.results[0]).toMatchObject({ status: 'invited' });
    expect(await harness.repo.countGrants(artifact.id)).toBe(1);
    expect(await mailCount(harness, 'invitation')).toBe(1);
  });

  it('does not audit a declined decision when an inline denial loses to a web approval', async () => {
    harness = await createHarness({ env: { POLICY_AGENT_SHARE_CONFIRMATION: 'all' } });
    const owner = await signIn(harness, 'retry-race-deny-late-owner@example.com');
    const artifact = await createArtifact(harness, owner);
    const agent = await agentActor(harness, owner);
    const input = { emails: ['retry-race-deny-late@example.com'], role: 'viewer' as const };
    const elicitor: Elicitor = async () => {
      const id = await onlyOpenPendingId(harness as Harness, owner.userId);
      const approved = await webRequest(harness as Harness, owner, `/api/v1/confirmations/${id}/approve`, {
        method: 'POST',
      });
      expect(approved.status).toBe(200);
      return { action: 'accept', content: { decision: 'deny' } };
    };

    await expect(
      harness.curio.deps.confirmations.runWithElicitor(elicitor, () =>
        harness!.curio.deps.sharing.invite(agent, artifact.slug, input, {}, 'race-deny-late'),
      ),
    ).rejects.toMatchObject({ status: 409, code: 'confirmation_conflict' });
    expect(await harness.repo.countGrants(artifact.id)).toBe(1);
    expect(await auditCount(harness, artifact.id, 'confirmation.elicited_denied')).toBe(0);
    expect(await auditCount(harness, artifact.id, 'confirmation.denied')).toBe(0);
  });

  it('fails closed when an inline approval arrives after the confirmation expired', async () => {
    harness = await createHarness({ env: { POLICY_AGENT_SHARE_CONFIRMATION: 'all' } });
    const owner = await signIn(harness, 'retry-race-expiry-owner@example.com');
    const artifact = await createArtifact(harness, owner);
    const agent = await agentActor(harness, owner);
    const input = { emails: ['retry-race-expired@example.com'], role: 'viewer' as const };
    const elicitor: Elicitor = async () => {
      await (harness as Harness).repo.expirePendingActions(Date.now() + 25 * 3600 * 1000);
      return { action: 'accept', content: { decision: 'allow' } };
    };

    await expect(
      harness.curio.deps.confirmations.runWithElicitor(elicitor, () =>
        harness!.curio.deps.sharing.invite(agent, artifact.slug, input, {}, 'race-expiry'),
      ),
    ).rejects.toMatchObject({ status: 400, code: 'confirmation_expired' });
    expect(await harness.repo.countGrants(artifact.id)).toBe(0);
    expect(await auditCount(harness, artifact.id, 'confirmation.elicited_approved')).toBe(0);
  });

  it('queues one gated public link for concurrent retries and replays after approval', async () => {
    harness = await createHarness({
      env: { POLICY_PUBLIC_LINKS: 'true', POLICY_AGENT_SHARE_CONFIRMATION: 'all' },
    });
    const owner = await signIn(harness, 'retry-public-gate-owner@example.com');
    const artifact = await createArtifact(harness, owner);
    const agent = await agentActor(harness, owner);

    const [first, second] = await Promise.all([
      harness.curio.deps.sharing.setPublic(agent, artifact.slug, true, {}, 'public-gate'),
      harness.curio.deps.sharing.setPublic(agent, artifact.slug, true, {}, 'public-gate'),
    ]);
    expect(first).toMatchObject({ pending_confirmation: true });
    expect(second).toMatchObject({ pending_confirmation: true });
    expect(await openPendingCount(harness, owner.userId)).toBe(1);
    expect((await harness.repo.findArtifactBySlug(artifact.slug))?.public).toBe(false);

    const decision = first as { confirmation_id: string };
    const approved = await webRequest(
      harness,
      owner,
      `/api/v1/confirmations/${decision.confirmation_id}/approve`,
      { method: 'POST' },
    );
    expect(approved.status).toBe(200);
    expect((await harness.repo.findArtifactBySlug(artifact.slug))?.public).toBe(true);

    const replayed = await harness.curio.deps.sharing.setPublic(agent, artifact.slug, true, {}, 'public-gate');
    expect(replayed).toEqual({ public: true });
    expect(await auditCount(harness, artifact.id, 'share.public_link_enabled')).toBe(1);
  });
});
