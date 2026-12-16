import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { Check, Pencil, Reply, Send, SmilePlus, Trash2 } from 'lucide-react';
import {
  REACTION_EMOJI_CATALOG,
  REACTION_EMOJI_CATEGORIES,
  type ReactionEmojiCategory,
} from '@curio/shared/schemas';
import {
  api,
  ApiError,
  type AgentRunLiveView,
  type AgentRunSummaryView,
  type CommentAnchorView,
  type CommentView,
  type ConnectedAgentView,
  type ReactionView,
} from '../lib/api';
import { describeAnchor, prefersReducedMotion } from '../lib/anchors';
import { useDialogFocusRestore } from '../lib/workspaceFocus';
import { reviewItemPath } from '../lib/handoff';
import { commentThreadRoot } from '../lib/reviewTargets';
import { ReviewItemHandoff } from './ReviewItemHandoff';
import { Avatar } from './ui/Avatar';
import './comments.css';

export interface CommentRailProps {
  slug: string;
  comments: CommentView[];
  canComment: boolean;
  onChange: () => void;
  /** Current signed-in user email so own messages align right (iMessage style). */
  currentUserEmail?: string | null | undefined;
  /** Artifact owners may delete any comment on their artifact. */
  isArtifactOwner?: boolean | undefined;
  /** Anchor derived from the viewer's current selection (CO-2). */
  getAnchor?: (() => CommentAnchorView | null) | undefined;
  /** Jump to and highlight an anchored target. */
  onJump?: ((anchor: CommentAnchorView) => void) | undefined;
  /** Reactions are disabled on public artifacts (CO-3). */
  canReact?: boolean;
  /** Artifact owners/editors may cancel any agent run; otherwise only a comment's author may. */
  canCancelAnyRun?: boolean;
  /** Ephemeral live runs (latest steps) for always-on agents working on comments. */
  agentProgress?: AgentRunLiveView[] | undefined;
  /**
   * Exact comment to reveal and focus (`?comment=<id>`). Its thread is shown even when resolved,
   * and a comment that is not loaded is simply not revealed (the page reports that case).
   */
  focusCommentId?: string | null | undefined;
}

interface MentionCandidate {
  kind: 'email' | 'group' | 'agent';
  value: string;
  online?: boolean;
}

/** The `@token` immediately before the caret, if any (M25 autocomplete). */
/** Human-readable duration for run summaries and the live feed (e.g. `42s`, `12m 05s`). */
export function formatRunDuration(ms: number): string {
  const totalSeconds = Math.max(0, Math.round(ms / 1000));
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}m ${String(seconds).padStart(2, '0')}s`;
}

/** Past-tense outcome for a persisted run summary. */
export function runStatusLabel(status: AgentRunSummaryView['status']): string {
  if (status === 'error') return 'failed';
  if (status === 'cancelled') return 'was cancelled';
  return 'completed';
}

/** A reported token count, or `null` when the runner sent nothing usable (missing, null, negative, non-finite). */
function tokenCount(value: number | null | undefined): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.round(value) : null;
}

/** Compact token count: `850 tok`, `14.2k tok`, `1.2M tok`. */
function compactTokenCount(count: number): string {
  if (count < 1_000) return `${count} tok`;
  // From 999 500 on, the thousands rounding would read as `1000k`, which is a million.
  if (count < 999_500) return `${(count / 1_000).toFixed(1).replace(/\.0$/, '')}k tok`;
  return `${(count / 1_000_000).toFixed(1).replace(/\.0$/, '')}M tok`;
}

/**
 * Token summary of a stored run, e.g. `14.2k tok · 82% cached` or `850 tok`. The total is input
 * plus output; the cached share is `cache_read_tokens / input_tokens`, clamped to 100%. `null`
 * when the run carries neither input nor output tokens (older servers, runners that report none),
 * so the summary reads exactly as it did before token telemetry existed.
 */
export function formatRunTokens(
  run: Pick<AgentRunSummaryView, 'input_tokens' | 'output_tokens' | 'cache_read_tokens'>,
): string | null {
  const input = tokenCount(run.input_tokens);
  const output = tokenCount(run.output_tokens);
  if (input === null && output === null) return null;
  const total = (input ?? 0) + (output ?? 0);
  const cached = tokenCount(run.cache_read_tokens);
  const cachedShare = input !== null && input > 0 && cached !== null && cached > 0 ? Math.min(100, Math.round((cached / input) * 100)) : null;
  return `${compactTokenCount(total)}${cachedShare === null ? '' : ` · ${cachedShare}% cached`}`;
}

/**
 * Elapsed time of a live run. `now` is the run's server-clock time (see `useAgentRunNow`), so the
 * label keeps ticking while a run waits between tool calls instead of only on progress frames.
 */
export function elapsedLabel(entry: AgentRunLiveView, now: number): string {
  return `${formatRunDuration(Math.max(0, now - entry.started_at))} elapsed`;
}

function runKey(entry: AgentRunLiveView): string {
  return `${entry.comment_id}:${entry.handle}`;
}

/** Pre-group live runs by comment so the rail adds each comment's feeds in one linear pass. */
export function groupAgentProgress(
  entries: readonly AgentRunLiveView[],
): Map<string, AgentRunLiveView[]> {
  const byComment = new Map<string, AgentRunLiveView[]>();
  for (const entry of entries) {
    const list = byComment.get(entry.comment_id);
    if (list) list.push(entry);
    else byComment.set(entry.comment_id, [entry]);
  }
  return byComment;
}

/** Apply one optimistic reaction toggle to a comment's aggregated reactions. */
export function applyReactionToggle(
  reactions: readonly ReactionView[],
  emoji: string,
  mine: boolean,
): ReactionView[] {
  const existing = reactions.find((reaction) => reaction.emoji === emoji);
  if (!existing) {
    return mine ? [...reactions, { emoji, count: 1, mine: true }] : [...reactions];
  }
  if (existing.mine === mine) return [...reactions];
  const count = Math.max(0, existing.count + (mine ? 1 : -1));
  if (count === 0) return reactions.filter((reaction) => reaction.emoji !== emoji);
  return reactions.map((reaction) =>
    reaction.emoji === emoji ? { ...reaction, count, mine } : { ...reaction },
  );
}

const EMPTY_RUNS: AgentRunLiveView[] = [];

/** Shared per-rail clock for live run headers; only the step feeds consume its ticks. */
const RunNowContext = createContext<((entry: AgentRunLiveView) => number) | null>(null);

/**
 * Server-clock "now" for live run headers, refreshed once a second while any run is active.
 * Anchors are captured in an effect (never mutated during render) and `Date.now()` is only read
 * by effects/timers, so StrictMode renders stay pure. Each run's clock is projected from its
 * newest frame (`ts` plus client time elapsed since that frame arrived), so a skewed browser
 * clock can neither flatten nor inflate the counter.
 */
export function useAgentRunNow(entries: AgentRunLiveView[]): (entry: AgentRunLiveView) => number {
  const active = entries.length > 0;
  const [clientNow, setClientNow] = useState(0);
  useEffect(() => {
    if (!active) return;
    setClientNow(Date.now());
    const timer = window.setInterval(() => setClientNow(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [active]);

  const anchorsRef = useRef(new Map<string, { ts: number; receivedAt: number }>());
  useEffect(() => {
    const receivedAt = Date.now();
    const anchors = anchorsRef.current;
    const liveKeys = new Set<string>();
    for (const entry of entries) {
      const key = runKey(entry);
      liveKeys.add(key);
      const anchor = anchors.get(key);
      if (!anchor || anchor.ts !== entry.ts) anchors.set(key, { ts: entry.ts, receivedAt });
    }
    for (const key of Array.from(anchors.keys())) {
      if (!liveKeys.has(key)) anchors.delete(key);
    }
  }, [entries]);

  return useCallback(
    (entry: AgentRunLiveView): number => {
      const anchor = anchorsRef.current.get(runKey(entry));
      if (!anchor) return entry.ts;
      const client = clientNow > 0 ? clientNow : anchor.receivedAt;
      return anchor.ts + Math.max(0, client - anchor.receivedAt);
    },
    [clientNow],
  );
}

/** One shared 1s ticker per rail; only the live step feeds subscribe to its ticks. */
function RunClockProvider({
  entries,
  children,
}: {
  entries: AgentRunLiveView[];
  children: React.ReactNode;
}) {
  const nowFor = useAgentRunNow(entries);
  return <RunNowContext.Provider value={nowFor}>{children}</RunNowContext.Provider>;
}

/** One live run: phase header with the ticking elapsed time and the newest step. */
export function AgentStepFeed({
  entry,
  now,
  onCancel,
  cancelRequested = false,
}: {
  entry: AgentRunLiveView;
  now: number;
  /** Applies the 🚫 reaction the daemon treats as "cancel"; omit wherever cancelling is not allowed. */
  onCancel?: (() => void) | undefined;
  cancelRequested?: boolean;
}): React.ReactElement {
  // `step_count` is the run's true progress and keeps counting once `steps` reaches its cap.
  const stepCount = entry.step_count ?? entry.steps.length;
  return (
    <div className="comment-run-feed" data-testid="agent-step-feed">
      <p className="eyebrow comment-run-head">
        <span className="comment-run-dot animate-pulse" aria-hidden="true" />
        <span className="min-w-0 flex-1 truncate">
          @{entry.handle} is {entry.phase}… ·{' '}
          {/* `role="timer"` is a silent live region: the ticking counter must not be re-announced every second. */}
          <span role="timer">{elapsedLabel(entry, now)}</span>
        </span>
        {onCancel ? (
          <button
            type="button"
            onClick={onCancel}
            disabled={cancelRequested}
            aria-label={cancelRequested ? 'Cancel requested' : `Cancel the @${entry.handle} run`}
            title={cancelRequested ? 'Cancel requested: the agent stops at its next step' : 'Stop this run (adds the 🚫 reaction)'}
            data-testid="agent-run-cancel"
            data-cancel-requested={cancelRequested ? 'true' : undefined}
            className="comment-run-cancel"
          >
            {cancelRequested ? 'Cancelling…' : 'Cancel run'}
          </button>
        ) : null}
      </p>
      {/* Only the command that is running right now is shown; it is replaced when the next one
          starts (the counter and the run summary keep the totals). Step text is untrusted tool
          output and is rendered as text only, never as markup. The surrounding feed is already a
          live region, so this line must not declare one of its own (nested live regions are
          announced unreliably). */}
      {entry.steps.length > 0 ? (
        <p className="comment-run-step" data-testid="agent-step">
          <span aria-hidden="true" className="comment-run-step-count">
            {String(stepCount).padStart(2, '0')}
          </span>
          <span className="min-w-0 flex-1 break-words">{entry.steps[entry.steps.length - 1]}</span>
        </p>
      ) : null}
    </div>
  );
}

/** Persisted outcomes of the latest run per agent handle on a comment, next to the ✅/❌ reaction. */
export function AgentRunSummaries({
  runs,
  canRetry = false,
  retrying = false,
  onRetry,
}: {
  runs: AgentRunSummaryView[] | undefined;
  /** Whether the viewer may ask for a failed or cancelled run again (the same permission as cancelling a live one). */
  canRetry?: boolean;
  /** A retry for this comment is in flight; its Retry buttons stay disabled until the request settles. */
  retrying?: boolean;
  onRetry?: (() => void) | undefined;
}): React.ReactElement | null {
  if (!runs || runs.length === 0) return null;
  const retry = canRetry && onRetry ? onRetry : undefined;
  return (
    <ul className="comment-run-summaries" data-testid="agent-run-summaries">
      {runs.map((run) => (
        <AgentRunSummaryRow key={run.handle} run={run} onRetry={retry} retrying={retrying} />
      ))}
    </ul>
  );
}

/** One stored run: status line (duration, steps, tokens, model), the error, and the Retry control. */
function AgentRunSummaryRow({
  run,
  onRetry,
  retrying,
}: {
  run: AgentRunSummaryView;
  /** Present only where the viewer may retry and the run did not complete. */
  onRetry: (() => void) | undefined;
  retrying: boolean;
}): React.ReactElement {
  const tokens = formatRunTokens(run);
  const canRetryNow = onRetry !== undefined && (run.status === 'error' || run.status === 'cancelled');
  return (
    <li
      data-testid="agent-run-summary"
      data-run-status={run.status}
      className="comment-run-summary"
    >
      <div className="eyebrow comment-run-line">
        <span className="min-w-0 flex-1 break-words">
          <span aria-hidden="true">{run.status === 'done' ? '✅' : run.status === 'error' ? '❌' : '🚫'}</span>{' '}
          <span className="comment-run-handle">@{run.handle}</span> {runStatusLabel(run.status)} in{' '}
          {formatRunDuration(run.duration_ms)} · {run.step_count} step{run.step_count === 1 ? '' : 's'}
          {tokens ? (
            <>
              {' · '}
              <span data-testid="agent-run-tokens">{tokens}</span>
            </>
          ) : null}
        </span>
        {/* The model name is agent-reported metadata; rendered as text only. */}
        {run.model ? (
          <span
            className="status comment-run-model"
            title={run.model}
            data-testid="agent-run-model"
          >
            {run.model}
          </span>
        ) : null}
        {canRetryNow ? (
          <button
            type="button"
            onClick={onRetry}
            disabled={retrying}
            title="Ask the agent to work on this comment again"
            data-testid="retry-agent-run"
            className="comment-run-retry"
          >
            {retrying ? 'Retrying…' : 'Retry'}
          </button>
        ) : null}
      </div>
      {/* Error text comes from the agent process; rendered as text only. */}
      {run.status === 'error' && run.error ? (
        <span className="comment-run-error" data-testid="agent-run-error">
          {run.error}
        </span>
      ) : null}
    </li>
  );
}

/** The reaction the agent daemon treats as "cancel this run". */
export const CANCEL_RUN_EMOJI = '🚫';

/**
 * `@handle` mentions in a draft, extracted the way the server does it (emails never match:
 * `+` is not a handle character). The lookahead keeps `@dan` out of `dan@example.com`.
 */
const HANDLE_MENTION_RE = /(?:^|[\s(])@([A-Za-z0-9._-]+)(?=$|[^A-Za-z0-9._@-])/g;

/** `@a`, `@a and @b`, or `@a, @b and @c`. */
function listHandles(handles: readonly string[]): string {
  const last = handles[handles.length - 1] ?? '';
  if (handles.length <= 1) return last;
  return `${handles.slice(0, -1).join(', ')} and ${last}`;
}

/** Known agent handles the draft `@mentions` that are currently offline, in order of first mention. */
function offlineMentionedHandles(draft: string, agents: ConnectedAgentView[]): { addressesAgent: boolean; offline: string[] } {
  const byHandle = new Map(agents.map((agent) => [agent.handle.toLowerCase(), agent] as const));
  let addressesAgent = false;
  const offline: string[] = [];
  for (const match of draft.matchAll(HANDLE_MENTION_RE)) {
    // An unknown token is a person, or the generic `@agent` trigger: not a specific agent.
    const agent = byHandle.get((match[1] ?? '').toLowerCase());
    if (!agent) continue;
    addressesAgent = true;
    if (!agent.online && !offline.includes(agent.handle)) offline.push(agent.handle);
  }
  return { addressesAgent, offline };
}

/**
 * The hint for a draft that addresses no specific agent while no online catch-all agent could
 * answer "Send to agent". Each wording names what will actually happen to the comment.
 */
function noCatchAllNotice(agents: ConnectedAgentView[]): string {
  if (agents.length === 0) {
    return 'No agent is connected yet. Connect one under Settings → Connected agents before sending work to an agent.';
  }
  if (agents.some((agent) => agent.catch_all)) {
    // The agent inbox replays comments made while a catch-all agent was away.
    return 'No catch-all agent is online right now. "Send to agent" is picked up once one reconnects.';
  }
  return 'No catch-all agent is connected, so "Send to agent" reaches no one. @mention an agent by handle instead.';
}

/**
 * Non-blocking composer notice about connected agents.
 *
 * - A draft that `@mentions` a known agent that is offline is told it will pick the comment up
 *   once it reconnects (the agent inbox replays comments made while it was away).
 * - A draft that addresses no specific agent gets a hint only while no online catch-all agent could
 *   answer "Send to agent"; once one is online there is nothing to say.
 *
 * `null` when the agent list is not loaded (`agents` is `undefined` or `null`: still fetching, the
 * request failed, or an older server that does not list them), when the draft is blank, or when
 * there is nothing to say. It is advisory only: nothing here ever blocks posting.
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

/** True when the signed-in user authored the comment (emails compare case-insensitively). */
export function isCommentAuthor(
  comment: CommentView,
  currentUserEmail: string | null | undefined,
): boolean {
  return Boolean(
    currentUserEmail &&
      comment.author_email &&
      comment.author_email.toLowerCase() === currentUserEmail.toLowerCase(),
  );
}

/**
 * Who may cancel a run: whoever may react at all and is an artifact owner/editor or the author
 * of the comment that started the run. Read-only viewers and non-author contributors may still
 * use every other reaction.
 */
export function canCancelRun(input: {
  canReact: boolean;
  canCancelAnyRun: boolean;
  isOwnComment: boolean;
}): boolean {
  return input.canReact && (input.canCancelAnyRun || input.isOwnComment);
}

/**
 * True once a cancel is in flight for the comment or a 🚫 from anyone is already on it. The
 * reaction is checked without regard to who added it, so a run cancelled from another session or
 * by another authorized person still shows as requested here.
 */
export function isCancelRequested(comment: CommentView, cancelling: boolean): boolean {
  return (
    cancelling || (comment.reactions ?? []).some((r) => r.emoji === CANCEL_RUN_EMOJI && r.count > 0)
  );
}

/**
 * Compact relative timestamp for a comment's metadata line: `just now`, `4m ago`, `3h ago`,
 * `2d ago`, then an absolute date. Comment threads stay readable without a wall clock
 * repeated on every row, while `just now` still acknowledges a comment posted a second ago.
 */
export function commentTimeAgo(createdAt: number, now = Date.now()): string {
  const diff = Math.max(0, now - createdAt);
  const minutes = Math.floor(diff / 60_000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days}d ago`;
  return new Date(createdAt).toLocaleDateString();
}

/** Live runs attached to one comment: the shared step feeds plus their 1s elapsed tick. */
function LiveAgentRuns({
  entries,
  comment,
  canCancel,
  cancelling,
  onCancel,
}: {
  entries: AgentRunLiveView[];
  comment: CommentView;
  canCancel: boolean;
  cancelling: boolean;
  onCancel: (comment: CommentView) => void;
}) {
  const sharedNowFor = useContext(RunNowContext);
  const localNowFor = useAgentRunNow(sharedNowFor ? EMPTY_RUNS : entries);
  const nowFor = sharedNowFor ?? localNowFor;
  // The daemon cancels a run when it sees a 🚫 reaction on the comment, so "Cancel run" is that
  // reaction applied for the viewer; once it is requested the control shows the pending state.
  const cancelRequested = isCancelRequested(comment, cancelling);
  return (
    <div className="mt-1.5 space-y-2" role="status" aria-live="polite" data-testid="agent-progress-indicator">
      {entries.map((entry) => (
        <AgentStepFeed
          key={runKey(entry)}
          entry={entry}
          now={nowFor(entry)}
          cancelRequested={cancelRequested}
          onCancel={canCancel ? () => onCancel(comment) : undefined}
        />
      ))}
    </div>
  );
}

export function activeMentionToken(text: string, caret: number): { start: number; query: string } | null {
  const before = text.slice(0, caret);
  const match = /(^|[\s(])@([A-Za-z0-9._%+-]*)$/.exec(before);
  if (!match) return null;
  const query = match[2] ?? '';
  return { start: before.length - query.length - 1, query };
}

/**
 * Comment composer kept separate from the thread tree so typing only re-renders the draft
 * controls, mention popover, and offline-agent hint — never the threads underneath.
 */
function CommentComposer({
  slug,
  comments,
  replyTo,
  setReplyTo,
  getAnchor,
  onChange,
  onError,
  textareaRef,
}: {
  slug: string;
  comments: CommentView[];
  replyTo: string | null;
  setReplyTo: (next: string | null) => void;
  getAnchor?: (() => CommentAnchorView | null) | undefined;
  onChange: () => void;
  onError: (message: string | null) => void;
  textareaRef: React.RefObject<HTMLTextAreaElement | null>;
}) {
  const [body, setBody] = useState('');
  const [composerAnchor, setComposerAnchor] = useState<CommentAnchorView | null>(null);
  const composerAnchorRef = useRef<CommentAnchorView | null>(null);
  const [anchorSelection, setAnchorSelection] = useState(true);
  const [mentionables, setMentionables] = useState<{
    emails: string[];
    groups: string[];
    /** `undefined` until the list has loaded (or on an older server that omits it), so nothing guesses whether an agent is online. */
    agents: ConnectedAgentView[] | undefined;
  }>({
    emails: [],
    groups: [],
    agents: undefined,
  });
  const [mention, setMention] = useState<{ start: number; query: string } | null>(null);
  const [mentionIndex, setMentionIndex] = useState(0);
  const [busy, setBusy] = useState(false);
  const rafRef = useRef<number | null>(null);

  // Cancel a pending caret-placement frame when the composer unmounts first.
  useEffect(() => {
    return () => {
      if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
    };
  }, []);

  const loadMentionables = useCallback(async (): Promise<void> => {
    try {
      const result = await api.mentionables(slug);
      // An absent `agents` key stays `undefined`: the composer must not claim no agent is online
      // merely because the server does not list them.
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

  const captureAnchor = (): void => {
    if (composerAnchorRef.current) return;
    const anchor = getAnchor?.();
    if (anchor) {
      composerAnchorRef.current = anchor;
      setComposerAnchor(anchor);
    }
  };

  const clearAnchor = (): void => {
    composerAnchorRef.current = null;
    setComposerAnchor(null);
  };

  const insertMention = (candidate: MentionCandidate): void => {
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
  };

  const syncMention = (value: string, caret: number): void => {
    setMention(activeMentionToken(value, caret));
    setMentionIndex(0);
  };

  const submit = async (parentId: string | null, sendToAgent = false): Promise<void> => {
    if (body.trim().length === 0 || busy) return;
    setBusy(true);
    onError(null);
    try {
      const captured = composerAnchorRef.current ?? getAnchor?.() ?? null;
      const anchor = parentId === null && anchorSelection ? captured ?? undefined : undefined;
      await api.addComment(slug, body.trim(), parentId ?? undefined, {
        ...(anchor ? { anchor } : {}),
        ...(sendToAgent ? { send_to_agent: true } : {}),
      });
      setBody('');
      setReplyTo(null);
      clearAnchor();
      onChange();
    } catch (err) {
      onError(err instanceof ApiError ? err.message : 'Could not post the comment.');
    } finally {
      setBusy(false);
    }
  };

  const replyingToThread = replyTo ? comments.find((comment) => comment.id === replyTo) ?? null : null;
  // The composer names the thread root's author, so a reply deep in a thread still reads clearly.
  const replyRoot = replyTo ? commentThreadRoot(comments, replyTo) : null;
  const replyAuthor =
    (replyRoot ?? replyingToThread)?.author_label ??
    (replyRoot ?? replyingToThread)?.author_email ??
    'this thread';
  // Advisory only: an offline `@mention`, or nothing online to answer "Send to agent".
  const agentNotice = offlineAgentNotice(body, mentionables.agents);

  return (
    <form
      className="commentBox"
      onSubmit={(event) => {
        event.preventDefault();
        void submit(replyTo);
      }}
    >
      {replyingToThread ? (
        <p className="comment-reply-banner">
          <span className="truncate">
            Replying to <strong>{replyingToThread.author_label ?? replyingToThread.author_email ?? 'thread'}</strong>
          </span>
        </p>
      ) : null}
      {replyTo === null && getAnchor ? (
        <div className="comment-anchor-row">
          <label className="comment-anchor-toggle">
            <input
              type="checkbox"
              checked={anchorSelection}
              onChange={(event) => setAnchorSelection(event.target.checked)}
            />
            Anchor to my current selection
          </label>
          {composerAnchor ? (
            <span className="comment-anchor-chip" data-testid="composer-anchor">
              ↳ {describeAnchor(composerAnchor)}
              <button
                type="button"
                onClick={clearAnchor}
                className="comment-anchor-clear"
                aria-label="Clear anchor"
              >
                ×
              </button>
            </span>
          ) : null}
        </div>
      ) : null}
      <label className="sr-only" htmlFor="comment-body">
        Comment
      </label>
      <div className="relative">
        <textarea
          id="comment-body"
          ref={textareaRef}
          value={body}
          onFocus={captureAnchor}
          onKeyDown={(event) => {
            if (!mention || candidates.length === 0) return;
            if (event.key === 'ArrowDown') {
              event.preventDefault();
              setMentionIndex((current) => (current + 1) % candidates.length);
            } else if (event.key === 'ArrowUp') {
              event.preventDefault();
              setMentionIndex((current) => (current - 1 + candidates.length) % candidates.length);
            } else if (event.key === 'Enter' || event.key === 'Tab') {
              event.preventDefault();
              const candidate = candidates[mentionIndex];
              if (candidate) insertMention(candidate);
            } else if (event.key === 'Escape') {
              event.preventDefault();
              setMention(null);
            }
          }}
          onChange={(event) => {
            captureAnchor();
            setBody(event.target.value);
            syncMention(event.target.value, event.target.selectionStart ?? event.target.value.length);
          }}
          rows={2}
          className="comment-input"
          placeholder={replyTo ? `Reply to ${replyAuthor}…` : 'Add a comment…'}
          aria-autocomplete="list"
          aria-expanded={mention !== null && candidates.length > 0}
        />
        {mention && candidates.length > 0 ? (
          <ul
            role="listbox"
            aria-label="Mention a teammate or group"
            data-testid="mention-popover"
            className="curio-overlay-shadow absolute left-0 top-full z-30 mt-1 max-h-52 w-full overflow-auto border border-[var(--color-line-strong)] bg-[var(--color-surface)] p-1 text-sm"
          >
            {candidates.map((candidate, index) => (
              <li key={`${candidate.kind}:${candidate.value}`}>
                <button
                  type="button"
                  role="option"
                  aria-selected={index === mentionIndex}
                  data-touch-target
                  onMouseDown={(event) => {
                    event.preventDefault();
                    insertMention(candidate);
                  }}
                  className={`flex w-full items-center gap-2 px-2 py-1 text-left ${
                    index === mentionIndex ? 'bg-[var(--color-surface-hover)]' : ''
                  }`}
                >
                  <span
                    className={`border px-1.5 py-0.5 font-mono text-[10px] uppercase tracking-wide ${
                      candidate.kind === 'agent'
                        ? 'border-[var(--color-info)] bg-[var(--color-info-soft)] text-[var(--color-info)]'
                        : 'border-[var(--color-line)] text-[var(--color-muted)]'
                    }`}
                  >
                    {candidate.kind === 'agent' ? (candidate.online ? 'agent · on' : 'agent') : candidate.kind}
                  </span>
                  <span className="min-w-0 flex-1 truncate">{candidate.value}</span>
                </button>
              </li>
            ))}
          </ul>
        ) : null}
      </div>
      {agentNotice ? (
        <p
          className="comment-agent-notice"
          data-testid="offline-agent-notice"
        >
          {agentNotice}
        </p>
      ) : null}
      <div className="commentBox-actions">
        <button
          type="submit"
          disabled={busy || body.trim().length === 0}
          className="btn btn-soft"
        >
          <Send aria-hidden="true" />
          {busy ? 'Posting…' : 'Post comment'}
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={() => void submit(replyTo, true)}
          className="btn btn-ghost"
          data-testid="send-to-agent"
        >
          Send to agent
        </button>
        {replyTo ? (
          <button type="button" onClick={() => setReplyTo(null)} className="btn btn-ghost">
            Cancel reply
          </button>
        ) : null}
      </div>
    </form>
  );
}

/**
 * Anchored comment threads (CO-1..CO-4) with `@mention` autocomplete and allowlisted emoji
 * reactions (M25). Every chip is `0px` with a `1px` hairline; the mention popover is keyboard
 * driven (ArrowUp/ArrowDown/Enter/Tab/Escape) and announces the active option.
 */
export function CommentRail({
  slug,
  comments,
  canComment,
  onChange,
  currentUserEmail,
  isArtifactOwner = false,
  getAnchor,
  onJump,
  canReact = true,
  canCancelAnyRun = false,
  agentProgress = [],
  focusCommentId = null,
}: CommentRailProps) {
  const [replyTo, setReplyTo] = useState<string | null>(null);
  const [reactionPickerFor, setReactionPickerFor] = useState<string | null>(null);
  const [emojiSearch, setEmojiSearch] = useState('');
  const [emojiCategory, setEmojiCategory] = useState<'All' | ReactionEmojiCategory>('All');
  const [pendingDelete, setPendingDelete] = useState<CommentView | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState('');
  const [savingEdit, setSavingEdit] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showResolved, setShowResolved] = useState(false);
  const sectionRef = useRef<HTMLElement | null>(null);
  // The linked comment is revealed once per id; later comment refreshes must not scroll again.
  const revealedRef = useRef<string | null>(null);
  const focusRoot = focusCommentId ? commentThreadRoot(comments, focusCommentId) : null;
  const focusThreadResolved = focusRoot !== null && focusRoot.resolved_at !== null;
  // Comment ids with a 🚫 cancel request in flight; a second click on one of them is ignored so
  // the reaction is only ever added, never toggled back off, and never sent twice.
  const [cancellingComments, setCancellingComments] = useState<ReadonlySet<string>>(() => new Set());
  // Comment ids with a retry in flight; the Retry control there stays disabled meanwhile so a
  // double click never queues the run twice.
  const [retryingComments, setRetryingComments] = useState<ReadonlySet<string>>(() => new Set());
  // Optimistic reaction totals, keyed by comment; the base comment reference keeps an override
  // from outliving the server snapshot it was derived from.
  const [reactionOverrides, setReactionOverrides] = useState<
    Record<string, { base: CommentView; reactions: ReactionView[] }>
  >({});
  const [reactionBusy, setReactionBusy] = useState<ReadonlySet<string>>(() => new Set());
  const reactionBusyRef = useRef(new Set<string>());
  const [resolvingIds, setResolvingIds] = useState<ReadonlySet<string>>(() => new Set());
  const resolvingRef = useRef(new Set<string>());
  const deleteDialogFocus = useDialogFocusRestore('#discussion-heading');
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  const childrenByParent = useMemo(() => {
    const byId = new Set(comments.map((comment) => comment.id));
    const map = new Map<string | null, CommentView[]>();
    for (const comment of comments) {
      const key = comment.parent_id && byId.has(comment.parent_id) ? comment.parent_id : null;
      const list = map.get(key) ?? [];
      list.push(comment);
      map.set(key, list);
    }
    return map;
  }, [comments]);

  const progressByComment = useMemo(() => groupAgentProgress(agentProgress), [agentProgress]);
  const threads = childrenByParent.get(null) ?? [];
  const replies = (parentId: string): CommentView[] => childrenByParent.get(parentId) ?? [];

  const isOwnComment = useCallback(
    (comment: CommentView): boolean => isCommentAuthor(comment, currentUserEmail),
    [currentUserEmail],
  );
  const canCancelComment = useCallback(
    (comment: CommentView): boolean =>
      canCancelRun({ canReact, canCancelAnyRun, isOwnComment: isOwnComment(comment) }),
    [canReact, canCancelAnyRun, isOwnComment],
  );

  const countDescendants = useCallback((commentId: string): number => {
    const walk = (id: string, seen: Set<string>): number => {
      if (seen.has(id)) return 0;
      seen.add(id);
      let total = 0;
      for (const child of childrenByParent.get(id) ?? []) {
        total += 1 + walk(child.id, seen);
      }
      return total;
    };
    return walk(commentId, new Set());
  }, [childrenByParent]);

  // Counted once while the delete dialog names one comment, never on every rail render.
  const pendingDeleteDescendantCount = useMemo(
    () => (pendingDelete ? countDescendants(pendingDelete.id) : 0),
    [pendingDelete, countDescendants],
  );

  useEffect(() => {
    if (!focusCommentId || revealedRef.current === `${slug}:${focusCommentId}`) return;
    if (!focusRoot) return;
    // A resolved thread is hidden unless "show resolved" is on; turn it on so the card renders,
    // then let the next run of this effect find the element.
    if (focusThreadResolved && !showResolved) {
      setShowResolved(true);
      return;
    }
    const element = sectionRef.current?.querySelector<HTMLElement>(
      `[data-comment-id="${CSS.escape(focusCommentId)}"]`,
    );
    if (!element) return;
    revealedRef.current = `${slug}:${focusCommentId}`;
    element.scrollIntoView({
      block: 'center',
      behavior: prefersReducedMotion() ? 'auto' : 'smooth',
    });
    element.focus({ preventScroll: true });
  }, [slug, focusCommentId, focusRoot, focusThreadResolved, showResolved]);

  const cancelRun = async (comment: CommentView): Promise<void> => {
    if (cancellingComments.has(comment.id)) return;
    setCancellingComments((current) => new Set(current).add(comment.id));
    setError(null);
    try {
      // Add-only on purpose: removing the reaction again would tell a still-running daemon to
      // carry on, which is never what "Cancel run" means.
      await api.react(slug, comment.id, CANCEL_RUN_EMOJI);
      onChange();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not cancel the run.');
    } finally {
      setCancellingComments((current) => {
        const next = new Set(current);
        next.delete(comment.id);
        return next;
      });
    }
  };

  // Asking for a failed or cancelled run again is guarded per comment exactly like cancelling one.
  const retryRun = async (comment: CommentView): Promise<void> => {
    if (retryingComments.has(comment.id)) return;
    setRetryingComments((current) => new Set(current).add(comment.id));
    setError(null);
    try {
      await api.retryCommentAgentRun(slug, comment.id);
      onChange();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not retry the run.');
    } finally {
      setRetryingComments((current) => {
        const next = new Set(current);
        next.delete(comment.id);
        return next;
      });
    }
  };

  const reactionsFor = (comment: CommentView): ReactionView[] => {
    const override = reactionOverrides[comment.id];
    return override && override.base === comment ? override.reactions : comment.reactions ?? [];
  };

  const toggleReaction = async (comment: CommentView, emoji: string): Promise<void> => {
    // 🚫 is the cancel control, so it goes through the guarded add-only path instead of toggling.
    if (emoji === CANCEL_RUN_EMOJI) {
      await cancelRun(comment);
      return;
    }
    const busyKey = `${comment.id}:${emoji}`;
    if (reactionBusyRef.current.has(busyKey)) return;
    const current = reactionsFor(comment);
    const existing = current.find((reaction) => reaction.emoji === emoji);
    const mine = !(existing?.mine ?? false);
    reactionBusyRef.current.add(busyKey);
    setReactionBusy((prev) => new Set(prev).add(busyKey));
    setReactionOverrides((prev) => ({
      ...prev,
      [comment.id]: { base: comment, reactions: applyReactionToggle(current, emoji, mine) },
    }));
    setError(null);
    try {
      const result = mine
        ? await api.react(slug, comment.id, emoji)
        : await api.unreact(slug, comment.id, emoji);
      setReactionOverrides((prev) => {
        const override = prev[comment.id];
        if (!override || override.base !== comment) return prev;
        const reactions = Array.isArray(result?.reactions)
          ? result.reactions
          : applyReactionToggle(current, emoji, mine);
        return { ...prev, [comment.id]: { base: comment, reactions } };
      });
      onChange();
    } catch (err) {
      // Roll the optimistic chip back to the server snapshot from before this action.
      setReactionOverrides((prev) => {
        if (!prev[comment.id]) return prev;
        const next = { ...prev };
        delete next[comment.id];
        return next;
      });
      setError(err instanceof ApiError ? err.message : 'Could not update the reaction.');
    } finally {
      reactionBusyRef.current.delete(busyKey);
      setReactionBusy((prev) => {
        if (!prev.has(busyKey)) return prev;
        const next = new Set(prev);
        next.delete(busyKey);
        return next;
      });
    }
  };

  const resolve = async (id: string): Promise<void> => {
    if (resolvingRef.current.has(id)) return;
    resolvingRef.current.add(id);
    setResolvingIds((prev) => new Set(prev).add(id));
    setError(null);
    try {
      await api.resolveComment(slug, id);
      onChange();
    } catch {
      setError('Could not resolve the thread.');
    } finally {
      resolvingRef.current.delete(id);
      setResolvingIds((prev) => {
        if (!prev.has(id)) return prev;
        const next = new Set(prev);
        next.delete(id);
        return next;
      });
    }
  };

  const saveEdit = async (commentId: string): Promise<void> => {
    const trimmed = editDraft.trim();
    if (!trimmed || savingEdit) return;
    setSavingEdit(true);
    setError(null);
    try {
      await api.editComment(slug, commentId, trimmed);
      setEditingId(null);
      setEditDraft('');
      onChange();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not update the comment.');
    } finally {
      setSavingEdit(false);
    }
  };

  const confirmDelete = async (): Promise<void> => {
    if (!pendingDelete || deleting) return;
    setDeleting(true);
    setError(null);
    try {
      await api.deleteComment(slug, pendingDelete.id);
      if (replyTo === pendingDelete.id) setReplyTo(null);
      setPendingDelete(null);
      onChange();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not delete the comment.');
    } finally {
      setDeleting(false);
    }
  };

  const pickerComment = useMemo(
    () => (reactionPickerFor === null ? undefined : comments.find((comment) => comment.id === reactionPickerFor)),
    [reactionPickerFor, comments],
  );
  const pickerCanCancel = useMemo(
    () => pickerComment !== undefined && canCancelComment(pickerComment),
    [pickerComment, canCancelComment],
  );

  const filteredEmojis = useMemo(() => {
    const q = emojiSearch.trim().toLowerCase();
    return REACTION_EMOJI_CATALOG.filter((entry) => {
      // 🚫 cancels the agent run, so it is only offered where cancelling is allowed.
      if (entry.emoji === CANCEL_RUN_EMOJI && !pickerCanCancel) return false;
      if (emojiCategory !== 'All' && entry.category !== emojiCategory) return false;
      if (!q) return true;
      return (
        entry.name.toLowerCase().includes(q) ||
        entry.keywords.toLowerCase().includes(q) ||
        entry.emoji === q
      );
    });
  }, [emojiCategory, emojiSearch, pickerCanCancel]);

  const togglePickerFor = (commentId: string): void => {
    if (reactionPickerFor === commentId) {
      setReactionPickerFor(null);
      return;
    }
    setEmojiSearch('');
    setEmojiCategory('All');
    setReactionPickerFor(commentId);
  };

  useEffect(() => {
    if (reactionPickerFor === null) return;
    const onPointerDown = (event: PointerEvent): void => {
      const target = event.target;
      if (
        target instanceof Element &&
        (target.closest('[data-testid="reaction-picker"]') ||
          target.closest('[data-testid="add-reaction-trigger"]'))
      ) {
        return;
      }
      setReactionPickerFor(null);
    };
    document.addEventListener('pointerdown', onPointerDown);
    return () => document.removeEventListener('pointerdown', onPointerDown);
  }, [reactionPickerFor]);

  const reactionRow = (comment: CommentView): React.ReactElement | null => {
    const active = reactionsFor(comment).filter((entry) => entry.count > 0);
    const pickerOpen = reactionPickerFor === comment.id;
    if (active.length === 0 && !pickerOpen) return null;
    return (
      <div className="comment-reactions" data-testid="comment-reactions">
        {active.length > 0 ? (
          <div className="comment-reaction-chips">
            {active.map((reaction) => (
              <button
                key={reaction.emoji}
                type="button"
                // 🚫 is the cancel control: it stays disabled wherever cancelling is not allowed.
                disabled={
                  !canReact ||
                  (reaction.emoji === CANCEL_RUN_EMOJI && !canCancelComment(comment)) ||
                  reactionBusy.has(`${comment.id}:${reaction.emoji}`)
                }
                onClick={() => void toggleReaction(comment, reaction.emoji)}
                aria-pressed={reaction.mine}
                aria-label={`${reaction.emoji} ${reaction.count} reaction(s)`}
                className={`curio-chat-pill comment-reaction${reaction.mine ? ' comment-reaction-mine' : ''}`}
                data-testid={`reaction-${reaction.emoji}`}
                data-touch-target
              >
                <span aria-hidden="true">{reaction.emoji}</span>
                <span>{reaction.count}</span>
              </button>
            ))}
          </div>
        ) : null}
        {pickerOpen && canReact ? (
          <div
            data-testid="reaction-picker"
            onKeyDown={(event) => {
              if (event.key === 'Escape') setReactionPickerFor(null);
            }}
            className="curio-overlay-shadow w-64 border border-[var(--color-line-strong)] bg-[var(--color-surface)] p-2 text-xs"
          >
            <input
              autoFocus
              type="search"
              value={emojiSearch}
              onChange={(event) => setEmojiSearch(event.target.value)}
              placeholder="Search emojis…"
              aria-label="Search emojis"
              data-testid="emoji-search-input"
              className="w-full border border-[var(--color-line)] bg-[var(--color-surface)] px-2 py-1 text-xs text-[var(--color-ink)]"
            />
            <div className="mt-1.5 flex flex-wrap gap-1 border-b border-[var(--color-line)] pb-1.5" role="tablist" aria-label="Emoji categories">
              {(['All', ...REACTION_EMOJI_CATEGORIES] as const).map((cat) => (
                <button
                  key={cat}
                  type="button"
                  role="tab"
                  aria-selected={emojiCategory === cat}
                  onClick={() => setEmojiCategory(cat)}
                  className={`px-1.5 py-0.5 font-mono text-[10px] ${
                    emojiCategory === cat
                      ? 'bg-[var(--color-ink)] text-[var(--color-ink-inverted)]'
                      : 'text-[var(--color-muted)] hover:bg-[var(--color-surface-hover)] hover:text-[var(--color-ink)]'
                  }`}
                >
                  {cat}
                </button>
              ))}
            </div>
            <div className="mt-1.5 grid max-h-40 grid-cols-7 gap-0.5 overflow-y-auto">
              {filteredEmojis.map((entry) => (
                <button
                  key={entry.emoji}
                  type="button"
                  title={entry.name}
                  aria-label={`React with ${entry.name}`}
                  data-testid={`reaction-${entry.emoji}`}
                  onClick={() => {
                    setReactionPickerFor(null);
                    void toggleReaction(comment, entry.emoji);
                  }}
                  className="grid h-7 w-7 place-items-center text-base hover:bg-[var(--color-surface-hover)]"
                >
                  <span aria-hidden="true">{entry.emoji}</span>
                </button>
              ))}
              {filteredEmojis.length === 0 ? (
                <p className="col-span-7 py-2 text-center text-[11px] text-[var(--color-muted)]">No matching emojis</p>
              ) : null}
            </div>
          </div>
        ) : null}
      </div>
    );
  };

  const mentionChipList = (comment: CommentView): React.ReactElement | null => {
    const mentions = comment.mentions ?? [];
    if (mentions.length === 0) return null;
    return (
      <p className="comment-mentions">
        {mentions.map((entry) => (
          <span
            key={`${entry.principal_kind}:${entry.principal}`}
            className="comment-mention"
          >
            {entry.principal_kind === 'group' ? `group:${entry.principal}` : `@${entry.principal}`}
          </span>
        ))}
      </p>
    );
  };

  const renderCardEntry = (comment: CommentView, depth = 0): React.ReactElement => {
    const mine = isOwnComment(comment);
    const author = comment.author_label ?? comment.author_email ?? 'unknown';
    const isFocusTarget = comment.id === focusCommentId;
    return (
      <div
        className={`comment-entry${depth > 0 ? ' comment-entry-reply' : ''} ${
          isFocusTarget
            ? 'outline-none ring-2 ring-inset ring-[var(--color-accent)]'
            : ''
        }`}
        // Soft reply boxes are painted by CSS, so the focus highlight goes inline.
        style={isFocusTarget ? { backgroundColor: 'var(--color-accent-soft)' } : undefined}
        data-testid={depth > 0 ? 'comment-reply-bubble' : 'comment-bubble'}
        data-comment-id={comment.id}
        data-review-target={isFocusTarget ? 'true' : undefined}
        data-depth={depth}
        data-own={mine ? 'true' : 'false'}
        // Programmatic focus target for the reveal; never an extra tab stop.
        tabIndex={isFocusTarget ? -1 : undefined}
      >
        <div className="person">
          <Avatar name={author} email={comment.author_email} />
          <div className="person-body">
            <div className="person-line">
              <span className="person-name">{author}</span>
              {comment.author_via === 'agent' ? (
                <span
                  data-testid={comment.agent_name ? 'comment-agent-name-pill' : 'comment-agent-badge'}
                  className={`status comment-agent-pill${comment.agent_name ? '' : ' comment-agent-generic'}`}
                >
                  {comment.agent_name ? `@${comment.agent_name}` : 'agent'}
                </span>
              ) : null}
              {comment.author_via !== 'agent' &&
              (comment.sent_to_agent || /(^|\s)@(agent|pi)\b/i.test(comment.body)) ? (
                <span
                  data-testid="comment-sent-to-agent-badge"
                  title="Sent to connected agent"
                  className="status comment-sent-pill"
                >
                  sent to agent
                </span>
              ) : null}
            </div>
            <span className="person-when">
              <time dateTime={new Date(comment.created_at).toISOString()}>
                {commentTimeAgo(comment.created_at)}
              </time>
              {' · '}v{comment.version}
            </span>
          </div>
        </div>

        {editingId === comment.id ? (
          <form
            onSubmit={(event) => {
              event.preventDefault();
              void saveEdit(comment.id);
            }}
            className="comment-edit"
          >
            <textarea
              autoFocus
              rows={3}
              value={editDraft}
              onChange={(event) => setEditDraft(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Escape') {
                  setEditingId(null);
                  setEditDraft('');
                } else if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
                  event.preventDefault();
                  void saveEdit(comment.id);
                }
              }}
              aria-label="Edit comment"
              data-testid="edit-comment-input"
              className="comment-input comment-edit-input"
            />
            <div className="comment-edit-actions">
              <button
                type="button"
                disabled={savingEdit}
                data-testid="edit-comment-cancel"
                onClick={() => {
                  setEditingId(null);
                  setEditDraft('');
                }}
                className="btn btn-ghost"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={savingEdit || editDraft.trim().length === 0}
                data-testid="edit-comment-save"
                className="btn btn-soft"
              >
                {savingEdit ? 'Saving…' : 'Save'}
              </button>
            </div>
          </form>
        ) : (
          <p className="comment-body">
            {comment.body}
          </p>
        )}

        {mentionChipList(comment)}
        {reactionRow(comment)}
        {/* Retrying a failed or cancelled run needs the same permission as cancelling a live one. */}
        <AgentRunSummaries
          runs={comment.agent_runs}
          canRetry={canCancelComment(comment)}
          retrying={retryingComments.has(comment.id)}
          onRetry={() => void retryRun(comment)}
        />

        {(() => {
          const active = progressByComment.get(comment.id) ?? [];
          if (active.length === 0) return null;
          return (
            <LiveAgentRuns
              entries={active}
              comment={comment}
              canCancel={canCancelComment(comment)}
              cancelling={cancellingComments.has(comment.id)}
              onCancel={(target) => void cancelRun(target)}
            />
          );
        })()}

        <div className="comment-actions">
          {canReact ? (
            <button
              type="button"
              aria-label="Add reaction"
              title="Add reaction"
              data-testid="add-reaction-trigger"
              onClick={() => togglePickerFor(comment.id)}
              className="btn btn-ghost comment-action"
            >
              <SmilePlus aria-hidden="true" />
            </button>
          ) : null}
          {canComment ? (
            <button
              type="button"
              data-testid={`reply-to-${comment.id}`}
              className="btn btn-ghost comment-action"
              onClick={() => {
                setReplyTo(comment.id);
                textareaRef.current?.focus();
              }}
            >
              <Reply aria-hidden="true" />
              Reply
            </button>
          ) : null}
          {mine && editingId !== comment.id ? (
            <button
              type="button"
              data-testid={`edit-comment-${comment.id}`}
              className="btn btn-ghost comment-action"
              onClick={() => {
                setEditingId(comment.id);
                setEditDraft(comment.body);
              }}
            >
              <Pencil aria-hidden="true" />
              Edit
            </button>
          ) : null}
          {mine || isArtifactOwner ? (
            <button
              type="button"
              data-testid={`delete-comment-${comment.id}`}
              className="btn btn-ghost comment-action comment-action-danger"
              onClick={() => setPendingDelete(comment)}
            >
              <Trash2 aria-hidden="true" />
              Delete
            </button>
          ) : null}
        </div>
      </div>
    );
  };

  const renderNestedList = (parentId: string, depth: number, visited: Set<string>): React.ReactElement | null => {
    const childReplies = replies(parentId);
    if (childReplies.length === 0) return null;
    return (
      <ul data-testid="comment-replies" data-depth={depth} className="comment-replies">
        {childReplies.map((child) => {
          if (visited.has(child.id)) return null;
          const nextVisited = new Set(visited);
          nextVisited.add(child.id);
          return (
            <li key={child.id}>
              {renderCardEntry(child, depth)}
              {renderNestedList(child.id, depth + 1, nextVisited)}
            </li>
          );
        })}
      </ul>
    );
  };

  const renderThreadCard = (thread: CommentView): React.ReactElement => {
    const visited = new Set<string>([thread.id]);
    return (
      <li key={thread.id} className="curio-chat-card comment-thread">
        <div className="comment-thread-head">
          {thread.anchor ? (
            <button
              type="button"
              onClick={() => onJump?.(thread.anchor as CommentAnchorView)}
              className="comment-anchor"
              data-testid="comment-anchor"
            >
              ↳ {describeAnchor(thread.anchor)}
            </button>
          ) : null}
          <div className="comment-thread-tools">
            {thread.resolved_at ? (
              <span className="status status-merged comment-resolved-pill">resolved</span>
            ) : canComment ? (
              <button
                type="button"
                className="btn btn-ghost comment-action"
                disabled={resolvingIds.has(thread.id)}
                onClick={() => void resolve(thread.id)}
              >
                <Check aria-hidden="true" />
                Resolve
              </button>
            ) : null}
            {/* Exact handoff of this thread (fetched afresh on click); separate from "Send to agent",
                which posts a new comment addressed to connected agents. */}
            <ReviewItemHandoff
              slug={slug}
              target={{ kind: 'comment', id: thread.id }}
              url={reviewItemPath(slug, { kind: 'comment', id: thread.id })}
              label={`comment by ${thread.author_label ?? thread.author_email ?? 'unknown'}`}
              className="shrink-0"
            />
          </div>
        </div>

        {renderCardEntry(thread, 0)}
        {renderNestedList(thread.id, 1, visited)}
      </li>
    );
  };

  return (
    <RunClockProvider entries={agentProgress}>
      <section
        ref={sectionRef}
        aria-label="Comments"
        className="comment-pane"
      >
        <div className="comment-pane-head">
          <h3 id="discussion-heading" tabIndex={-1} className="comment-pane-title">Discussion</h3>
        <label className="comment-resolved-toggle">
          <input type="checkbox" checked={showResolved} onChange={(event) => setShowResolved(event.target.checked)} />
          show resolved
        </label>
      </div>

      <ul className="comment-thread-list">
        {threads
          .filter((thread) => showResolved || thread.resolved_at === null)
          .map((thread) => renderThreadCard(thread))}
        {threads.length === 0 ? <li className="comment-empty">No comments yet.</li> : null}
      </ul>

        {canComment ? (
          <CommentComposer
            slug={slug}
            comments={comments}
            replyTo={replyTo}
            setReplyTo={setReplyTo}
            getAnchor={getAnchor}
            onChange={onChange}
            onError={setError}
            textareaRef={textareaRef}
          />
        ) : (
          <p className="comment-disabled">
            Comments are disabled here. Contributors and above can comment on private artifacts.
          </p>
        )}

        {/* Reaction and cancel failures are shown to everyone who can react, not only commenters. */}
        {error ? (
          <p
            role="alert"
            data-testid="comment-rail-error"
            className={`comment-error ${canComment ? '' : 'comment-error-standalone'}`}
          >
            {error}
          </p>
        ) : null}

        <Dialog.Root
          open={pendingDelete !== null}
          onOpenChange={(next) => {
            if (!next && !deleting) setPendingDelete(null);
          }}
        >
          <Dialog.Portal>
            <Dialog.Overlay className="fixed inset-0 z-40 bg-black/40" />
            <Dialog.Content
              {...deleteDialogFocus}
              data-testid="delete-comment-dialog"
              className="curio-overlay-shadow fixed left-1/2 top-1/2 z-50 w-[min(26rem,calc(100vw-2rem))] -translate-x-1/2 -translate-y-1/2 border border-[var(--color-line-strong)] bg-[var(--color-surface)] p-5 text-sm text-[var(--color-ink)] outline-none"
            >
              <Dialog.Title className="font-mono text-base font-medium text-[var(--color-ink)]">
                Delete comment
              </Dialog.Title>
              <Dialog.Description className="mt-2 text-sm text-[var(--color-muted)]">
                {pendingDelete && pendingDeleteDescendantCount > 0
                  ? `Delete this comment and its ${pendingDeleteDescendantCount} nested ${pendingDeleteDescendantCount === 1 ? 'reply' : 'replies'}? This cannot be undone.`
                  : 'Delete this comment? This cannot be undone.'}
              </Dialog.Description>
              <div className="mt-5 flex items-center justify-end gap-2">
                <Dialog.Close asChild>
                  <button
                    type="button"
                    disabled={deleting}
                    data-testid="delete-comment-cancel"
                    className="border border-[var(--color-line)] bg-[var(--color-surface)] px-3 py-1.5 text-sm text-[var(--color-ink-soft)] hover:bg-[var(--color-surface-hover)] disabled:opacity-50"
                  >
                    Cancel
                  </button>
                </Dialog.Close>
                <button
                  type="button"
                  disabled={deleting}
                  onClick={() => void confirmDelete()}
                  data-testid="delete-comment-confirm"
                  className="border border-[var(--color-danger)] bg-[var(--color-danger)] px-3 py-1.5 text-sm font-medium text-[var(--color-danger-ink)] hover:opacity-90 disabled:opacity-50"
                >
                  {deleting ? 'Deleting…' : 'Delete comment'}
                </button>
              </div>
            </Dialog.Content>
          </Dialog.Portal>
        </Dialog.Root>
      </section>
    </RunClockProvider>
  );
}
