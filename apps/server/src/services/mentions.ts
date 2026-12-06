/**
 * `@mention` parsing and resolution (M25).
 *
 * Mentions are metadata: a comment stores only which principals were addressed, never a second
 * copy of the text. Only principals that actually reach the artifact — the owner plus active
 * email/group grantees — can be mentioned, so a comment can never be used to probe for the
 * existence of arbitrary accounts (AC-8) or to notify someone with no access (EM-3).
 */

import type { Repo } from '../db/repo.js';
import type { CommentMention } from '../db/types.js';

export interface MentionToken {
  kind: 'email' | 'group';
  /** Lower-cased email, or the group name as typed. */
  value: string;
}

/** `@name@example.com` (email) or `@engineering` (group, resolved against real grants). */
export function extractMentions(body: string): MentionToken[] {
  const found = new Map<string, MentionToken>();
  const emailPattern = /(?:^|[^\w.@])@([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})/g;
  for (const match of body.matchAll(emailPattern)) {
    const value = (match[1] ?? '').toLowerCase();
    if (value.length === 0) continue;
    found.set(`email:${value}`, { kind: 'email', value });
  }
  // A group token stops before "@" and any address punctuation, so the local part of an
  // email address (`@dana` in `@dana@example.com`) is never mistaken for a group name.
  const groupPattern = /(?:^|[^\w.@])@([A-Za-z0-9][A-Za-z0-9_-]{0,63})(?![\w@.-])/g;
  for (const match of body.matchAll(groupPattern)) {
    const value = (match[1] ?? '').trim();
    if (value.length === 0) continue;
    found.set(`group:${value.toLowerCase()}`, { kind: 'group', value });
  }
  return [...found.values()];
}

export interface MentionTargets {
  emails: Set<string>;
  groups: Map<string, { id: string; name: string }>;
}

/**
 * Principals that can be mentioned on one artifact: the owner's address, every active email
 * grant, and every active group grant. Pending and expired grants are excluded — they cannot
 * read the artifact yet.
 */
export async function mentionTargets(
  repo: Repo,
  artifact: { id: string; ownerId: string },
  now = Date.now(),
): Promise<MentionTargets> {
  const emails = new Set<string>();
  const groups = new Map<string, { id: string; name: string }>();
  const owner = await repo.findUserById(artifact.ownerId);
  if (owner) {
    for (const email of await repo.allEmailsForUser(owner.id)) emails.add(email);
  }
  const grants = await repo.listGrants(artifact.id);
  const active = grants.filter(
    (grant) => grant.status === 'active' && (grant.expiresAt === null || grant.expiresAt > now),
  );
  // One query for every group principal on the artifact instead of one per grant.
  const groupIds = [...new Set(active.filter((grant) => grant.principalKind === 'group').map((grant) => grant.principal))];
  const groupsById = new Map((await repo.findGroupsByIds(groupIds)).map((group) => [group.id, group]));
  for (const grant of active) {
    if (grant.principalKind === 'group') {
      const group = groupsById.get(grant.principal);
      if (group) groups.set(group.name.toLowerCase(), { id: group.id, name: group.name });
    } else {
      emails.add(grant.principal.toLowerCase());
    }
  }
  return { emails, groups };
}

/** Keep only mentions that address a real principal of this artifact. */
export async function resolveMentions(
  repo: Repo,
  artifact: { id: string; ownerId: string },
  body: string,
  now = Date.now(),
): Promise<CommentMention[]> {
  const tokens = extractMentions(body);
  if (tokens.length === 0) return [];
  const targets = await mentionTargets(repo, artifact, now);
  const resolved: CommentMention[] = [];
  for (const token of tokens) {
    if (token.kind === 'email') {
      if (!targets.emails.has(token.value)) continue;
      resolved.push({ commentId: '', principalKind: 'email', principal: token.value });
      continue;
    }
    const group = targets.groups.get(token.value.toLowerCase());
    if (!group) continue;
    resolved.push({ commentId: '', principalKind: 'group', principal: group.id });
  }
  return resolved;
}
