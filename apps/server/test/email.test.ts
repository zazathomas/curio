import { describe, expect, it } from 'vitest';
import { EmailService } from '../src/services/email.js';
import { createLogger } from '../src/logger.js';
import { testConfig } from './helpers.js';

const email = new EmailService(testConfig(), createLogger('silent'));

describe('email templates (EM-2, EM-3)', () => {
  it('never embeds artifact content, raw tokens, or tracking pixels', () => {
    const invitation = email.invitation({
      to: 'invitee@example.com',
      inviterEmail: 'owner@example.com',
      title: 'Deploy review',
      type: 'text/markdown',
      role: 'viewer',
      expiresAt: Date.now() + 86_400_000,
      artifactUrl: 'http://localhost:3000/auth/verify?token=abc',
      reportUrl: 'http://localhost:3000/.well-known/security.txt',
    });
    expect(invitation.kind).toBe('invitation');
    expect(invitation.text).toContain('Deploy review');
    expect(invitation.text).toContain('owner@example.com');
    expect(invitation.text).not.toContain('<script');
    // No remote images / tracking pixels in HTML.
    expect(invitation.html).not.toMatch(/<img/i);
    expect(invitation.html).not.toMatch(/https?:\/\/(?!localhost)[^"']*\.(png|gif|jpg)/i);
    expect(invitation.html).not.toContain('<iframe');

    const tokenCreated = email.tokenCreated({
      to: 'owner@example.com',
      tokenName: 'claude-code',
      scopes: ['curio:read', 'curio:write'],
      expiresAt: null,
    });
    expect(tokenCreated.text).toContain('claude-code');
    // Token receipt emails never include the secret value.
    expect(tokenCreated.text).not.toMatch(/curio_[A-Za-z0-9_-]{8}_[A-Za-z0-9_-]{10,}/);

    const magic = email.magicLink({
      to: 'someone@example.com',
      link: 'http://localhost:3000/auth/verify?token=single-use',
      ttlMinutes: 15,
      purpose: 'signin',
    });
    expect(magic.text).toContain('http://localhost:3000/auth/verify');
    expect(magic.text).toContain('expires in 15 minutes');
    expect(magic.html).not.toMatch(/<img/i);

    const confirmation = email.pendingConfirmation({
      to: 'owner@example.com',
      confirmationUrl: 'http://localhost:3000/confirm/abc',
      code: 'ABC-123',
      summary: 'Share "Deploy review" with teammate@example.com as viewer',
      expiresAt: Date.now() + 3600_000,
    });
    expect(confirmation.text).toContain('ABC-123');
    expect(confirmation.text).toContain('http://localhost:3000/confirm/abc');
    expect(confirmation.html).not.toMatch(/<img/i);
  });

  it('escapes user-controlled metadata in HTML', () => {
    const message = email.invitation({
      to: 'invitee@example.com',
      inviterEmail: 'owner@example.com',
      title: '<img src=x onerror=alert(1)>',
      type: 'text/html',
      role: 'viewer',
      expiresAt: Date.now(),
      artifactUrl: 'http://localhost:3000/a/x',
      reportUrl: 'http://localhost:3000/.well-known/security.txt',
    });
    // The dangerous markup is escaped: no live <img> tag is emitted.
    expect(message.html).not.toContain('<img');
    expect(message.html).not.toContain('onerror=alert(1)>');
    expect(message.html).toContain('&lt;img');
  });

  it('falls back to stdout transport when SMTP is not configured', async () => {
    expect(email.enabled).toBe(false);
    const result = await email.send(
      email.tokenRevoked({ to: 'owner@example.com', tokenName: 'old token' }),
    );
    expect(result).toEqual({ delivered: false, transport: 'stdout' });
  });
});
