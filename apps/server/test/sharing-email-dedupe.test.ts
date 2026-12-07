/**
 * Share invite de-duplication: addresses that differ only by case or by a `+tag` in the
 * local part resolve to a single invite (one grant row, one email) sent to the first
 * spelling seen, while distinct mailboxes keep receiving separate invites. The canonical
 * key also matches grants and open confirmations already on record for the mailbox.
 */

import { afterEach, describe, expect, it } from 'vitest';
import { createHarness, type Harness } from './helpers.js';
import { agentRequest, createArtifact, grant, mintToken, signIn, webRequest, type Session } from './support.js';
import { inviteKey } from '../src/services/sharing.js';
import type { Logger } from '../src/logger.js';

let harness: Harness | undefined;
afterEach(async () => {
  if (harness) await harness.close();
  harness = undefined;
});

function capturingLogger(): { logger: Logger; lines: string[] } {
  const lines: string[] = [];
  const make = (): Logger => ({
    debug: (message, fields) => lines.push(`${message} ${JSON.stringify(fields ?? {})}`),
    info: (message, fields) => lines.push(`${message} ${JSON.stringify(fields ?? {})}`),
    warn: (message, fields) => lines.push(`${message} ${JSON.stringify(fields ?? {})}`),
    error: (message, fields) => lines.push(`${message} ${JSON.stringify(fields ?? {})}`),
    child: () => make(),
  });
  return { logger: make(), lines };
}

const EMAIL_STDOUT = 'email_stdout ';

/** Recipients of invitation emails, in send order (SMTP is off in tests, so sends are logged). */
function invitationRecipients(lines: string[]): string[] {
  return lines
    .filter((line) => line.startsWith(EMAIL_STDOUT) && line.includes('"kind":"invitation"'))
    .map((line) => (JSON.parse(line.slice(EMAIL_STDOUT.length)) as { to: string }).to);
}

interface ShareResult {
  email: string;
  status: string;
  expires_at?: number | null;
}

async function share(
  h: Harness,
  session: Session,
  slug: string,
  emails: string[],
  role = 'viewer',
): Promise<{ status: number; results: ShareResult[]; body: unknown }> {
  const res = await webRequest(h, session, `/api/v1/artifacts/${slug}/share`, {
    method: 'POST',
    body: { emails, role },
  });
  return { status: res.status, results: (res.body as { results: ShareResult[] }).results, body: res.body };
}

describe('inviteKey', () => {
  it('lower-cases and strips only the +tag segment from the local part', () => {
    expect(inviteKey('Probe.Tag+x@EXAMPLE.invalid')).toBe('probe.tag@example.invalid');
    expect(inviteKey('PROBE.TAG+other@example.invalid')).toBe('probe.tag@example.invalid');
    expect(inviteKey('probe+x@example.invalid')).toBe('probe@example.invalid');
    expect(inviteKey('  Probe@Example.Invalid ')).toBe('probe@example.invalid');
  });

  it('keeps dots, domain plus signs, tag-only local parts and domains significant', () => {
    // Dots are part of the mailbox, so `Probe.Tag+x@` folds onto `Probe.Tag@`, not `probe@`.
    expect(inviteKey('Probe.Tag@example.invalid')).toBe(inviteKey('Probe.Tag+x@example.invalid'));
    expect(inviteKey('probe.tag@example.invalid')).not.toBe(inviteKey('probe@example.invalid'));
    expect(inviteKey('probe@exam+ple.invalid')).toBe('probe@exam+ple.invalid');
    expect(inviteKey('+tag@example.invalid')).toBe('+tag@example.invalid');
    expect(inviteKey('probe@example.invalid')).not.toBe(inviteKey('probe@example.org'));
  });
});

describe('SharingService.invite email de-duplication', () => {
  it('collapses mixed-case and +tag variants into one invite sent to the first spelling seen', async () => {
    const { logger, lines } = capturingLogger();
    harness = await createHarness({ logger });
    const owner = await signIn(harness, 'dedupe-owner@example.com');
    const artifact = await createArtifact(harness, owner, { content: '# Dedupe\n' });

    // Three spellings of one mailbox plus a different mailbox that shares only its base name.
    const res = await share(harness, owner, artifact.slug, [
      'Probe.Tag+x@EXAMPLE.invalid',
      'PROBE.TAG@example.invalid',
      'probe.tag+other@example.invalid',
      'probe@example.invalid',
    ]);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.results).toEqual([
      { email: 'probe.tag+x@example.invalid', status: 'invited', expires_at: expect.any(Number), delivery: 'magic_link' },
      { email: 'probe@example.invalid', status: 'invited', expires_at: expect.any(Number), delivery: 'magic_link' },
    ]);

    const grants = await harness.repo.listGrants(artifact.id);
    expect(grants.map((g) => g.principal).sort()).toEqual(['probe.tag+x@example.invalid', 'probe@example.invalid'].sort());
    expect(grants.find((g) => g.principal === 'probe.tag+x@example.invalid')).toMatchObject({
      principalKind: 'email', role: 'viewer', status: 'pending',
    });
    expect(invitationRecipients(lines)).toEqual(['probe.tag+x@example.invalid', 'probe@example.invalid']);

    // The Share dialog sees the same two grants.
    const view = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/sharing`);
    expect((view.body as { grants: unknown[] }).grants).toHaveLength(2);
  });

  it('keeps distinct mailboxes as separate invites', async () => {
    const { logger, lines } = capturingLogger();
    harness = await createHarness({ logger });
    const owner = await signIn(harness, 'distinct-owner@example.com');
    const artifact = await createArtifact(harness, owner, { content: '# Distinct\n' });

    const emails = [
      'probe@example.invalid',
      'other@example.invalid',
      'probe.tag@example.invalid', // dots are not tags
      'probe@example.org', // different domain
    ];
    const res = await share(harness, owner, artifact.slug, emails);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.results.map((result) => result.email)).toEqual(emails);
    expect(res.results.every((result) => result.status === 'invited')).toBe(true);

    const grants = await harness.repo.listGrants(artifact.id);
    expect(grants.map((g) => g.principal).sort()).toEqual([...emails].sort());
    expect(invitationRecipients(lines)).toEqual(emails);
  });

  it('re-uses the grant already on record for the mailbox instead of adding a second one', async () => {
    const { logger, lines } = capturingLogger();
    harness = await createHarness({ logger, env: { MAX_GRANTS_PER_ARTIFACT: '1' } });
    const owner = await signIn(harness, 'reuse-owner@example.com');
    const artifact = await createArtifact(harness, owner, { content: '# Reuse\n' });

    const first = await share(harness, owner, artifact.slug, ['probe@example.invalid']);
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect(await harness.repo.listGrants(artifact.id)).toHaveLength(1);

    // A +tag variant of a mailbox already invited is not a new grant: it neither counts
    // against MAX_GRANTS_PER_ARTIFACT=1 nor creates a second row. The invitation is re-sent
    // to the spelling on record so the magic link still matches the grant principal.
    const variant = await share(harness, owner, artifact.slug, ['Probe+status@EXAMPLE.invalid']);
    expect(variant.status, JSON.stringify(variant.body)).toBe(200);
    expect(variant.results).toEqual([
      { email: 'probe@example.invalid', status: 'updated', expires_at: expect.any(Number), delivery: 'magic_link' },
    ]);
    const grants = await harness.repo.listGrants(artifact.id);
    expect(grants).toHaveLength(1);
    expect(grants[0]?.principal).toBe('probe@example.invalid');
    expect(invitationRecipients(lines)).toEqual(['probe@example.invalid', 'probe@example.invalid']);

    // A genuinely different mailbox still counts as new and trips the cap.
    const capped = await share(harness, owner, artifact.slug, ['other@example.invalid']);
    expect(capped.status).toBe(400);
    expect(capped.body).toMatchObject({ error: 'invalid_request' });
    expect(await harness.repo.listGrants(artifact.id)).toHaveLength(1);
  });

  it('updates an active grant in place when a +tag variant is invited again, without emailing', async () => {
    const { logger, lines } = capturingLogger();
    harness = await createHarness({ logger });
    const owner = await signIn(harness, 'active-owner@example.com');
    const artifact = await createArtifact(harness, owner, { content: '# Active\n' });
    await grant(harness, artifact.id, 'probe@example.invalid', 'viewer');

    const res = await share(harness, owner, artifact.slug, ['probe+again@example.invalid'], 'editor');
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.results).toEqual([
      { email: 'probe@example.invalid', status: 'updated', expires_at: null, delivery: 'magic_link' },
    ]);

    const grants = await harness.repo.listGrants(artifact.id);
    expect(grants).toHaveLength(1);
    expect(grants[0]).toMatchObject({ principal: 'probe@example.invalid', status: 'active', role: 'editor' });
    expect(invitationRecipients(lines)).toEqual([]);
  });

  it('re-uses an open agent share confirmation for the same mailbox (HL-2)', async () => {
    harness = await createHarness({ env: { POLICY_AGENT_SHARE_CONFIRMATION: 'all' } });
    const owner = await signIn(harness, 'pending-dedupe@example.com');
    const artifact = await createArtifact(harness, owner, { content: '# Pending\n' });
    const token = await mintToken(harness, owner.userId, ['curio:read', 'curio:share']);

    const first = await agentRequest(harness, token, `/api/v1/artifacts/${artifact.slug}/share`, {
      method: 'POST',
      body: { emails: ['probe@example.invalid'], role: 'viewer' },
    });
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    const pendingId = (first.body as { pending: { id: string } }).pending.id;

    // The same mailbox under a +tag spelling maps onto the open confirmation instead of
    // queueing a second one.
    const variant = await agentRequest(harness, token, `/api/v1/artifacts/${artifact.slug}/share`, {
      method: 'POST',
      body: { emails: ['Probe+x@EXAMPLE.invalid'], role: 'viewer' },
    });
    expect(variant.status, JSON.stringify(variant.body)).toBe(200);
    expect(variant.body).toMatchObject({
      results: [{ email: 'probe+x@example.invalid', status: 'pending_confirmation' }],
      pending: { id: pendingId },
    });

    const view = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/sharing`);
    expect((view.body as { pending_invites: unknown[] }).pending_invites).toHaveLength(1);
    expect(await harness.repo.listGrants(artifact.id)).toHaveLength(0);
  });
});
