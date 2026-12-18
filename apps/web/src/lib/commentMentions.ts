/**
 * Shared `@mention` autocomplete and connected-agent offline notices used by both
 * `CommentRail` and `InlineRegionComposer`.
 */

import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { api, type ConnectedAgentView } from './api';

export interface MentionCandidate {
  kind: 'email' | 'group' | 'agent';
  value: string;
  online?: boolean;
}

const HANDLE_MENTION_RE = /(?:^|[\s(])@([A-Za-z0-9._-]+)(?=$|[^A-Za-z0-9._@-])/g;

function listHandles(handles: readonly string[]): string {
  const last = handles[handles.length - 1] ?? '';
  if (handles.length <= 1) return last;
  return `${handles.slice(0, -1).join(', ')} and ${last}`;
}

function offlineMentionedHandles(
  draft: string,
  agents: ConnectedAgentView[],
): { addressesAgent: boolean; offline: string[] } {
  const byHandle = new Map(agents.map((agent) => [agent.handle.toLowerCase(), agent] as const));
  let addressesAgent = false;
  const offline: string[] = [];
  for (const match of draft.matchAll(HANDLE_MENTION_RE)) {
    const agent = byHandle.get((match[1] ?? '').toLowerCase());
    if (!agent) continue;
    addressesAgent = true;
    if (!agent.online && !offline.includes(agent.handle)) offline.push(agent.handle);
  }
  return { addressesAgent, offline };
}

function noCatchAllNotice(agents: ConnectedAgentView[]): string {
  if (agents.length === 0) {
    return 'No agent is connected yet. Connect one under Settings → Connected agents before sending work to an agent.';
  }
  if (agents.some((agent) => agent.catch_all)) {
    return 'No catch-all agent is online right now. "Send to agent" is picked up once one reconnects.';
  }
  return 'No catch-all agent is connected, so "Send to agent" reaches no one. @mention an agent by handle instead.';
}

/**
 * Non-blocking composer notice about connected agents.
 * Advisory only: nothing here ever blocks posting.
 */
export function offlineAgentNotice(
  draft: string,
  agents: ConnectedAgentView[] | null | undefined,
): string | null {
  if (!agents) return null;
  const text = draft.trim();
  if (text.length === 0) return null;
  const { addressesAgent, offline } = offlineMentionedHandles(text, agents);
  if (addressesAgent) {
    if (offline.length === 0) return null;
    const names = offline.map((handle) => `@${handle}`);
    return `${listHandles(names)} ${offline.length === 1 ? 'is' : 'are'} offline — ${offline.length === 1 ? 'it' : 'they'} will pick this up once reconnected.`;
  }
  if (agents.some((agent) => agent.online && agent.catch_all)) return null;
  return noCatchAllNotice(agents);
}

/** The `@token` immediately before the caret, if any (M25 autocomplete). */
export function activeMentionToken(text: string, caret: number): { start: number; query: string } | null {
  const before = text.slice(0, caret);
  const match = /(^|[\s(])@([A-Za-z0-9._%+-]*)$/.exec(before);
  if (!match) return null;
  const query = match[2] ?? '';
  return { start: before.length - query.length - 1, query };
}

export interface MentionState {
  mention: { start: number; query: string } | null;
  mentionIndex: number;
  setMention: (next: { start: number; query: string } | null) => void;
  setMentionIndex: (updater: number | ((current: number) => number)) => void;
  candidates: MentionCandidate[];
  agents: ConnectedAgentView[] | undefined;
  syncMention: (value: string, caret: number) => void;
  insertMention: (candidate: MentionCandidate, body: string, setBody: (next: string) => void) => void;
}

export function useMentionAutocomplete(
  slug: string,
  textareaRef: RefObject<HTMLTextAreaElement | null>,
): MentionState {
  const [mentionables, setMentionables] = useState<{
    emails: string[];
    groups: string[];
    agents: ConnectedAgentView[] | undefined;
  }>({ emails: [], groups: [], agents: undefined });
  const [mention, setMention] = useState<{ start: number; query: string } | null>(null);
  const [mentionIndex, setMentionIndex] = useState(0);
  const rafRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
    };
  }, []);

  const loadMentionables = useCallback(async (): Promise<void> => {
    try {
      const result = await api.mentionables(slug);
      setMentionables({ emails: result.emails, groups: result.groups, agents: result.agents });
    } catch {
      setMentionables({ emails: [], groups: [], agents: undefined });
    }
  }, [slug]);

  useEffect(() => {
    void loadMentionables();
  }, [loadMentionables]);

  const candidates = useMemo<MentionCandidate[]>(() => {
    const query = (mention?.query ?? '').toLowerCase();
    const all: MentionCandidate[] = [
      ...(mentionables.agents ?? []).map((agent) => ({
        kind: 'agent' as const,
        value: agent.handle,
        online: agent.online,
      })),
      ...mentionables.groups.map((value) => ({ kind: 'group' as const, value })),
      ...mentionables.emails.map((value) => ({ kind: 'email' as const, value })),
    ];
    if (query.length === 0) return all.slice(0, 8);
    return all.filter((candidate) => candidate.value.toLowerCase().includes(query)).slice(0, 8);
  }, [mention, mentionables]);

  const syncMention = useCallback((value: string, caret: number): void => {
    setMention(activeMentionToken(value, caret));
    setMentionIndex(0);
  }, []);

  const insertMention = useCallback(
    (candidate: MentionCandidate, body: string, setBody: (next: string) => void): void => {
      if (!mention) return;
      const caret = textareaRef.current?.selectionStart ?? body.length;
      const next = `${body.slice(0, mention.start)}@${candidate.value} ${body.slice(caret)}`;
      setBody(next);
      setMention(null);
      setMentionIndex(0);
      if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
      rafRef.current = requestAnimationFrame(() => {
        rafRef.current = null;
        const position = mention.start + candidate.value.length + 2;
        textareaRef.current?.focus();
        textareaRef.current?.setSelectionRange(position, position);
      });
    },
    [mention, textareaRef],
  );

  return {
    mention,
    mentionIndex,
    setMention,
    setMentionIndex,
    candidates,
    agents: mentionables.agents,
    syncMention,
    insertMention,
  };
}
