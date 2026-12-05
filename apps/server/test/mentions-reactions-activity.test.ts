/**
 * M25 — `@mentions`, allowlisted reactions, and the unified activity timeline.
 *
 * Invariants under test: mention notifications are metadata-only (EM-3), reactions are
 * idempotent and refused on public links (CO-3), and the timeline is ordered, read-gated,
 * and content-free.
 */

import { afterEach, describe, expect, it } from 'vitest';
import { createHarness, testConfig, type Harness } from './helpers.js';
import { agentRequest, createArtifact, grant, mintToken, signIn, webRequest, type Session } from './support.js';
import { EmailService } from '../src/services/email.js';
import type { Logger } from '../src/logger.js';
import { aggregateReactions } from '../src/services/reactions.js';
import { extractMentions } from '../src/services/mentions.js';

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
  expect(response.status).toBe(200);
}

async function addComment(
  h: Harness,
  session: Session,
  slug: string,
  body: string,
): Promise<Awaited<ReturnType<typeof webRequest>>> {
  return webRequest(h, session, `/api/v1/artifacts/${slug}/comments`, { method: 'POST', body: { body } });
}

describe('M25 mentions', () => {
  it('parses email and group tokens without double-counting', () => {
    const tokens = extractMentions(
      'ping @dana@example.com and @engineering, cc @dana@example.com — also @not-an-address and mail me at a@b.co',
    );
    expect(tokens).toEqual([
      { kind: 'email', value: 'dana@example.com' },
      { kind: 'group', value: 'engineering' },
      { kind: 'group', value: 'not-an-address' },
    ]);
  });

  it('notifies a mentioned grantee with metadata only and records the mention', async () => {
    const capture = capturingLogger();
    harness = await createHarness({ logger: capture.logger });
    const owner = await signIn(harness, 'mention-owner@example.com');
    const artifact = await createArtifact(harness, owner);
    await grant(harness, artifact.id, 'mention-grantee@example.com', 'contributor');
    const grantee = await signIn(harness, 'mention-grantee@example.com');
    await optIn(harness, grantee);

    const secretish = 'internal-only sentence about the roadmap';
    const posted = await addComment(
      harness,
      owner,
      artifact.slug,
      `@mention-grantee@example.com please review: ${secretish}`,
    );
    expect(posted.status, JSON.stringify(posted.body)).toBe(201);
    const comment = (posted.body as { comment: { id: string; mentions: { principal_kind: string; principal: string }[] } })
      .comment;
    expect(comment.mentions).toEqual([{ principal_kind: 'email', principal: 'mention-grantee@example.com' }]);

    const rows = await harness.repo.listMentions(comment.id);
    expect(rows).toEqual([
      { commentId: comment.id, principalKind: 'email', principal: 'mention-grantee@example.com' },
    ]);

    const attempts = capture.lines.filter((line) => line.startsWith('mention_notification '));
    expect(attempts).toHaveLength(1);
    expect(attempts[0]).toContain('mention-grantee@example.com');
    // EM-3: no comment body anywhere in the notification path.
    expect(capture.lines.join('\n')).not.toContain(secretish);

    const audit = await harness.repo.listAudit({ artifactId: artifact.id, action: 'comment.mentioned' });
    expect(audit).toHaveLength(1);
    expect(audit[0]?.details).toMatchObject({ count: 1 });
    expect(JSON.stringify(audit[0]?.details)).not.toContain(secretish);
  });

  it('ignores mentions of people who cannot see the artifact', async () => {
    const capture = capturingLogger();
    harness = await createHarness({ logger: capture.logger });
    const owner = await signIn(harness, 'mention-stranger-owner@example.com');
    const artifact = await createArtifact(harness, owner);
    const stranger = await signIn(harness, 'stranger@example.com');
    await optIn(harness, stranger);

    const posted = await addComment(harness, owner, artifact.slug, '@stranger@example.com look at this');
    expect(posted.status).toBe(201);
    const comment = (posted.body as { comment: { id: string; mentions: unknown[] } }).comment;
    expect(comment.mentions).toEqual([]);
    expect(await harness.repo.listMentions(comment.id)).toEqual([]);
    expect(capture.lines.filter((line) => line.startsWith('mention_notification '))).toHaveLength(0);
  });

  it('resolves a group mention to its members', async () => {
    const capture = capturingLogger();
    harness = await createHarness({ logger: capture.logger });
    const owner = await signIn(harness, 'mention-group-owner@example.com');
    const artifact = await createArtifact(harness, owner);
    const groupId = crypto.randomUUID();
    await harness.repo.insertGroup({
      id: groupId,
      name: 'sre',
      externalId: null,
      source: 'local',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
    await harness.repo.upsertGrant({
      id: crypto.randomUUID(),
      artifactId: artifact.id,
      folderId: null,
      principalKind: 'group',
      principal: groupId,
      role: 'viewer',
      status: 'active',
      invitedBy: owner.userId,
      invitedAt: Date.now(),
      acceptedAt: Date.now(),
      expiresAt: null,
    });
    const member = await signIn(harness, 'sre-member@example.com');
    await optIn(harness, member);
    await harness.repo.addGroupMember({ groupId, userId: member.userId, addedAt: Date.now() });

    const posted = await addComment(harness, owner, artifact.slug, '@sre heads up');
    const comment = (posted.body as { comment: { id: string; mentions: { principal_kind: string; principal: string }[] } })
      .comment;
    expect(comment.mentions).toEqual([{ principal_kind: 'group', principal: 'sre' }]);
    expect(capture.lines.filter((line) => line.startsWith('mention_notification '))).toHaveLength(1);
  });

  it('serves `@` autocomplete from real principals and denies outside callers', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'mentionables-owner@example.com');
    const artifact = await createArtifact(harness, owner);
    await grant(harness, artifact.id, 'mentionables-grantee@example.com', 'viewer');

    const list = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/mentionables`);
    expect(list.status).toBe(200);
    const body = list.body as { emails: string[]; groups: string[] };
    expect(body.emails).toContain('mentionables-owner@example.com');
    expect(body.emails).toContain('mentionables-grantee@example.com');

    const outsider = await signIn(harness, 'mentionables-out@example.com');
    const denied = await webRequest(harness, outsider, `/api/v1/artifacts/${artifact.slug}/mentionables`);
    expect(denied.status).toBe(403);
  });

  it('keeps mention email templates free of comment text', () => {
    const email = new EmailService(testConfig(), capturingLogger().logger);
    const message = email.mentionNotification({
      to: 'grantee@example.com',
      title: 'Quarterly review',
      slug: 'quarterly-review-1234',
      mentionerEmail: 'owner@example.com',
      role: 'contributor',
      artifactUrl: 'http://localhost:3000/a/quarterly-review-1234',
    });
    expect(message.kind).toBe('mention_notification');
    expect(message.subject).toContain('owner@example.com');
    expect(message.text).toContain('http://localhost:3000/a/quarterly-review-1234');
    expect(message.text).toContain('not included in email');
    expect(message.html).not.toContain('<img');
  });
});

describe('M25 reactions', () => {
  it('toggles idempotently and aggregates counts per emoji', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'react-owner@example.com');
    const artifact = await createArtifact(harness, owner);
    await grant(harness, artifact.id, 'react-viewer@example.com', 'viewer');
    const viewer = await signIn(harness, 'react-viewer@example.com');

    const posted = await addComment(harness, owner, artifact.slug, 'Ship it?');
    const commentId = (posted.body as { comment: { id: string } }).comment.id;

    const first = await webRequest(harness, viewer, `/api/v1/artifacts/${artifact.slug}/comments/${commentId}/reactions`, {
      method: 'POST',
      body: { emoji: '👍' },
    });
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect((first.body as { reactions: { emoji: string; count: number; mine: boolean }[] }).reactions).toEqual([
      { emoji: '👍', count: 1, mine: true },
    ]);

    const again = await webRequest(harness, viewer, `/api/v1/artifacts/${artifact.slug}/comments/${commentId}/reactions`, {
      method: 'POST',
      body: { emoji: '👍' },
    });
    expect((again.body as { reactions: { count: number }[] }).reactions[0]?.count).toBe(1);

    const ownerReact = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/comments/${commentId}/reactions`, {
      method: 'POST',
      body: { emoji: '👍' },
    });
    expect((ownerReact.body as { reactions: { count: number; mine: boolean }[] }).reactions[0]).toMatchObject({
      count: 2,
      mine: true,
    });

    const removed = await webRequest(
      harness,
      viewer,
      `/api/v1/artifacts/${artifact.slug}/comments/${commentId}/reactions/${encodeURIComponent('👍')}`,
      { method: 'DELETE' },
    );
    expect(removed.status).toBe(200);
    expect((removed.body as { reactions: { count: number; mine: boolean }[] }).reactions[0]).toMatchObject({
      count: 1,
      mine: false,
    });

    // The comment list carries the aggregated chips.
    const listed = await webRequest(harness, viewer, `/api/v1/artifacts/${artifact.slug}/comments`);
    const comment = (listed.body as { comments: { id: string; reactions: { emoji: string; count: number }[] }[] }).comments.find(
      (entry) => entry.id === commentId,
    );
    expect(comment?.reactions).toEqual([{ emoji: '👍', count: 1, mine: false }]);
  });

  it('rejects emoji outside the allowlist and refuses reactions on public links', async () => {
    harness = await createHarness({ env: { POLICY_PUBLIC_LINKS: 'true' } });
    const owner = await signIn(harness, 'react-public-owner@example.com');
    const artifact = await createArtifact(harness, owner);
    const posted = await addComment(harness, owner, artifact.slug, 'hello');
    const commentId = (posted.body as { comment: { id: string } }).comment.id;

    const notAllowed = await webRequest(
      harness,
      owner,
      `/api/v1/artifacts/${artifact.slug}/comments/${commentId}/reactions`,
      { method: 'POST', body: { emoji: '💩' } },
    );
    expect(notAllowed.status).toBe(400);

    const published = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/public`, {
      method: 'POST',
      body: { public: true },
    });
    expect(published.status).toBe(200);
    const denied = await webRequest(
      harness,
      owner,
      `/api/v1/artifacts/${artifact.slug}/comments/${commentId}/reactions`,
      { method: 'POST', body: { emoji: '👍' } },
    );
    expect(denied.status).toBe(400);
    expect(String((denied.body as { message: string }).message)).toContain('public link');
  });

  it('restricts 🚫 to human owners, editors, and the author of the triggering comment', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'cancel-owner@example.com');
    const artifact = await createArtifact(harness, owner);
    await grant(harness, artifact.id, 'cancel-editor@example.com', 'editor');
    await grant(harness, artifact.id, 'cancel-author@example.com', 'contributor');
    await grant(harness, artifact.id, 'cancel-bystander@example.com', 'contributor');
    await grant(harness, artifact.id, 'cancel-viewer@example.com', 'viewer');
    const editor = await signIn(harness, 'cancel-editor@example.com');
    const author = await signIn(harness, 'cancel-author@example.com');
    const bystander = await signIn(harness, 'cancel-bystander@example.com');
    const viewer = await signIn(harness, 'cancel-viewer@example.com');
    // Minted for the artifact owner, so the token itself holds the owner role.
    const agentToken = await mintToken(harness, owner.userId, ['curio:read', 'curio:comment']);

    // A typical trigger: a contributor asks the agent for a change.
    const posted = await addComment(harness, author, artifact.slug, '@agent please tidy this up');
    const commentId = (posted.body as { comment: { id: string } }).comment.id;
    const reactions = `/api/v1/artifacts/${artifact.slug}/comments/${commentId}/reactions`;
    const h = harness;
    const cancel = (session: Session) =>
      webRequest(h, session, reactions, { method: 'POST', body: { emoji: '🚫' } });

    for (const [label, session] of [
      ['owner', owner],
      ['editor', editor],
      ['author', author],
    ] as const) {
      const allowed = await cancel(session);
      expect(allowed.status, `${label}: ${JSON.stringify(allowed.body)}`).toBe(200);
    }
    for (const [label, session] of [
      ['non-author contributor', bystander],
      ['read-only viewer', viewer],
    ] as const) {
      const denied = await cancel(session);
      expect(denied.status, label).toBe(403);
      expect((denied.body as { error: string }).error).toBe('access_denied');
    }
    const agentDenied = await agentRequest(harness, agentToken, reactions, { method: 'POST', body: { emoji: '🚫' } });
    expect(agentDenied.status).toBe(403);
    expect((agentDenied.body as { error: string }).error).toBe('access_denied');

    // Only the three permitted humans have a 🚫 row.
    const rows = await harness.repo.listReactions([commentId]);
    expect(rows.filter((row) => row.emoji === '🚫').map((row) => row.userId).sort()).toEqual(
      [owner.userId, editor.userId, author.userId].sort(),
    );

    // General reactions stay open to anyone who can read comments...
    const thumbsUp = await webRequest(harness, viewer, reactions, { method: 'POST', body: { emoji: '👍' } });
    expect(thumbsUp.status).toBe(200);
    // ...and the daemon's status markers still work through an agent token.
    for (const emoji of ['👀', '✅', '❌']) {
      const status = await agentRequest(harness, agentToken, reactions, { method: 'POST', body: { emoji } });
      expect(status.status, emoji).toBe(200);
    }

    // Whoever placed a 🚫 can still take their own one back.
    const removed = await webRequest(harness, editor, `${reactions}/${encodeURIComponent('🚫')}`, {
      method: 'DELETE',
    });
    expect(removed.status).toBe(200);
    expect((removed.body as { reactions: { emoji: string; count: number; mine: boolean }[] }).reactions).toEqual(
      expect.arrayContaining([expect.objectContaining({ emoji: '🚫', count: 2, mine: false })]),
    );
  });

  it('answers 400, never a URIError 500, to a malformed percent-encoded emoji on DELETE', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'malformed-emoji-owner@example.com');
    const artifact = await createArtifact(harness, owner);
    const posted = await addComment(harness, owner, artifact.slug, 'hello');
    const commentId = (posted.body as { comment: { id: string } }).comment.id;
    const reactions = `/api/v1/artifacts/${artifact.slug}/comments/${commentId}/reactions`;
    const added = await webRequest(harness, owner, reactions, { method: 'POST', body: { emoji: '👍' } });
    expect(added.status).toBe(200);

    // Hono leaves malformed sequences undecoded; none of them can name an allowlisted emoji.
    const malformed = ['%', '%ZZ', '%E0%A4%A', '%F0%9F%91%8D%', encodeURIComponent(encodeURIComponent('👍'))];
    for (const suffix of malformed) {
      const response = await webRequest(harness, owner, `${reactions}/${suffix}`, { method: 'DELETE' });
      expect(response.status, suffix).toBe(400);
      expect((response.body as { error: string }).error, suffix).toBe('invalid_request');
    }

    // The well-formed route still removes the caller's reaction.
    const removed = await webRequest(harness, owner, `${reactions}/${encodeURIComponent('👍')}`, {
      method: 'DELETE',
    });
    expect(removed.status).toBe(200);
    expect((removed.body as { reactions: unknown[] }).reactions).toEqual([]);
  });

  it('aggregates reaction rows into chips deterministically', () => {
    const chips = aggregateReactions(
      [
        { commentId: 'c', userId: 'u1', emoji: '👍' },
        { commentId: 'c', userId: 'u2', emoji: '👍' },
        { commentId: 'c', userId: 'u2', emoji: '🚀' },
      ],
      'u1',
    );
    expect(chips).toEqual([
      { emoji: '👍', count: 2, mine: true },
      { emoji: '🚀', count: 1, mine: false },
    ]);
  });
});

describe('M25 activity timeline', () => {
  it('lists version, proposal, comment, and access events newest first without content', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'activity-owner@example.com');
    const artifact = await createArtifact(harness, owner);
    const bodyText = 'a very identifiable sentence';

    await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}`, {
      method: 'PUT',
      body: { content: `# v2 ${bodyText}\n`, parent_version: 1 },
    });
    await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/proposals`, {
      method: 'POST',
      body: { title: 'Tidy copy', content: '# v3 proposed\n' },
    });
    await addComment(harness, owner, artifact.slug, bodyText);
    await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/share`, {
      method: 'POST',
      body: { emails: ['activity-grantee@example.com'], role: 'viewer' },
    });

    const timeline = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/activity?limit=50`);
    expect(timeline.status).toBe(200);
    const entries = (timeline.body as { entries: { kind: string; summary: string; at: number }[] }).entries;
    const kinds = new Set(entries.map((entry) => entry.kind));
    expect(kinds.has('version')).toBe(true);
    expect(kinds.has('proposal')).toBe(true);
    expect(kinds.has('comment')).toBe(true);
    expect(kinds.has('access')).toBe(true);
    // Newest first.
    for (let index = 1; index < entries.length; index += 1) {
      expect(entries[index - 1]!.at).toBeGreaterThanOrEqual(entries[index]!.at);
    }
    // No artifact or comment content leaks into the feed.
    expect(JSON.stringify(entries)).not.toContain(bodyText);
    const counts = (timeline.body as { counts: Record<string, number> }).counts;
    expect(counts.version).toBeGreaterThanOrEqual(1);
    expect(counts.access).toBeGreaterThanOrEqual(1);
  });

  it('denies the timeline to callers without read access', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'activity-secret-owner@example.com');
    const artifact = await createArtifact(harness, owner);
    const outsider = await signIn(harness, 'activity-outsider@example.com');
    const denied = await webRequest(harness, outsider, `/api/v1/artifacts/${artifact.slug}/activity`);
    expect(denied.status).toBe(403);
    expect(JSON.stringify(denied.body)).not.toContain(artifact.slug);
    expect(JSON.stringify(denied.body)).not.toContain('Regression doc');
  });
});
