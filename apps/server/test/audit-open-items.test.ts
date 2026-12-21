/**
 * Regression tests for the audit's open items closed after the report:
 *  - O-15: operator takedown/offboard respect legal hold (409 unless force_legal_hold, audited)
 *          and use the live purge grace instead of a hard-coded 30 days.
 *  - O-12: stale pending actions are swept to `expired`.
 *  - O-18: `curio_set_governance` is part of the shared tool tables and advertised only with curio:share.
 */

import { sql } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { ALL_TOOLS, TOOL_ANNOTATIONS, TOOL_SCOPES, visibleTools } from '@curio/shared';
import { createHarness, jsonRequest, type Harness } from './helpers.js';
import { createArtifact, mintToken, signIn, webRequest } from './support.js';

let harness: Harness | undefined;

afterEach(async () => {
  if (harness) await harness.close();
  harness = undefined;
});

const DAY = 24 * 60 * 60 * 1000;

async function hold(h: Harness, opsCookie: string, slug: string, reason: string): Promise<void> {
  const res = await jsonRequest(h.app, `/api/v1/admin/artifacts/${slug}/legal-hold`, {
    method: 'POST',
    headers: { cookie: `curio_session=${opsCookie}`, origin: 'http://localhost:3000' },
    body: JSON.stringify({ held: true, reason }),
  });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
}

describe('O-15: legal hold in operator takedown and offboarding', () => {
  it('refuses takedown of a held artifact with 409 legal_hold, allows an audited force override, and uses the live grace', async () => {
    harness = await createHarness({ env: { OPERATOR_EMAILS: 'ops@example.com', RETENTION_PURGE_GRACE_DAYS: '3' } });
    const ops = await signIn(harness, 'ops@example.com');
    const owner = await signIn(harness, 'held-owner@example.com');
    const held = await createArtifact(harness, owner, { title: 'Held', content: '# Held\n' });
    const plain = await createArtifact(harness, owner, { title: 'Plain', content: '# Plain\n' });
    await hold(harness, ops.cookie, held.slug, 'Litigation hold #7');

    const refused = await webRequest(harness, ops, `/api/v1/admin/artifacts/${held.slug}/takedown`, {
      method: 'POST',
      body: { reason: 'policy violation' },
    });
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({ error: 'legal_hold', slug: held.slug, legal_hold_reason: 'Litigation hold #7' });
    expect((await harness.repo.findArtifactBySlug(held.slug))?.deletedAt).toBeNull();

    // A plain artifact is taken down with the configured 3-day grace, not 30 days.
    const before = Date.now();
    const ok = await webRequest(harness, ops, `/api/v1/admin/artifacts/${plain.slug}/takedown`, {
      method: 'POST',
      body: { reason: 'policy violation' },
    });
    expect(ok.status).toBe(200);
    const plainRow = await harness.repo.findArtifactBySlug(plain.slug, { includeDeleted: true });
    expect(plainRow?.deletedAt).not.toBeNull();
    expect(plainRow!.purgeAfter! - before).toBeGreaterThanOrEqual(3 * DAY - 5_000);
    expect(plainRow!.purgeAfter! - before).toBeLessThan(4 * DAY);

    // Explicit override works and is written to the audit row.
    const forced = await webRequest(harness, ops, `/api/v1/admin/artifacts/${held.slug}/takedown`, {
      method: 'POST',
      body: { reason: 'court order', force_legal_hold: true },
    });
    expect(forced.status).toBe(200);
    expect((await harness.repo.findArtifactBySlug(held.slug, { includeDeleted: true }))?.deletedAt).not.toBeNull();
    const audits = await harness.repo.listAudit({ artifactId: held.id, action: 'admin.artifact_taken_down' });
    expect(audits).toHaveLength(1);
    expect(audits[0]?.details).toMatchObject({
      legal_hold_override: true,
      legal_hold_reason: 'Litigation hold #7',
      purge_grace_days: 3,
      reason: 'court order',
    });
  });

  it('offboarding without transfer leaves held artifacts in place (audited refusal) unless force_legal_hold is set', async () => {
    harness = await createHarness({ env: { OPERATOR_EMAILS: 'ops2@example.com' } });
    const ops = await signIn(harness, 'ops2@example.com');
    const leaver = await signIn(harness, 'leaver@example.com');
    const held = await createArtifact(harness, leaver, { title: 'Held', content: '# Held\n' });
    const plain = await createArtifact(harness, leaver, { title: 'Plain', content: '# Plain\n' });
    await hold(harness, ops.cookie, held.slug, 'Investigation');

    const result = await webRequest(harness, ops, `/api/v1/admin/users/${leaver.userId}/offboard`, {
      method: 'POST',
      body: {},
    });
    expect(result.status, JSON.stringify(result.body)).toBe(200);
    expect(result.body).toMatchObject({ artifactsDeleted: 1, artifactsHeld: 1, heldArtifactSlugs: [held.slug] });
    expect((await harness.repo.findArtifactBySlug(plain.slug, { includeDeleted: true }))?.deletedAt).not.toBeNull();
    expect((await harness.repo.findArtifactBySlug(held.slug))?.deletedAt).toBeNull();
    const refusals = await harness.repo.listAudit({ artifactId: held.id, action: 'admin.artifact_delete_refused' });
    expect(refusals).toHaveLength(1);
    expect(refusals[0]?.details).toMatchObject({ reason: 'offboarding', legal_hold: true, legal_hold_reason: 'Investigation' });

    // Offboarding is idempotent on sessions/tokens; the forced second pass deletes the held one.
    const forced = await webRequest(harness, ops, `/api/v1/admin/users/${leaver.userId}/offboard`, {
      method: 'POST',
      body: { force_legal_hold: true },
    });
    expect(forced.status).toBe(200);
    expect(forced.body).toMatchObject({ artifactsHeld: 0 });
    expect((await harness.repo.findArtifactBySlug(held.slug, { includeDeleted: true }))?.deletedAt).not.toBeNull();
    const deleted = await harness.repo.listAudit({ artifactId: held.id, action: 'admin.artifact_deleted' });
    expect(deleted[0]?.details).toMatchObject({ reason: 'offboarding', legal_hold_override: true });

    // Transfers never touch content, so held artifacts transfer like any other.
    const other = await signIn(harness, 'leaver2@example.com');
    const heldTwo = await createArtifact(harness, other, { title: 'Held two', content: '# x\n' });
    await hold(harness, ops.cookie, heldTwo.slug, 'Audit');
    const transferred = await webRequest(harness, ops, `/api/v1/admin/users/${other.userId}/offboard`, {
      method: 'POST',
      body: { transfer_to: ops.userId },
    });
    expect(transferred.status).toBe(200);
    expect(transferred.body).toMatchObject({ artifactsTransferred: 1, artifactsHeld: 0 });
    expect((await harness.repo.findArtifactBySlug(heldTwo.slug))?.ownerId).toBe(ops.userId);
  });
});

describe('O-12: stale pending actions are swept', () => {
  it('marks actions past their TTL as expired so they stop listing as approvable', async () => {
    harness = await createHarness({ env: { POLICY_AGENT_SHARE_CONFIRMATION: 'all' } });
    const owner = await signIn(harness, 'sweep-owner@example.com');
    const artifact = await createArtifact(harness, owner, { title: 'Sweep', content: '# x\n' });
    const token = await mintToken(harness, owner.userId, ['curio:read', 'curio:share']);
    const queued = await jsonRequest(harness.app, `/api/v1/artifacts/${artifact.slug}/share`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}` },
      body: JSON.stringify({ emails: ['friend@example.com'], role: 'viewer' }),
    });
    expect([200, 202]).toContain(queued.status);
    const [pending] = await harness.repo.listPendingActionsForUser(owner.userId, true);
    expect(pending?.resolution ?? null).toBeNull();

    // Nothing to sweep yet.
    expect(await harness.curio.deps.confirmations.expireStale()).toBe(0);
    // Age it past the 24 h TTL and sweep.
    await harness.repo.query.run(sql`UPDATE pending_actions SET expires_at = ${Date.now() - 1000} WHERE id = ${pending!.id}`);
    expect(await harness.curio.deps.confirmations.expireStale()).toBe(1);
    const [swept] = await harness.repo.listPendingActionsForUser(owner.userId, true);
    expect(swept?.resolution).toBe('expired');
    expect(swept?.resolvedAt).not.toBeNull();
    // Approving an expired action is refused.
    const approve = await webRequest(harness, owner, `/api/v1/confirmations/${pending!.id}/approve`, {
      method: 'POST',
      body: { code: pending!.code },
    });
    expect(approve.status).toBeGreaterThanOrEqual(400);
  });
});

describe('O-18: curio_set_governance in the shared tool tables', () => {
  it('is in ALL_TOOLS with a curio:share scope and destructive annotation, and tools/list advertises it only with that scope', async () => {
    expect(ALL_TOOLS).toContain('curio_set_governance');
    expect(ALL_TOOLS).toHaveLength(26);
    expect(TOOL_SCOPES.curio_set_governance).toBe('curio:share');
    expect(TOOL_SCOPES.curio_inspect).toBe('curio:inspect');
    expect(TOOL_ANNOTATIONS.curio_inspect).toMatchObject({ readOnlyHint: true });
    expect(visibleTools(['curio:read', 'curio:write'])).not.toContain('curio_set_governance');
    expect(visibleTools(['curio:read', 'curio:write'])).not.toContain('curio_inspect');
    expect(visibleTools(['curio:read', 'curio:inspect'])).toContain('curio_inspect');

    harness = await createHarness();
    const owner = await signIn(harness, 'gov@example.com');
    const post = async (token: string, id: number, method: string, params: Record<string, unknown>, sessionId?: string) =>
      harness!.app.fetch(
        new Request('http://localhost:3000/mcp', {
          method: 'POST',
          headers: {
            authorization: `Bearer ${token}`,
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
            ...(sessionId ? { 'mcp-session-id': sessionId } : {}),
          },
          body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
        }),
      );
    const list = async (scopes: string[]): Promise<string[]> => {
      const token = await mintToken(harness!, owner.userId, scopes);
      const init = await post(token, 1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'pi', version: '1' } });
      expect(init.status, await init.clone().text()).toBe(200);
      const sessionId = init.headers.get('mcp-session-id')!;
      await init.text();
      const res = await post(token, 2, 'tools/list', {}, sessionId);
      const body = (await res.json()) as { result: { tools: { name: string }[] } };
      return body.result.tools.map((tool) => tool.name);
    };
    expect(await list(['curio:read', 'curio:write'])).not.toContain('curio_set_governance');
    expect(await list(['curio:read', 'curio:share'])).toContain('curio_set_governance');
  });
});
