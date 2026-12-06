/**
 * EM-2 / WEB-6 opt-in comment notifications and notification preferences.
 *
 * The preference is off by default, readable and writable at `/api/v1/preferences`, and a
 * comment only notifies owners/thread participants who opted in. Notifications are
 * metadata only: the comment body never leaves Curio (EM-3).
 */

import { afterEach, describe, expect, it } from 'vitest';
import { createHarness, type Harness } from './helpers.js';
import { createArtifact, grant, signIn, webRequest, type Session } from './support.js';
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

async function optIn(h: Harness, session: Session, enabled = true): Promise<void> {
  const response = await webRequest(h, session, '/api/v1/preferences', {
    method: 'PUT',
    body: { comment_notifications: enabled },
  });
  expect(response.status, JSON.stringify(response.body)).toBe(200);
  expect((response.body as { comment_notifications: boolean }).comment_notifications).toBe(enabled);
}

function notifications(lines: string[]): string[] {
  return lines.filter((line) => line.startsWith('comment_notification '));
}

describe('notification preferences (EM-2, WEB-6)', () => {
  it('defaults comment notifications to off and round-trips the preference', async () => {
    harness = await createHarness();
    const user = await signIn(harness, 'prefs@example.com');

    const initial = await webRequest(harness, user, '/api/v1/preferences');
    expect(initial.status).toBe(200);
    expect((initial.body as { comment_notifications: boolean }).comment_notifications).toBe(false);

    await optIn(harness, user, true);
    const reread = await webRequest(harness, user, '/api/v1/preferences');
    expect((reread.body as { comment_notifications: boolean }).comment_notifications).toBe(true);

    const audit = await harness.repo.listAudit({ action: 'user.preferences_updated' });
    expect(audit).toHaveLength(1);
    expect(audit[0]?.details).toEqual({ comment_notifications: true, request_id: expect.any(String) });
  });

  it('notifies opted-in owners with metadata only and skips opted-out owners', async () => {
    const { logger, lines } = capturingLogger();
    harness = await createHarness({ logger });
    const owner = await signIn(harness, 'notify-owner@example.com');
    const commenter = await signIn(harness, 'notify-commenter@example.com');
    const artifact = await createArtifact(harness, owner, { title: 'Notify doc' });
    await grant(harness, artifact.id, commenter.email, 'contributor');

    // Owner opted out (default): a comment produces no notification.
    const first = await webRequest(harness, commenter, `/api/v1/artifacts/${artifact.slug}/comments`, {
      method: 'POST',
      body: { body: 'Opted-out owner sees nothing.' },
    });
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    expect(notifications(lines)).toHaveLength(0);

    await optIn(harness, owner, true);
    const second = await webRequest(harness, commenter, `/api/v1/artifacts/${artifact.slug}/comments`, {
      method: 'POST',
      body: { body: 'Secret body text that must stay in Curio.' },
    });
    expect(second.status, JSON.stringify(second.body)).toBe(201);

    const sent = notifications(lines);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain('notify-owner@example.com');
    expect(sent[0]).toContain(artifact.slug);
    // EM-3: metadata only — no comment body, no artifact content in the notice.
    expect(sent.join('\n')).not.toContain('Secret body text');
    expect(sent.join('\n')).not.toContain('Regression doc');
  });

  it('notifies the parent comment author on a reply, never the author themself', async () => {
    const { logger, lines } = capturingLogger();
    harness = await createHarness({ logger });
    const owner = await signIn(harness, 'reply-owner@example.com');
    const teammate = await signIn(harness, 'reply-teammate@example.com');
    const other = await signIn(harness, 'reply-other@example.com');
    const artifact = await createArtifact(harness, owner, { title: 'Reply doc' });
    for (const session of [teammate, other]) await grant(harness, artifact.id, session.email, 'contributor');
    // Teammate opts in; the owner stays opted out.
    await optIn(harness, teammate, true);

    const parent = await webRequest(harness, teammate, `/api/v1/artifacts/${artifact.slug}/comments`, {
      method: 'POST',
      body: { body: 'Opening the thread.' },
    });
    expect(parent.status, JSON.stringify(parent.body)).toBe(201);
    const parentId = (parent.body as { comment: { id: string } }).comment.id;
    expect(notifications(lines)).toHaveLength(0);

    // Someone else replies: the opted-in teammate hears about it once.
    const reply = await webRequest(harness, other, `/api/v1/artifacts/${artifact.slug}/comments`, {
      method: 'POST',
      body: { body: 'Replying here.', parent_id: parentId },
    });
    expect(reply.status, JSON.stringify(reply.body)).toBe(201);
    const sent = notifications(lines);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain('reply-teammate@example.com');

    // The teammate replies in their own thread: no self-notification.
    const selfReply = await webRequest(harness, teammate, `/api/v1/artifacts/${artifact.slug}/comments`, {
      method: 'POST',
      body: { body: 'Adding my own note.', parent_id: parentId },
    });
    expect(selfReply.status).toBe(201);
    expect(notifications(lines)).toHaveLength(1);
  });

  it('renders the comment notification without the comment body', () => {
    const message = new EmailService(testConfig(), createLogger('silent')).commentNotification({
      to: 'owner@example.com',
      title: 'Notify doc',
      slug: 'notify-doc',
      authorEmail: 'commenter@example.com',
      version: 3,
      reply: true,
      anchorKind: 'markdown_heading',
      artifactUrl: 'http://localhost:3000/a/notify-doc',
    });
    expect(message.kind).toBe('comment_notification');
    expect(message.text).toContain('commenter@example.com');
    expect(message.text).toContain('v3');
    expect(message.text).toContain('markdown heading');
    expect(message.text).not.toContain('{{comment');
    expect(message.html).not.toMatch(/<img/i);
  });
});
