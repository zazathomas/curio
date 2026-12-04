/**
 * AD-2 reconciliation must tell affected owners what changed.
 *
 * Tightening POLICY_PUBLIC_LINKS or POLICY_EMAIL_DOMAINS rewrites state, writes audit
 * rows, and (this suite) notifies each affected artifact owner. Notices are metadata only
 * (EM-3): titles, slugs, and the reason, never artifact content.
 */

import { afterEach, describe, expect, it } from 'vitest';
import { createHarness, type Harness } from './helpers.js';
import { createArtifact, webRequest, signIn } from './support.js';
import { EmailService } from '../src/services/email.js';
import { createLogger, type Logger } from '../src/logger.js';
import { testConfig } from './helpers.js';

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

/** Owner-notification lines (`policy_notice …`) from the captured structured logs. */
function notices(lines: string[]): string[] {
  return lines.filter((line) => line.startsWith('policy_notice '));
}

describe('policy reconciliation notifies affected owners (AD-2)', () => {
  it('notifies the owner when POLICY_PUBLIC_LINKS is tightened', async () => {
    const { logger, lines } = capturingLogger();
    harness = await createHarness({
      env: { POLICY_PUBLIC_LINKS: 'true', OPERATOR_EMAILS: 'policy-ops@example.com' },
      logger,
    });
    const ops = await signIn(harness, 'policy-ops@example.com');
    const owner = await signIn(harness, 'public-owner@example.com');
    const artifact = await createArtifact(harness, owner, { title: 'Public report' });

    const published = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/public`, {
      method: 'POST',
      body: { public: true },
    });
    expect(published.status, JSON.stringify(published.body)).toBe(200);
    expect((await harness.repo.findArtifactBySlug(artifact.slug))?.public).toBe(true);

    const tightened = await webRequest(harness, ops, '/api/v1/admin/policies', {
      method: 'PUT',
      body: { POLICY_PUBLIC_LINKS: false },
    });
    expect(tightened.status, JSON.stringify(tightened.body)).toBe(200);
    const reconciliation = (tightened.body as {
      reconciliation: { publicArtifactsUnpublished: number; ownersNotified: number; notes: string[] };
    }).reconciliation;
    expect(reconciliation.publicArtifactsUnpublished).toBe(1);
    expect(reconciliation.ownersNotified).toBe(1);

    // The owner heard about it, and the notice names reason + artifact (no content).
    const sent = notices(lines);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain('public-owner@example.com');
    expect(sent[0]).toContain(artifact.slug);
    expect(sent[0]).toContain('public link');
    expect(sent[0]).not.toContain('Regression doc');

    // State and audit are unchanged by the notifier.
    expect((await harness.repo.findArtifactBySlug(artifact.slug))?.public).toBe(false);
    expect(await harness.repo.listAudit({ action: 'policy.public_link_reconciled' })).toHaveLength(1);
  });

  it('notifies the owner when POLICY_EMAIL_DOMAINS expires pending invites', async () => {
    const { logger, lines } = capturingLogger();
    harness = await createHarness({ env: { OPERATOR_EMAILS: 'domain-ops@example.com' }, logger });
    const ops = await signIn(harness, 'domain-ops@example.com');
    const owner = await signIn(harness, 'invite-owner@example.com');
    const artifact = await createArtifact(harness, owner, { title: 'Invite doc' });

    // No domain policy yet, so an outside address can be invited.
    const invited = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/share`, {
      method: 'POST',
      body: { emails: ['someone@external.test'], role: 'viewer' },
    });
    expect(invited.status, JSON.stringify(invited.body)).toBe(200);
    expect(notices(lines)).toHaveLength(0);

    const tightened = await webRequest(harness, ops, '/api/v1/admin/policies', {
      method: 'PUT',
      body: { POLICY_EMAIL_DOMAINS: ['example.com'] },
    });
    expect(tightened.status, JSON.stringify(tightened.body)).toBe(200);
    const reconciliation = (tightened.body as {
      reconciliation: { invitesExpired: number; ownersNotified: number };
    }).reconciliation;
    expect(reconciliation.invitesExpired).toBe(1);
    expect(reconciliation.ownersNotified).toBe(1);

    const sent = notices(lines);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain('invite-owner@example.com');
    expect(sent[0]).toContain('someone@external.test');
    expect(sent[0]).toContain('POLICY_EMAIL_DOMAINS');
  });

  it('renders the policy notice as metadata only', () => {
    const message = new EmailService(testConfig(), createLogger('silent')).policyNotice({
      to: 'owner@example.com',
      title: 'Deploy review',
      slug: 'deploy-review',
      changes: ['2 pending invite(s) expired because POLICY_EMAIL_DOMAINS tightened.'],
      artifactUrl: 'http://localhost:3000/a/deploy-review',
    });
    expect(message.kind).toBe('policy_change');
    expect(message.text).toContain('Deploy review');
    expect(message.text).toContain('POLICY_EMAIL_DOMAINS');
    expect(message.html).not.toMatch(/<img/i);
    expect(message.html).not.toContain('<script');
  });
});
