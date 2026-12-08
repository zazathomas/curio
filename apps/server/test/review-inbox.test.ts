/**
 * Personal review inbox (`GET /api/v1/inbox`, `DELETE /api/v1/inbox/mentions/:id`) and the
 * exact comment-thread read (`GET /api/v1/artifacts/:slug/comments/:id/thread`).
 *
 * Invariants under test: eligibility follows the viewer's current permissions (direct,
 * alias, group, and folder grants), only reviewable proposals and live own confirmations
 * appear, mention dismissals are personal and idempotent, threads leave the inbox as soon
 * as any ancestor resolves, paging is a deterministic keyset, and an exact thread read can
 * never return another artifact's comments or a public-link thread.
 */

import { sql } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { createHarness, jsonRequest, type Harness } from './helpers.js';
import { agentRequest, createArtifact, grant, mintToken, signIn, webRequest, type Session } from './support.js';

let harness: Harness | undefined;
afterEach(async () => {
  if (harness) await harness.close();
  harness = undefined;
});

interface InboxItem {
  kind: 'mention' | 'proposal' | 'confirmation';
  id: string;
  created_at: number;
  artifact_slug: string | null;
  artifact_title: string | null;
  label: string;
  reason: string;
  url: string;
  actor_email: string | null;
  actor_via: string | null;
  expires_at: number | null;
}

interface InboxPage {
  items: InboxItem[];
  next_cursor: string | null;
}

async function inbox(
  h: Harness,
  session: Session,
  query = '',
): Promise<{ status: number; page: InboxPage; headers: Headers; text: string }> {
  const response = await webRequest(h, session, `/api/v1/inbox${query ? `?${query}` : ''}`);
  return {
    status: response.status,
    page: response.body as InboxPage,
    headers: response.headers,
    text: response.text,
  };
}

async function addComment(
  h: Harness,
  session: Session,
  slug: string,
  body: string,
  parentId?: string,
): Promise<{ id: string }> {
  const posted = await webRequest(h, session, `/api/v1/artifacts/${slug}/comments`, {
    method: 'POST',
    body: { body, ...(parentId ? { parent_id: parentId } : {}) },
  });
  expect(posted.status, JSON.stringify(posted.body)).toBe(201);
  return { id: (posted.body as { comment: { id: string } }).comment.id };
}

async function webProposal(h: Harness, session: Session, slug: string, title: string): Promise<{ id: string }> {
  const posted = await webRequest(h, session, `/api/v1/artifacts/${slug}/proposals`, {
    method: 'POST',
    body: { title, content: `# ${title}\nproposed-body-marker\n` },
  });
  expect(posted.status, JSON.stringify(posted.body)).toBe(201);
  return { id: (posted.body as { proposal: { id: string } }).proposal.id };
}

async function agentProposal(h: Harness, token: string, slug: string, title: string): Promise<{ id: string }> {
  const posted = await agentRequest(h, token, `/api/v1/artifacts/${slug}/proposals`, {
    method: 'POST',
    body: { title, content: `# ${title}\nagent-body-marker\n` },
  });
  expect(posted.status, JSON.stringify(posted.body)).toBe(201);
  return { id: (posted.body as { proposal: { id: string } }).proposal.id };
}

/** Queue an agent share that policy gates behind a confirmation; returns the pending action. */
async function queueConfirmation(
  h: Harness,
  token: string,
  title: string,
): Promise<{ artifactId: string; id: string }> {
  const created = await agentRequest(h, token, '/api/v1/artifacts', {
    method: 'POST',
    body: { title, type: 'text/markdown', content: '# v1\n' },
  });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const slug = String((created.body as { slug: string }).slug);
  const share = await agentRequest(h, token, `/api/v1/artifacts/${slug}/share`, {
    method: 'POST',
    body: { emails: ['inbox-reader@example.com'], role: 'viewer' },
  });
  expect(share.status, JSON.stringify(share.body)).toBe(200);
  const pending = (share.body as { pending?: { id: string } }).pending;
  expect(pending?.id).toBeTruthy();
  return { artifactId: (await h.repo.findArtifactBySlug(slug))!.id, id: pending!.id };
}

async function addGroup(h: Harness, name: string, memberIds: string[]): Promise<string> {
  const groupId = crypto.randomUUID();
  await h.repo.insertGroup({
    id: groupId,
    name,
    externalId: null,
    source: 'local',
    createdAt: Date.now(),
    updatedAt: Date.now(),
  });
  for (const userId of memberIds) {
    await h.repo.addGroupMember({ groupId, userId, addedAt: Date.now() });
  }
  return groupId;
}

async function grantGroup(h: Harness, artifactId: string, groupId: string, role: string): Promise<void> {
  await h.repo.upsertGrant({
    id: crypto.randomUUID(),
    artifactId,
    folderId: null,
    principalKind: 'group',
    principal: groupId,
    role,
    status: 'active',
    invitedBy: null,
    invitedAt: Date.now(),
    acceptedAt: Date.now(),
    expiresAt: null,
  });
}

/** Let `Date.now()`-stamped rows (proposals, confirmations) sort deterministically. */
async function tick(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 5));
}

function kinds(page: InboxPage): string[] {
  return page.items.map((item) => item.kind);
}

describe('GET /api/v1/inbox', () => {
  it('combines mentions, reviewable proposals, and live confirmations newest first with reasons and exact links', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'inbox-owner@example.com');
    const editor = await signIn(harness, 'inbox-editor@example.com');
    const contributor = await signIn(harness, 'inbox-contrib@example.com');
    const artifact = await createArtifact(harness, owner, { title: 'Roadmap' });
    await grant(harness, artifact.id, editor.email, 'editor');
    await grant(harness, artifact.id, contributor.email, 'contributor');
    const agent = await mintToken(harness, owner.userId, ['curio:read', 'curio:write', 'curio:share']);

    const mention = await addComment(harness, contributor, artifact.slug, `@${editor.email} please review the roadmap`);
    await tick();
    const webProposalId = (await webProposal(harness, contributor, artifact.slug, 'Tidy copy')).id;
    await tick();
    const ownProposalId = (await webProposal(harness, owner, artifact.slug, 'Owner draft')).id;
    await tick();
    const agentProposalId = (await agentProposal(harness, agent, artifact.slug, 'Agent tidy')).id;
    await tick();
    const confirmation = await queueConfirmation(harness, agent, 'Share gate doc');
    await tick();
    // Ordinary edits never enter the inbox.
    const edit = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}`, {
      method: 'PUT',
      body: { content: '# Roadmap v2\n', parent_version: 1 },
    });
    expect(edit.status, JSON.stringify(edit.body)).toBe(200);

    const ownerPage = await inbox(harness, owner);
    expect(ownerPage.status, ownerPage.text).toBe(200);
    expect(ownerPage.headers.get('cache-control')).toBe('no-store');
    expect(kinds(ownerPage.page)).toEqual(['confirmation', 'proposal', 'proposal']);
    const [confirmationItem, agentItem, webItem] = ownerPage.page.items;
    expect(confirmationItem).toMatchObject({
      kind: 'confirmation',
      id: confirmation.id,
      artifact_slug: (await harness.repo.findArtifactById(confirmation.artifactId))!.slug,
      url: `/confirm/${confirmation.id}`,
      actor_via: 'agent',
    });
    expect(confirmationItem!.expires_at).toBeGreaterThan(Date.now());
    expect(confirmationItem!.reason).toMatch(/approve or deny/i);
    // The viewer's own agent submission needs their review; their own browser submission does not.
    expect(agentItem).toMatchObject({ kind: 'proposal', id: agentProposalId, artifact_slug: artifact.slug, label: 'Agent tidy' });
    expect(agentItem!.reason).toMatch(/your agent proposed/i);
    expect(agentItem!.url).toBe(`/a/${artifact.slug}?proposals=1&proposal=${agentProposalId}`);
    expect(webItem).toMatchObject({ kind: 'proposal', id: webProposalId, actor_email: contributor.email, actor_via: 'web' });
    expect(webItem!.reason).toContain(contributor.email);
    expect(ownerPage.page.items.map((item) => item.id)).not.toContain(ownProposalId);
    // Newest first.
    for (let index = 1; index < ownerPage.page.items.length; index += 1) {
      expect(ownerPage.page.items[index - 1]!.created_at).toBeGreaterThanOrEqual(ownerPage.page.items[index]!.created_at);
    }
    // No comment bodies or proposal payloads travel with the inbox.
    expect(ownerPage.text).not.toContain('proposed-body-marker');
    expect(ownerPage.text).not.toContain('agent-body-marker');
    expect(ownerPage.text).not.toContain('please review the roadmap');

    const editorPage = await inbox(harness, editor);
    expect(editorPage.status).toBe(200);
    expect(kinds(editorPage.page)).toEqual(['proposal', 'proposal', 'proposal', 'mention']);
    const mentionItem = editorPage.page.items.find((item) => item.kind === 'mention');
    expect(mentionItem).toMatchObject({
      id: mention.id,
      artifact_slug: artifact.slug,
      artifact_title: 'Roadmap',
      label: 'Roadmap',
      actor_email: contributor.email,
      actor_via: 'web',
      url: `/a/${artifact.slug}?comment=${mention.id}`,
    });
    expect(mentionItem!.reason).toMatch(/you were mentioned by inbox-contrib@example\.com/i);
    // Everyone else's open proposals are reviewable for an editor; no confirmation is theirs.
    expect(editorPage.page.items.filter((item) => item.kind === 'proposal').map((item) => item.id).sort()).toEqual(
      [webProposalId, ownProposalId, agentProposalId].sort(),
    );

    const contributorPage = await inbox(harness, contributor);
    // A contributor cannot review, and the mention addressed the editor, not them.
    expect(contributorPage.page.items).toEqual([]);
  });

  it('keeps the inbox isolated per actor and refuses agents and anonymous callers', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'iso-owner@example.com');
    const dana = await signIn(harness, 'iso-dana@example.com');
    const outsider = await signIn(harness, 'iso-outsider@example.com');
    const artifact = await createArtifact(harness, owner);
    await grant(harness, artifact.id, dana.email, 'viewer');
    const mention = await addComment(harness, owner, artifact.slug, `@${dana.email} look`);

    expect((await inbox(harness, outsider)).page.items).toEqual([]);
    expect((await inbox(harness, dana)).page.items.map((item) => item.id)).toEqual([mention.id]);

    const anonymous = await jsonRequest(harness.app, '/api/v1/inbox');
    expect(anonymous.status).toBe(401);
    expect(JSON.stringify(anonymous.body)).not.toContain(artifact.slug);

    // A token minted for the mentioned user is still an agent credential: never inbox access.
    const token = await mintToken(harness, dana.userId, ['curio:read']);
    const agentRead = await agentRequest(harness, token, '/api/v1/inbox');
    expect(agentRead.status).toBe(403);
    expect((agentRead.body as { error: string }).error).toBe('access_denied');
    const agentDismiss = await agentRequest(harness, token, `/api/v1/inbox/mentions/${mention.id}`, { method: 'DELETE' });
    expect(agentDismiss.status).toBe(403);
    expect((agentDismiss.body as { error: string }).error).toBe('access_denied');
    // The refusal changed nothing.
    expect((await inbox(harness, dana)).page.items.map((item) => item.id)).toEqual([mention.id]);
  });

  it('validates the query string and the cursor', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'validate-owner@example.com');
    for (const query of ['limit=0', 'limit=101', 'limit=abc', 'cursor=', 'foo=1']) {
      const response = await inbox(harness, owner, query);
      expect(response.status, query).toBe(400);
      expect((response.page as unknown as { error: string }).error).toBe('invalid_request');
    }
    const malformed = await inbox(harness, owner, `cursor=${Buffer.from('{"u":"x","i":"y"}').toString('base64url')}`);
    expect(malformed.status).toBe(400);
    expect(await inbox(harness, owner, 'limit=1')).toMatchObject({ status: 200 });
  });

  it('follows role and lock changes for proposals and access changes for everything', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'lock-owner@example.com');
    const editor = await signIn(harness, 'lock-editor@example.com');
    const viewer = await signIn(harness, 'lock-viewer@example.com');
    const contributor = await signIn(harness, 'lock-contrib@example.com');
    const artifact = await createArtifact(harness, owner);
    await grant(harness, artifact.id, editor.email, 'editor');
    await grant(harness, artifact.id, viewer.email, 'viewer');
    await grant(harness, artifact.id, contributor.email, 'contributor');

    const proposal = await webProposal(harness, contributor, artifact.slug, 'Contributor change');
    const editorMention = await addComment(harness, contributor, artifact.slug, `@${editor.email} and @${viewer.email} FYI`);

    // Editors review; viewers only read, so they see the mention but never the proposal.
    expect((await inbox(harness, editor)).page.items.map((item) => item.kind).sort()).toEqual(['mention', 'proposal']);
    expect((await inbox(harness, viewer)).page.items.map((item) => item.id)).toEqual([editorMention.id]);
    expect((await inbox(harness, owner)).page.items.map((item) => item.id)).toEqual([proposal.id]);

    // Proposal lock: only the owner may merge, so the proposal leaves every other inbox.
    const lock = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/proposal-lock`, {
      method: 'POST',
      body: { agent_proposal_lock: true },
    });
    expect(lock.status).toBe(200);
    expect((await inbox(harness, editor)).page.items.map((item) => item.kind)).toEqual(['mention']);
    expect((await inbox(harness, owner)).page.items.map((item) => item.id)).toEqual([proposal.id]);
    const unlock = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/proposal-lock`, {
      method: 'POST',
      body: { agent_proposal_lock: false },
    });
    expect(unlock.status).toBe(200);
    expect((await inbox(harness, editor)).page.items.map((item) => item.kind).sort()).toEqual(['mention', 'proposal']);

    // A downgrade to viewer keeps the mention readable but withdraws review rights.
    await grant(harness, artifact.id, editor.email, 'viewer');
    expect((await inbox(harness, editor)).page.items.map((item) => item.kind)).toEqual(['mention']);

    // Losing access removes everything; regaining it brings the still-open items back.
    const revoked = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/revoke`, {
      method: 'POST',
      body: { emails: [editor.email, viewer.email] },
    });
    expect(revoked.status).toBe(200);
    expect((await inbox(harness, editor)).page.items).toEqual([]);
    expect((await inbox(harness, viewer)).page.items).toEqual([]);
    await grant(harness, artifact.id, editor.email, 'editor');
    expect((await inbox(harness, editor)).page.items.map((item) => item.kind).sort()).toEqual(['mention', 'proposal']);

    // Resolving a proposal retires it from every reviewer's inbox.
    const rejected = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/proposals/${proposal.id}/reject`, {
      method: 'POST',
      body: {},
    });
    expect(rejected.status).toBe(200);
    expect((await inbox(harness, owner)).page.items).toEqual([]);
    expect((await inbox(harness, editor)).page.items.map((item) => item.kind)).toEqual(['mention']);
  });

  it('reaches artifacts through folder grants and group grants', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'folder-owner@example.com');
    const editor = await signIn(harness, 'folder-editor@example.com');
    const member = await signIn(harness, 'group-member@example.com');
    const contributor = await signIn(harness, 'folder-contrib@example.com');
    const artifact = await createArtifact(harness, owner);
    await grant(harness, artifact.id, contributor.email, 'contributor');

    // Folder grant (active) on a folder holding the artifact.
    const folder = await webRequest(harness, owner, '/api/v1/folders', { method: 'POST', body: { name: 'Reviews' } });
    expect(folder.status, JSON.stringify(folder.body)).toBe(201);
    const folderId = (folder.body as { folder: { id: string } }).folder.id;
    const moved = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/folder`, {
      method: 'PATCH',
      body: { folder_id: folderId },
    });
    expect(moved.status, JSON.stringify(moved.body)).toBe(200);
    await harness.repo.upsertFolderGrant({
      id: crypto.randomUUID(),
      folderId,
      principalKind: 'email',
      principal: editor.email,
      role: 'editor',
      status: 'active',
      invitedBy: owner.userId,
      invitedAt: Date.now(),
      expiresAt: null,
    });
    const proposal = await webProposal(harness, contributor, artifact.slug, 'Via folder');
    expect((await inbox(harness, editor)).page.items.map((item) => item.id)).toEqual([proposal.id]);

    // Group grant: every current member reads the artifact and sees mentions of the group.
    const groupId = await addGroup(harness, 'reviewers', [member.userId]);
    await grantGroup(harness, artifact.id, groupId, 'viewer');
    const groupMention = await addComment(harness, contributor, artifact.slug, '@reviewers please look');
    expect((await inbox(harness, member)).page.items).toHaveLength(1);
    expect((await inbox(harness, member)).page.items[0]).toMatchObject({
      kind: 'mention',
      id: groupMention.id,
      artifact_slug: artifact.slug,
    });
    expect((await inbox(harness, member)).page.items[0]!.reason).toMatch(/your group reviewers was mentioned/i);
    // A viewer through a group cannot review proposals.
    expect((await inbox(harness, member)).page.items.map((item) => item.kind)).toEqual(['mention']);

    // Leaving the group ends group-based access immediately.
    await harness.repo.removeGroupMember(groupId, member.userId);
    expect((await inbox(harness, member)).page.items).toEqual([]);
  });

  it('deduplicates co-matching mentions and follows alias and group membership', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'dedup-owner@example.com');
    const dana = await signIn(harness, 'dedup-dana@example.com');
    const artifact = await createArtifact(harness, owner);
    await grant(harness, artifact.id, dana.email, 'contributor');
    await harness.repo.insertAlias({ email: 'dana.alt@example.com', userId: dana.userId, verifiedAt: Date.now() });
    const groupId = await addGroup(harness, 'sre', [dana.userId]);
    await grantGroup(harness, artifact.id, groupId, 'viewer');

    // One comment addressing Dana's primary email, her alias, and her group: one item.
    const both = await addComment(
      harness,
      owner,
      artifact.slug,
      `@${dana.email} @dana.alt@example.com @sre triple ping`,
    );
    const page = await inbox(harness, dana);
    expect(page.page.items.map((item) => item.id)).toEqual([both.id]);
    expect(page.page.items[0]!.reason).toMatch(/you were mentioned by/i);

    // A comment that only names the group still reaches her exactly once.
    const groupOnly = await addComment(harness, owner, artifact.slug, '@sre group ping');
    expect((await inbox(harness, dana)).page.items.map((item) => item.id)).toEqual([groupOnly.id, both.id]);

    // Dropping the alias and the group membership leaves the direct mention alone.
    await harness.repo.deleteAlias(dana.userId, 'dana.alt@example.com');
    await harness.repo.removeGroupMember(groupId, dana.userId);
    let visible = (await inbox(harness, dana)).page.items;
    expect(visible.map((item) => item.id)).toEqual([both.id]);
    expect(visible[0]!.reason).toMatch(/you were mentioned by/i);

    // Revoking the last grant removes the mention: eligibility is current access, not history.
    await harness.repo.revokeGrant(artifact.id, dana.email, Date.now());
    visible = (await inbox(harness, dana)).page.items;
    expect(visible).toEqual([]);
  });

  it('persists dismissals per user, idempotently, and only for mentions the caller receives', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'dismiss-owner@example.com');
    const dana = await signIn(harness, 'dismiss-dana@example.com');
    const chris = await signIn(harness, 'dismiss-chris@example.com');
    const outsider = await signIn(harness, 'dismiss-outsider@example.com');
    const artifact = await createArtifact(harness, owner);
    await grant(harness, artifact.id, dana.email, 'contributor');
    await grant(harness, artifact.id, chris.email, 'contributor');
    const both = await addComment(harness, owner, artifact.slug, `@${dana.email} @${chris.email} hello`);
    const danaOnly = await addComment(harness, owner, artifact.slug, `@${dana.email} only you`);

    const h = harness;
    const dismiss = (session: Session, id: string) =>
      webRequest(h, session, `/api/v1/inbox/mentions/${id}`, { method: 'DELETE' });
    const first = await dismiss(dana, both.id);
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect(first.headers.get('cache-control')).toBe('no-store');
    expect(first.body).toEqual({ ok: true, id: both.id });

    // Personal: Chris still sees the same comment; Dana keeps her other mention.
    expect((await inbox(harness, dana)).page.items.map((item) => item.id)).toEqual([danaOnly.id]);
    expect((await inbox(harness, chris)).page.items.map((item) => item.id)).toEqual([both.id]);

    // Idempotent: repeating the dismissal succeeds and stores exactly one row.
    const again = await dismiss(dana, both.id);
    expect(again.status).toBe(200);
    expect(again.body).toEqual({ ok: true, id: both.id });
    const rows = await harness.repo.query.all<{ count: number }>(
      sql`SELECT COUNT(*) AS count FROM inbox_mention_dismissals WHERE user_id = ${dana.userId}`,
    );
    expect(Number(rows[0]?.count)).toBe(1);
    const audit = await harness.repo.listAudit({ action: 'inbox.mention_dismissed' });
    expect(audit).toHaveLength(1);
    expect(audit[0]?.details).toMatchObject({ slug: artifact.slug, comment_id: both.id });

    // Only a mention the caller actually receives can be dismissed; everything else is a
    // uniform 404 (no existence hints for comments on artifacts the caller cannot see).
    const notAddressed = await dismiss(chris, danaOnly.id);
    expect(notAddressed.status).toBe(404);
    const inaccessible = await dismiss(outsider, both.id);
    expect(inaccessible.status).toBe(404);
    expect(inaccessible.body).toEqual({ error: 'not_found', message: 'Mention not found.' });
    const missing = await dismiss(dana, crypto.randomUUID());
    expect(missing.status).toBe(404);
    const malformed = await dismiss(dana, 'not-a-uuid');
    expect(malformed.status).toBe(400);
    expect((await inbox(harness, chris)).page.items.map((item) => item.id)).toEqual([both.id]);
  });

  it('drops a mention as soon as any ancestor in its thread resolves, or the thread is deleted', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'thread-owner@example.com');
    const dana = await signIn(harness, 'thread-dana@example.com');
    const artifact = await createArtifact(harness, owner);
    await grant(harness, artifact.id, dana.email, 'contributor');
    const root = await addComment(harness, owner, artifact.slug, 'Root of the thread');
    const reply = await addComment(harness, owner, artifact.slug, `@${dana.email} nested ping`, root.id);
    const nested = await addComment(harness, owner, artifact.slug, 'deeper reply', reply.id);

    // The mention lives on a reply below the default first page of its thread.
    expect((await inbox(harness, dana)).page.items.map((item) => item.id)).toEqual([reply.id]);

    // Resolving a deeper descendant does not close the thread above it.
    const deep = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/comments/${nested.id}/resolve`, {
      method: 'POST',
    });
    expect(deep.status).toBe(200);
    expect((await inbox(harness, dana)).page.items.map((item) => item.id)).toEqual([reply.id]);

    // Resolving the root closes every reply beneath it, mention included.
    const resolvedRoot = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/comments/${root.id}/resolve`, {
      method: 'POST',
    });
    expect(resolvedRoot.status).toBe(200);
    expect((await inbox(harness, dana)).page.items).toEqual([]);

    // A fresh mention disappears with its thread when the root is deleted.
    const root2 = await addComment(harness, owner, artifact.slug, 'Second thread');
    await addComment(harness, owner, artifact.slug, `@${dana.email} again`, root2.id);
    expect((await inbox(harness, dana)).page.items).toHaveLength(1);
    const deleted = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/comments/${root2.id}`, {
      method: 'DELETE',
    });
    expect(deleted.status).toBe(200);
    expect((await inbox(harness, dana)).page.items).toEqual([]);
  });

  it('excludes mentions on artifacts that gained a public link or were soft-deleted', async () => {
    harness = await createHarness({ env: { POLICY_PUBLIC_LINKS: 'true' } });
    const owner = await signIn(harness, 'public-owner@example.com');
    const dana = await signIn(harness, 'public-dana@example.com');
    const artifact = await createArtifact(harness, owner);
    await grant(harness, artifact.id, dana.email, 'contributor');
    const mention = await addComment(harness, owner, artifact.slug, `@${dana.email} look`);
    expect((await inbox(harness, dana)).page.items.map((item) => item.id)).toEqual([mention.id]);

    // CO-3: comments are disabled while an artifact has a public link, mentions included.
    const published = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/public`, {
      method: 'POST',
      body: { public: true },
    });
    expect(published.status).toBe(200);
    expect((await inbox(harness, dana)).page.items).toEqual([]);
    const dismissed = await webRequest(harness, dana, `/api/v1/inbox/mentions/${mention.id}`, { method: 'DELETE' });
    expect(dismissed.status).toBe(404);
    const unpublish = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/public`, {
      method: 'POST',
      body: { public: false },
    });
    expect(unpublish.status).toBe(200);
    expect((await inbox(harness, dana)).page.items.map((item) => item.id)).toEqual([mention.id]);

    // A soft-deleted artifact is inaccessible to everyone but its owner's restore path.
    const removed = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}`, { method: 'DELETE' });
    expect(removed.status, JSON.stringify(removed.body)).toBe(200);
    expect((await inbox(harness, dana)).page.items).toEqual([]);
  });

  it('pages newest first through a deterministic keyset cursor without gaps or repeats', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'paging-owner@example.com');
    const dana = await signIn(harness, 'paging-dana@example.com');
    const artifact = await createArtifact(harness, owner);
    await grant(harness, artifact.id, dana.email, 'contributor');
    const agent = await mintToken(harness, owner.userId, ['curio:read', 'curio:write']);

    const expected: string[] = [];
    for (let index = 0; index < 5; index += 1) {
      expected.unshift((await addComment(harness, owner, artifact.slug, `@${dana.email} ping ${index}`)).id);
      await tick();
    }
    // Dismissed and resolved rows between live ones must not create gaps.
    const dismissedId = expected[1]!;
    expect((await webRequest(harness, dana, `/api/v1/inbox/mentions/${dismissedId}`, { method: 'DELETE' })).status).toBe(200);
    const resolvedId = expected[3]!;
    expect(
      (await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/comments/${resolvedId}/resolve`, { method: 'POST' }))
        .status,
    ).toBe(200);
    const live = expected.filter((id) => id !== dismissedId && id !== resolvedId);

    // Dana: mentions only. Pages of two, newest first, each exactly continuing the last.
    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    for (;;) {
      const page = await inbox(harness, dana, cursor ? `limit=2&cursor=${encodeURIComponent(cursor)}` : 'limit=2');
      expect(page.status, page.text).toBe(200);
      seen.push(...page.page.items.map((item) => item.id));
      pages += 1;
      if (page.page.next_cursor === null) break;
      cursor = page.page.next_cursor;
      expect(pages).toBeLessThan(5);
    }
    expect(pages).toBe(2);
    expect(seen).toEqual(live);
    for (let index = 1; index < seen.length; index += 1) {
      expect(seen[index - 1]).not.toBe(seen[index]);
    }

    // Owner: a mix of sources (self-mentions and the agent's proposals), one item per page,
    // merged in global `(created_at DESC, id DESC)` order. Comments are stamped by a monotonic
    // clock while proposals take the wall clock, so a proposal filed right after a comment can
    // land in the same millisecond. Pin the timestamps, including one cross-source tie, so the
    // id-descending tie-break inside the keyset is exercised on every run.
    const proposalIds: string[] = []; // oldest first
    const mentionIds: string[] = []; // oldest first
    for (let index = 0; index < 3; index += 1) {
      proposalIds.push((await agentProposal(harness, agent, artifact.slug, `Agent change ${index}`)).id);
      mentionIds.push((await addComment(harness, owner, artifact.slug, `@${owner.email} self ${index}`)).id);
    }
    const base = 1_700_000_000_000;
    const pinned = [
      { table: 'edit_proposals', id: proposalIds[0]!, at: base + 1 },
      { table: 'comments', id: mentionIds[0]!, at: base + 2 },
      { table: 'edit_proposals', id: proposalIds[1]!, at: base + 2 }, // tied with the mention above
      { table: 'comments', id: mentionIds[1]!, at: base + 3 },
      { table: 'edit_proposals', id: proposalIds[2]!, at: base + 4 },
      { table: 'comments', id: mentionIds[2]!, at: base + 5 },
    ];
    for (const row of pinned) {
      await harness.repo.query.run(sql`UPDATE ${sql.raw(row.table)} SET created_at = ${row.at} WHERE id = ${row.id}`);
    }
    const ordered = [...pinned].sort((a, b) => b.at - a.at || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
    const ownerItems: InboxItem[] = [];
    let ownerCursor: string | null = null;
    for (;;) {
      const page = await inbox(harness, owner, ownerCursor ? `limit=1&cursor=${encodeURIComponent(ownerCursor)}` : 'limit=1');
      expect(page.status, page.text).toBe(200);
      expect(page.page.items.length).toBeLessThanOrEqual(1);
      ownerItems.push(...page.page.items);
      if (page.page.next_cursor === null) break;
      expect(page.page.items).toHaveLength(1);
      ownerCursor = page.page.next_cursor;
    }
    const ownerSeen = ownerItems.map((item) => item.id);
    expect(ownerSeen).toEqual(ordered.map((row) => row.id));
    expect(ownerItems.map((item) => [item.created_at, item.id])).toEqual(ordered.map((row) => [row.at, row.id]));
    expect(new Set(ownerSeen).size).toBe(ownerSeen.length);
    // A cursor past the last item yields an empty final page.
    const tailCursor = Buffer.from(
      JSON.stringify({ u: ownerItems[ownerItems.length - 1]!.created_at, i: ownerSeen[ownerSeen.length - 1] }),
      'utf8',
    ).toString('base64url');
    const tail = await inbox(harness, owner, `limit=1&cursor=${encodeURIComponent(tailCursor)}`);
    expect(tail.page).toEqual({ items: [], next_cursor: null });
  });

  it('lists only live confirmations for the requester and retires expired or resolved ones', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'confirm-owner@example.com');
    const other = await signIn(harness, 'confirm-other@example.com');
    const agent = await mintToken(harness, owner.userId, ['curio:read', 'curio:write', 'curio:share']);

    const first = await queueConfirmation(harness, agent, 'Gate one');
    await tick();
    const second = await queueConfirmation(harness, agent, 'Gate two');
    const page = await inbox(harness, owner);
    expect(page.page.items.map((item) => [item.kind, item.id])).toEqual([
      ['confirmation', second.id],
      ['confirmation', first.id],
    ]);
    expect(page.page.items[0]).toMatchObject({
      artifact_slug: (await harness.repo.findArtifactById(second.artifactId))!.slug,
      label: 'Share "Gate two" with inbox-reader@example.com as viewer',
      actor_email: owner.email,
      expires_at: expect.any(Number),
    });
    // Decisions belong to the requester only.
    expect((await inbox(harness, other)).page.items).toEqual([]);

    // A lapsed TTL drops the row even before the expiry sweep marks it.
    await harness.repo.query.run(
      sql`UPDATE pending_actions SET expires_at = ${Date.now() - 1} WHERE id = ${first.id}`,
    );
    expect((await inbox(harness, owner)).page.items.map((item) => item.id)).toEqual([second.id]);

    // A resolved confirmation leaves the inbox; the decision flow itself is untouched.
    const denied = await webRequest(harness, owner, `/api/v1/confirmations/${second.id}/deny`, { method: 'POST', body: {} });
    expect(denied.status, JSON.stringify(denied.body)).toBe(200);
    expect((await inbox(harness, owner)).page.items).toEqual([]);
  });

  it('omits confirmations linked to artifacts the requester can no longer reach', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'revoke-owner@example.com');
    const editor = await signIn(harness, 'revoke-editor@example.com');
    const artifact = await createArtifact(harness, owner, { title: 'Revocable plan' });
    await grant(harness, artifact.id, editor.email, 'editor');
    // The grantee's agent asks to share the owner's artifact: the decision is the grantee's.
    const editorAgent = await mintToken(harness, editor.userId, ['curio:read', 'curio:write', 'curio:share']);
    const share = await agentRequest(harness, editorAgent, `/api/v1/artifacts/${artifact.slug}/share`, {
      method: 'POST',
      body: { emails: ['revoke-reader@example.com'], role: 'viewer' },
    });
    const pending = (share.body as { pending?: { id: string } }).pending;
    expect(share.status, JSON.stringify(share.body)).toBe(200);
    expect(pending?.id).toBeTruthy();
    expect((await inbox(harness, editor)).page.items.map((item) => item.id)).toEqual([pending!.id]);

    // After the grant is revoked the decision disappears, and with it the artifact title,
    // slug, and request summary that would otherwise still name the artifact.
    const revoked = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/revoke`, {
      method: 'POST',
      body: { emails: [editor.email] },
    });
    expect(revoked.status).toBe(200);
    const afterRevoke = await inbox(harness, editor);
    expect(afterRevoke.page.items).toEqual([]);
    expect(afterRevoke.text).not.toContain('Revocable plan');
    expect(afterRevoke.text).not.toContain(artifact.slug);
    expect(afterRevoke.text).not.toContain(pending!.id);
    // The decision row itself is untouched: the confirmations surface still owns it.
    expect((await harness.repo.findPendingActionById(pending!.id))?.resolvedAt).toBeNull();

    // Soft-deleting the artifact hides the owner's own decision too; a purge changes nothing
    // further. Either way no artifact metadata leaks.
    const ownerAgent = await mintToken(harness, owner.userId, ['curio:read', 'curio:write', 'curio:share']);
    const queued = await queueConfirmation(harness, ownerAgent, 'Deletable gate doc');
    expect((await inbox(harness, owner)).page.items.map((item) => item.id)).toEqual([queued.id]);
    const removed = await webRequest(harness, owner, `/api/v1/artifacts/${(await harness.repo.findArtifactById(queued.artifactId))!.slug}`, {
      method: 'DELETE',
    });
    expect(removed.status, JSON.stringify(removed.body)).toBe(200);
    const afterDelete = await inbox(harness, owner);
    expect(afterDelete.page.items).toEqual([]);
    expect(afterDelete.text).not.toContain('Deletable gate doc');
    await harness.repo.purgeArtifact(queued.artifactId);
    expect((await inbox(harness, owner)).page.items).toEqual([]);
  });

  it('keeps paging intact when an inaccessible confirmation is dropped from a page', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'pageconfirm-owner@example.com');
    const editor = await signIn(harness, 'pageconfirm-editor@example.com');
    const keptArtifact = await createArtifact(harness, owner, { title: 'Kept gate doc' });
    const ownerAgent = await mintToken(harness, owner.userId, ['curio:read', 'curio:write', 'curio:share']);
    const share = await agentRequest(harness, ownerAgent, `/api/v1/artifacts/${keptArtifact.slug}/share`, {
      method: 'POST',
      body: { emails: ['pageconfirm-reader@example.com'], role: 'viewer' },
    });
    const older = (share.body as { pending?: { id: string } }).pending!.id;
    await tick();
    const newer = await queueConfirmation(harness, ownerAgent, 'Dropped gate doc');
    await harness.repo.transferArtifact(newer.artifactId, editor.userId, Date.now());

    // The newer decision belongs to an artifact the owner no longer reaches; the older one,
    // on an artifact the owner still owns, is the page's only item, with no further page.
    const page = await inbox(harness, owner, 'limit=1');
    expect(page.status, page.text).toBe(200);
    expect(page.page).toEqual({
      items: [expect.objectContaining({ kind: 'confirmation', id: older, artifact_slug: keptArtifact.slug })],
      next_cursor: null,
    });
    expect(page.text).not.toContain('Dropped gate doc');
  });
});

describe('GET /api/v1/artifacts/:slug/comments/:id/thread', () => {
  it('returns the comment and its ancestor chain, root first, for readers of the artifact', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'threadread-owner@example.com');
    const viewer = await signIn(harness, 'threadread-viewer@example.com');
    const artifact = await createArtifact(harness, owner);
    await grant(harness, artifact.id, viewer.email, 'viewer');
    const root = await addComment(harness, owner, artifact.slug, 'root body');
    const reply = await addComment(harness, owner, artifact.slug, 'reply body', root.id);
    const leaf = await addComment(harness, owner, artifact.slug, 'leaf body', reply.id);
    // A resolved ancestor stays in an exact read; the chain is what the caller asked for.
    expect(
      (await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/comments/${root.id}/resolve`, { method: 'POST' }))
        .status,
    ).toBe(200);

    const response = await webRequest(harness, viewer, `/api/v1/artifacts/${artifact.slug}/comments/${leaf.id}/thread`);
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    const comments = (response.body as { comments: { id: string; parent_id: string | null; body: string; resolved_at: number | null }[] })
      .comments;
    expect(comments.map((comment) => comment.id)).toEqual([root.id, reply.id, leaf.id]);
    expect(comments.map((comment) => comment.parent_id)).toEqual([null, root.id, reply.id]);
    expect(comments.map((comment) => comment.body)).toEqual(['root body', 'reply body', 'leaf body']);
    expect(comments[0]!.resolved_at).not.toBeNull();
    expect(comments[2]!.resolved_at).toBeNull();

    // A root returns just itself.
    const solo = await webRequest(harness, viewer, `/api/v1/artifacts/${artifact.slug}/comments/${root.id}/thread`);
    expect((solo.body as { comments: unknown[] }).comments).toHaveLength(1);

    // Viewers read; agents get exactly the read access they already hold, no more.
    const viewerToken = await mintToken(harness, viewer.userId, ['curio:read']);
    const agentRead = await agentRequest(
      harness,
      viewerToken,
      `/api/v1/artifacts/${artifact.slug}/comments/${leaf.id}/thread`,
    );
    expect(agentRead.status).toBe(200);
    const noScope = await mintToken(harness, viewer.userId, ['curio:comment']);
    const missingScope = await agentRequest(
      harness,
      noScope,
      `/api/v1/artifacts/${artifact.slug}/comments/${leaf.id}/thread`,
    );
    expect(missingScope.status).toBe(403);
    expect((missingScope.body as { error: string }).error).toBe('missing_scope');
  });

  it('never returns another artifact’s comments, public-link threads, or threads without access', async () => {
    harness = await createHarness({ env: { POLICY_PUBLIC_LINKS: 'true' } });
    const owner = await signIn(harness, 'threadguard-owner@example.com');
    const outsider = await signIn(harness, 'threadguard-outsider@example.com');
    const secret = await createArtifact(harness, owner, { title: 'Private plan' });
    const other = await createArtifact(harness, owner, { title: 'Other doc' });
    const secretComment = await addComment(harness, owner, secret.slug, 'confidential-marker');
    const otherComment = await addComment(harness, owner, other.slug, 'other-marker');

    // A comment id from another artifact is indistinguishable from a missing one.
    const crossed = await webRequest(harness, owner, `/api/v1/artifacts/${secret.slug}/comments/${otherComment.id}/thread`);
    expect(crossed.status).toBe(404);
    expect(crossed.body).toEqual({ error: 'not_found', message: 'Comment not found.' });
    expect(crossed.text).not.toContain('other-marker');
    const missing = await webRequest(harness, owner, `/api/v1/artifacts/${secret.slug}/comments/${crypto.randomUUID()}/thread`);
    expect(missing.status).toBe(404);
    const malformed = await webRequest(harness, owner, `/api/v1/artifacts/${secret.slug}/comments/nope/thread`);
    expect(malformed.status).toBe(400);

    // No read access: the uniform artifact denial, with no comment content.
    const denied = await webRequest(harness, outsider, `/api/v1/artifacts/${secret.slug}/comments/${secretComment.id}/thread`);
    expect(denied.status).toBe(403);
    expect(denied.text).not.toContain('confidential-marker');
    const outsiderToken = await mintToken(harness, outsider.userId, ['curio:read']);
    const agentDenied = await agentRequest(
      harness,
      outsiderToken,
      `/api/v1/artifacts/${secret.slug}/comments/${secretComment.id}/thread`,
    );
    expect(agentDenied.status).toBe(403);
    expect(agentDenied.text).not.toContain('confidential-marker');

    // CO-3: enabling a public link disables comments for everyone, the owner included.
    const published = await webRequest(harness, owner, `/api/v1/artifacts/${secret.slug}/public`, {
      method: 'POST',
      body: { public: true },
    });
    expect(published.status).toBe(200);
    const asPublic = await webRequest(harness, owner, `/api/v1/artifacts/${secret.slug}/comments/${secretComment.id}/thread`);
    expect(asPublic.status).toBe(403);
    const anonymous = await jsonRequest(harness.app, `/api/v1/artifacts/${secret.slug}/comments/${secretComment.id}/thread`);
    expect(anonymous.status).toBe(403);
    expect(anonymous.text).not.toContain('confidential-marker');
    const unpublish = await webRequest(harness, owner, `/api/v1/artifacts/${secret.slug}/public`, {
      method: 'POST',
      body: { public: false },
    });
    expect(unpublish.status).toBe(200);
    expect(
      (await webRequest(harness, owner, `/api/v1/artifacts/${secret.slug}/comments/${secretComment.id}/thread`)).status,
    ).toBe(200);
  });
});
