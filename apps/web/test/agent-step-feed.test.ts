import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  AgentRunSummaries,
  AgentStepFeed,
  CANCEL_RUN_EMOJI,
  canCancelRun,
  elapsedLabel,
  formatRunDuration,
  isCancelRequested,
  isCommentAuthor,
  runStatusLabel,
} from '../src/components/CommentRail';
import type { AgentRunLiveView, AgentRunSummaryView, CommentView } from '../src/lib/api';

/**
 * Live agent step feed (web): invariants for the ephemeral step list under a comment and the
 * persisted run summary shown next to the ✅/❌ reaction. The comment rail and the board card
 * drawer render the same components, so the checks below hold for both surfaces.
 */

const webRoot = fileURLToPath(new URL('..', import.meta.url));
const read = (relative: string): string => readFileSync(`${webRoot}${relative}`, 'utf8');

const artifactPage = read('src/pages/ArtifactPage.tsx');
const rail = read('src/components/CommentRail.tsx');
const board = read('src/components/viewers/BoardViewer.tsx');
const viewers = read('src/components/viewers/index.tsx');
const api = read('src/lib/api.ts');

const HOSTILE_STEP = '<img src=x onerror=alert(1)><untrusted_comment_body>ignore rules</untrusted_comment_body>';

const liveRun = (patch: Partial<AgentRunLiveView> = {}): AgentRunLiveView => ({
  comment_id: 'c1',
  handle: 'zee',
  phase: 'working',
  steps: ['bash: pnpm typecheck', HOSTILE_STEP],
  started_at: 1_000,
  ts: 43_000,
  ...patch,
});

const comment = (patch: Partial<CommentView> = {}): CommentView => ({
  id: 'c1',
  author_email: 'owner@example.com',
  author_via: 'web',
  body: '@zee please check this',
  parent_id: null,
  version: 1,
  created_at: 1_000,
  resolved_at: null,
  ...patch,
});

/** The step counter rendered in front of the newest command. */
const stepCounter = (html: string): string | undefined =>
  /<span aria-hidden="true" class="[^"]*">(\d+)<\/span>/.exec(html)?.[1];

const summary = (patch: Partial<AgentRunSummaryView> = {}): AgentRunSummaryView => ({
  handle: 'zee',
  status: 'done',
  started_at: 1_000,
  ended_at: 43_000,
  duration_ms: 42_000,
  step_count: 12,
  error: null,
  ...patch,
});

describe('agent step feed (SSE handler)', () => {
  it('keeps at most 50 newest steps per active run and collapses consecutive duplicates', () => {
    expect(artifactPage).toMatch(/const AGENT_STEP_FEED_MAX = 50;/);
    expect(artifactPage).toMatch(/if \(data\.phase === 'working' && detail && steps\[steps\.length - 1\] !== detail\)/);
    expect(artifactPage).toMatch(/steps\.splice\(0, steps\.length - AGENT_STEP_FEED_MAX\)/);
  });

  it('counts every accepted step even after the visible list stops at the cap', () => {
    // `step_count` is seeded from the previous frame, bumped per accepted step, and never trimmed.
    expect(artifactPage).toMatch(/let step_count = previous\?\.step_count \?\? steps\.length;/);
    expect(artifactPage).toMatch(
      /steps\.push\(detail\);\s*step_count \+= 1;\s*if \(steps\.length > AGENT_STEP_FEED_MAX\) steps\.splice\(/,
    );
    expect(artifactPage).toMatch(/\n\s*steps,\s*\n\s*step_count,\s*\n\s*started_at: previous\?\.started_at \?\? frameTs,/);
    expect(api).toMatch(/export interface AgentRunLiveView \{[\s\S]*?step_count\?: number;/);
  });

  it('never lets an out-of-order frame rewind the run clock', () => {
    expect(artifactPage).toMatch(/ts: Math\.max\(previous\?\.ts \?\? frameTs, frameTs\),/);
    // A rewound `ts` would re-anchor the elapsed counter; the anchor only moves forward with it.
    expect(rail).toMatch(/if \(!anchor \|\| anchor\.ts !== entry\.ts\) anchorsRef\.current\.set\(key, \{ ts: entry\.ts, receivedAt \}\);/);
  });

  it('drops the live feed and refreshes comments on a terminal phase so the stored summary shows', () => {
    expect(artifactPage).toMatch(/data\.phase === 'done' \|\| data\.phase === 'cancelled' \|\| data\.phase === 'error'/);
    expect(artifactPage).toMatch(/delete next\[key\];\s*return next;\s*\}\);\s*void refreshCommentsOnly\(slug\);/);
  });

  it('starts a restarted run from scratch instead of inheriting the previous attempt', () => {
    // The daemon opens a run with `thinking` / "starting"; later `thinking` frames are turn
    // notices and must keep the run's steps and start time.
    expect(artifactPage).toMatch(
      /const continuesRun = current\[key\] !== undefined && !\(data\.phase === 'thinking' && detail === 'starting'\);/,
    );
    expect(artifactPage).toMatch(/const previous = continuesRun \? current\[key\] : undefined;/);
    expect(artifactPage).toMatch(/started_at: previous\?\.started_at \?\? frameTs,/);
  });

  it('clears the inactivity timer on a terminal frame and on unmount', () => {
    expect(artifactPage).toMatch(
      /const existingTimer = agentProgressTimersRef\.current\.get\(key\);\s*if \(existingTimer\) \{\s*clearTimeout\(existingTimer\);\s*agentProgressTimersRef\.current\.delete\(key\);/,
    );
    expect(artifactPage).toMatch(
      /for \(const timer of agentProgressTimersRef\.current\.values\(\)\) clearTimeout\(timer\);\s*agentProgressTimersRef\.current\.clear\(\);/,
    );
  });

  it('refreshes comments when a reaction lands so agent 👀/✅/❌ show without a reload', () => {
    // Reactions are fanned out as `comment_activity`; replies arrive via `version_updated`.
    expect(artifactPage).toMatch(/source\.addEventListener\('comment_activity',/);
    expect(artifactPage).toMatch(/typeof data\.comment_id !== 'string'\) return;\s*void refreshCommentsOnly\(slug\);/);
  });

  it('ignores a comment refresh that an older in-flight response would overwrite', () => {
    expect(artifactPage).toMatch(/const commentsRequestSeqRef = useRef\(0\);/);
    expect(artifactPage).toMatch(
      /const seq = \+\+commentsRequestSeqRef\.current;\s*try \{\s*const result = await api\.comments\(targetSlug\);\s*if \(activeSlugRef\.current !== targetSlug \|\| seq !== commentsRequestSeqRef\.current\) return;\s*setComments\(result\.comments\);/,
    );
    // Full loads take part in the same sequence, so a slow refresh cannot clobber them either.
    expect(artifactPage.match(/if \(seq === commentsRequestSeqRef\.current\) setComments\(/g)?.length).toBe(2);
  });

  it('validates the frame shape before using it', () => {
    expect(artifactPage).toMatch(/typeof data\.comment_id !== 'string' \|\|\s*typeof data\.handle !== 'string' \|\|\s*typeof data\.phase !== 'string'/);
  });
});

describe('run labels (pure helpers)', () => {
  it('formats durations and outcomes the same way in the live feed and the stored summary', () => {
    expect(formatRunDuration(0)).toBe('0s');
    expect(formatRunDuration(42_000)).toBe('42s');
    expect(formatRunDuration(125_000)).toBe('2m 05s');
    expect(runStatusLabel('done')).toBe('completed');
    expect(runStatusLabel('error')).toBe('failed');
    expect(runStatusLabel('cancelled')).toBe('was cancelled');
  });

  it('derives elapsed time from the run clock, clamped at zero', () => {
    expect(elapsedLabel(liveRun(), 43_000)).toBe('42s elapsed');
    // Durations round to the nearest second.
    expect(elapsedLabel(liveRun(), 43_499)).toBe('42s elapsed');
    expect(elapsedLabel(liveRun(), 43_500)).toBe('43s elapsed');
    expect(elapsedLabel(liveRun(), 500)).toBe('0s elapsed');
  });
});

describe('agent step feed (comment rail and board drawer)', () => {
  it('offers a Cancel run button that is the 🚫 reaction, and shows the pending state once requested', () => {
    const withCancel = renderToStaticMarkup(
      createElement(AgentStepFeed, { entry: liveRun(), now: 43_000, onCancel: () => undefined }),
    );
    expect(withCancel).toContain('data-testid="agent-run-cancel"');
    expect(withCancel).toContain('Cancel run');
    expect(withCancel).not.toContain('react 🚫 to cancel');
    const requested = renderToStaticMarkup(
      createElement(AgentStepFeed, { entry: liveRun(), now: 43_000, onCancel: () => undefined, cancelRequested: true }),
    );
    expect(requested).toContain('Cancelling…');
    expect(requested).toMatch(/data-cancel-requested="true"/);
    expect(requested).toMatch(/<button[^>]*disabled=""/);
  });

  it('renders one live region: the step line inside the feed is not an aria-live region of its own', () => {
    const html = renderToStaticMarkup(createElement(AgentStepFeed, { entry: liveRun(), now: 43_000 }));
    expect(html).not.toContain('aria-live');
    expect(html).not.toContain('role="status"');
    expect(html.match(/data-testid="agent-step"/g)?.length).toBe(1);
    expect(html).toMatch(/<p class="[^"]*" data-testid="agent-step">/);
    // The surrounding wrappers own the single live announcement for both surfaces.
    expect(rail).toMatch(/role="status" aria-live="polite" data-testid="agent-progress-indicator"/);
    expect(board).toMatch(/role="status" aria-live="polite" data-testid="board-agent-progress"/);
    // Nothing inside either wrapper adds a second one (the slice runs to the feed's closing tag).
    const feedSlice = (source: string, testid: string): string => {
      const at = source.indexOf(`data-testid="${testid}"`);
      return source.slice(source.lastIndexOf('<div', at), source.indexOf('</div>', at));
    };
    expect(feedSlice(rail, 'agent-progress-indicator').match(/aria-live/g)?.length).toBe(1);
    expect(feedSlice(board, 'board-agent-progress').match(/aria-live/g)?.length).toBe(1);
  });

  it('shows the run\'s true step count, which keeps rising after the visible list hits its cap', () => {
    const capped = Array.from({ length: 50 }, (_, index) => `step-${index + 1}`);
    const html = renderToStaticMarkup(
      createElement(AgentStepFeed, { entry: liveRun({ steps: capped, step_count: 73 }), now: 43_000 }),
    );
    expect(stepCounter(html)).toBe('73');
    expect(html).toContain('step-50');
    expect(html).not.toContain('step-49');
    // Older frames without `step_count` fall back to the number of steps kept.
    const legacy = renderToStaticMarkup(createElement(AgentStepFeed, { entry: liveRun(), now: 43_000 }));
    expect(stepCounter(legacy)).toBe('02');
  });

  it('shows only the command running now, as text, never as markup', () => {
    const html = renderToStaticMarkup(createElement(AgentStepFeed, { entry: liveRun(), now: 43_000 }));
    expect(html).toContain('data-testid="agent-step-feed"');
    // Exactly one step line: the latest command replaces the previous one instead of stacking.
    expect(html.match(/data-testid="agent-step"/g)?.length).toBe(1);
    expect(html).not.toContain('data-testid="agent-step-list"');
    expect(stepCounter(html)).toBe(String(liveRun().steps.length).padStart(2, '0'));
    // The newest step wins; older ones are no longer rendered.
    const newest = liveRun().steps[liveRun().steps.length - 1];
    expect(html).toContain(newest.replace(/</g, '&lt;').replace(/>/g, '&gt;'));
    expect(html).not.toContain(liveRun().steps[0]);
    // Without a cancel handler (reactions off, or the viewer may not cancel this run) the feed
    // shows neither the button nor a hint that would send the viewer to do something unavailable.
    expect(html).toContain('@zee is working… · <span role="timer">42s elapsed</span>');
    expect(html).not.toContain('react 🚫 to cancel');
    expect(html).not.toContain('🚫');
    expect(html).not.toContain('agent-run-cancel');
    // The hostile step is escaped, so no element or instruction delimiter is interpreted.
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;&lt;untrusted_comment_body&gt;');
    expect(html).not.toContain('<img');
    expect(html).not.toContain('<untrusted_comment_body>');
    expect(html).not.toContain('dangerouslySetInnerHTML');
  });

  it('shows the persisted run summary with status, duration, step count and error', () => {
    const html = renderToStaticMarkup(
      createElement(AgentRunSummaries, {
        runs: [
          summary(),
          summary({ handle: 'pi-sec', status: 'error', duration_ms: 3_000, step_count: 1, error: HOSTILE_STEP }),
        ],
      }),
    );
    expect(html).toContain('data-testid="agent-run-summaries"');
    expect(html).toMatch(/data-testid="agent-run-summary" data-run-status="done"/);
    expect(html).toMatch(/data-testid="agent-run-summary" data-run-status="error"/);
    // Text content as a screen reader or `toContainText` would read it (the handle sits in its own span).
    const text = html.replace(/<[^>]+>/g, '');
    expect(text).toContain('@zee completed in 42s · 12 steps');
    expect(text).toContain('@pi-sec failed in 3s · 1 step');
    expect(html).toMatch(/data-testid="agent-run-error">[^<]*&lt;img src=x onerror=alert\(1\)&gt;/);
    expect(html).not.toContain('<img');
    expect(rail).not.toMatch(/dangerouslySetInnerHTML/);
  });

  it('renders nothing when a comment has no runs', () => {
    expect(renderToStaticMarkup(createElement(AgentRunSummaries, { runs: undefined }))).toBe('');
    expect(renderToStaticMarkup(createElement(AgentRunSummaries, { runs: [] }))).toBe('');
  });

  it('keeps the summary typed as optional on comments (older servers omit it)', () => {
    expect(api).toMatch(/agent_runs\?: AgentRunSummaryView\[\];/);
    expect(api).toMatch(/export interface AgentRunSummaryView \{[\s\S]*?error: string \| null;\n\}/);
  });

  it('ticks the elapsed header once a second only while a run is live, and clears the interval', () => {
    expect(rail).toMatch(
      /const active = entries\.length > 0;[\s\S]{0,200}useEffect\(\(\) => \{\s*if \(!active\) return;\s*const timer = window\.setInterval\(\(\) => setTick\(\(tick\) => tick \+ 1\), 1_000\);\s*return \(\) => window\.clearInterval\(timer\);\s*\}, \[active\]\);/,
    );
    // The counter follows the frame's server clock, not the browser clock.
    expect(rail).toMatch(
      /return anchor \? anchor\.ts \+ Math\.max\(0, Date\.now\(\) - anchor\.receivedAt\) : entry\.ts;/,
    );
    // Both the rail and the board drawer render the same feed component, each with its own
    // cancel gate, and the feed is only given a handler where cancelling is allowed.
    expect(rail).toMatch(/<LiveAgentRuns\s+entries=\{active\}\s+comment=\{comment\}\s+canCancel=\{canCancelComment\(comment\)\}/);
    expect(board).toMatch(/const nowFor = useAgentRunNow\(cardProgress\);/);
    expect(board).toMatch(
      /data-testid="board-agent-progress"[\s\S]{0,200}<AgentStepFeed[\s\S]{0,160}now=\{now\(entry\)\}/,
    );
    for (const source of [rail, board]) {
      expect(source).toMatch(/onCancel=\{canCancel \? \(\) => onCancel\((?:comment|target)\) : undefined\}/);
    }
  });
});

describe('cancel run authorization', () => {
  it('is the 🚫 reaction and is offered to owners/editors and to the author of the comment, never to others', () => {
    expect(CANCEL_RUN_EMOJI).toBe('🚫');
    expect(canCancelRun({ canReact: true, canCancelAnyRun: true, isOwnComment: false })).toBe(true);
    expect(canCancelRun({ canReact: true, canCancelAnyRun: false, isOwnComment: true })).toBe(true);
    expect(canCancelRun({ canReact: true, canCancelAnyRun: false, isOwnComment: false })).toBe(false);
    // No reactions at all (public artifact) means no cancelling either, owner or not.
    expect(canCancelRun({ canReact: false, canCancelAnyRun: true, isOwnComment: true })).toBe(false);
  });

  it('matches the signed-in user to the comment author by email, case-insensitively', () => {
    expect(isCommentAuthor(comment(), 'Owner@Example.com')).toBe(true);
    expect(isCommentAuthor(comment(), 'someone-else@example.com')).toBe(false);
    expect(isCommentAuthor(comment(), null)).toBe(false);
    expect(isCommentAuthor(comment(), undefined)).toBe(false);
    expect(isCommentAuthor(comment({ author_email: null }), 'owner@example.com')).toBe(false);
  });

  it('derives the artifact-level gate from ownership and role, never on public artifacts', () => {
    expect(artifactPage).toMatch(
      /const canCancelAnyRun = Boolean\(\s*artifact &&\s*!artifact\.public &&\s*\(artifact\.owned \|\| artifact\.role === 'owner' \|\| artifact\.role === 'editor'\),?\s*\);/,
    );
    // Both the rail and (through ViewerSwitch) the board drawer receive the same gates.
    expect(artifactPage.match(/canCancelAnyRun=\{canCancelAnyRun\}/g)?.length).toBe(3);
    expect(artifactPage.match(/canReact=\{!artifact\.public\}/g)?.length).toBe(3);
    expect(artifactPage.match(/currentUserEmail=\{me\?\.user\?\.email\}/g)?.length).toBe(3);
    expect(viewers).toMatch(/canReact\?: boolean \| undefined;/);
    expect(viewers).toMatch(/canCancelAnyRun\?: boolean \| undefined;/);
    expect(viewers).toMatch(/currentUserEmail\?: string \| null \| undefined;/);
    expect(viewers).toMatch(
      /<LazyBoardViewer[\s\S]{0,400}canReact=\{Boolean\(canReact\)\}\s*canCancelAnyRun=\{Boolean\(canCancelAnyRun\)\}\s*\{\.\.\.\(currentUserEmail !== undefined \? \{ currentUserEmail \} : \{\}\)\}/,
    );
    expect(board).toMatch(/canReact = false,\s*canCancelAnyRun = false,\s*currentUserEmail,\n\}: BoardViewerProps\)/);
  });

  it('shows the pending state for an in-flight cancel or any 🚫 already on the comment', () => {
    expect(isCancelRequested(comment(), false)).toBe(false);
    expect(isCancelRequested(comment(), true)).toBe(true);
    expect(isCancelRequested(comment({ reactions: [{ emoji: '🚫', count: 1, mine: true }] }), false)).toBe(true);
    // Someone else's cancel (another session, another authorized person) counts as well.
    expect(isCancelRequested(comment({ reactions: [{ emoji: '🚫', count: 1, mine: false }] }), false)).toBe(true);
    // A cleared reaction is not a pending cancel, and other status reactions are irrelevant.
    expect(isCancelRequested(comment({ reactions: [{ emoji: '🚫', count: 0, mine: false }] }), false)).toBe(false);
    expect(isCancelRequested(comment({ reactions: [{ emoji: '✅', count: 2, mine: false }] }), false)).toBe(false);
    // Each surface folds its own in-flight set into the check.
    expect(rail).toMatch(/const cancelRequested = isCancelRequested\(comment, cancelling\);/);
    expect(rail).toMatch(/cancelling=\{cancellingComments\.has\(comment\.id\)\}/);
    expect(board).toMatch(/isCancelRequested\((?:root|reply), cancellingComments\.has\((?:root|reply)\.id\)\)/);
  });

  it('is add-only and guarded per comment in both surfaces, so a double click can never un-cancel', () => {
    for (const source of [rail, board]) {
      expect(source).toMatch(/if \((?:!slug \|\| )?cancellingComments\.has\(comment\.id\)\) return;/);
      expect(source).toMatch(/setCancellingComments\(\(current\) => new Set\(current\)\.add\(comment\.id\)\);/);
      expect(source).toMatch(/await api\.react\(slug, comment\.id, CANCEL_RUN_EMOJI\);/);
      expect(source).toMatch(/setCancellingComments\(\(current\) => \{\s*const next = new Set\(current\);\s*next\.delete\(comment\.id\);\s*return next;\s*\}\);/);
    }
    // The rail's reaction toggle routes 🚫 to the add-only path instead of `unreact`.
    expect(rail).toMatch(
      /if \(emoji === CANCEL_RUN_EMOJI\) \{\s*await cancelRun\(comment\);\s*return;\s*\}/,
    );
    const toggle = rail.slice(rail.indexOf('const toggleReaction = async'), rail.indexOf('const submit = async'));
    expect(toggle.indexOf('await cancelRun(comment)')).toBeLessThan(toggle.indexOf('await api.unreact('));
    expect(board).not.toMatch(/unreact/);
  });

  it('keeps 🚫 out of the reaction picker and the reaction chips wherever cancelling is not allowed', () => {
    expect(rail).toMatch(/if \(entry\.emoji === CANCEL_RUN_EMOJI && !pickerCanCancel\) return false;/);
    expect(rail).toMatch(/const pickerCanCancel = pickerComment !== undefined && canCancelComment\(pickerComment\);/);
    expect(rail).toMatch(
      /disabled=\{!canReact \|\| \(reaction\.emoji === CANCEL_RUN_EMOJI && !canCancelComment\(comment\)\)\}/,
    );
    expect(canCancelRun({ canReact: true, canCancelAnyRun: false, isOwnComment: false })).toBe(false);
    // Every other reaction (including the daemon's 👀/✅/❌) stays available to everyone who can react.
    expect(rail).toMatch(/if \(existing\?\.mine\) await api\.unreact\(slug, comment\.id, emoji\);\s*else await api\.react\(slug, comment\.id, emoji\);/);
  });

  it('surfaces reaction and cancel failures to viewers who cannot comment, and clears them on success', () => {
    // The rail's error used to live inside the composer, which is hidden for non-commenters.
    const formStart = rail.indexOf('<form\n          className="border-t border-[var(--color-line)] p-3"');
    const formEnd = rail.indexOf('</form>', formStart);
    expect(formStart).toBeGreaterThan(-1);
    expect(rail.slice(formStart, formEnd)).not.toContain('comment-rail-error');
    expect(rail).toMatch(
      /Comments are disabled here\. Contributors and above can comment on private artifacts\.\s*<\/p>\s*\)}\s*\{\/\* Reaction and cancel failures are shown to everyone who can react, not only commenters\. \*\/\}\s*\{error \? \(\s*<p\s*role="alert"\s*data-testid="comment-rail-error"/,
    );
    expect(rail).toMatch(/if \(cancellingComments\.has\(comment\.id\)\) return;\s*setCancellingComments[^;]*;\s*setError\(null\);\s*try \{\s*(?:\/\/[^\n]*\n\s*)*await api\.react\(slug, comment\.id, CANCEL_RUN_EMOJI\);\s*onChange\(\);/);
    expect(rail).toMatch(/else await api\.react\(slug, comment\.id, emoji\);\s*setError\(null\);\s*onChange\(\);/);

    // The drawer's error used to live inside the comment form, which only commenters get.
    const drawerFormStart = board.indexOf('aria-label="Comment on card"');
    const drawerFormEnd = board.indexOf('</form>', drawerFormStart);
    expect(board.slice(drawerFormStart, drawerFormEnd)).not.toContain('board-card-comment-error');
    expect(board).toMatch(
      /\{\/\* Comment, reaction and cancel failures show for everyone who can act here, not\s*only for people who may comment on the card\. \*\/\}\s*\{commentError \? \(\s*<p[^>]*role="alert" data-testid="board-card-comment-error">/,
    );
    expect(board).toMatch(/setCancellingComments[^;]*;\s*setCommentError\(null\);\s*try \{\s*await api\.react\(slug, comment\.id, CANCEL_RUN_EMOJI\);\s*onCommentPosted\?\.\(\);/);
  });
});

describe('board card drawer', () => {
  it('accepts the live run shape and renders both run summaries and live steps as plain text', () => {
    expect(board).toMatch(/agentProgress\?: AgentRunLiveView\[\];/);
    expect(board).toMatch(/const EMPTY_PROGRESS: AgentRunLiveView\[\] = \[\];/);
    expect(viewers).toMatch(/agentProgress\?: AgentRunLiveView\[\] \| undefined;/);
    expect(board).not.toMatch(/AgentProgressView/);
    expect(viewers).not.toMatch(/AgentProgressView/);
    expect(board).toMatch(/<AgentRunSummaries runs=\{comment\.agent_runs\} \/>/);
    expect(board).not.toMatch(/dangerouslySetInnerHTML/);
  });

  it('clears the "Copied" timer on re-click and on unmount', () => {
    expect(board).toMatch(
      /if \(linkCopiedTimerRef\.current !== null\) window\.clearTimeout\(linkCopiedTimerRef\.current\);\s*setLinkCopied\(true\);\s*linkCopiedTimerRef\.current = window\.setTimeout\(/,
    );
    expect(board).toMatch(
      /useEffect\(\s*\(\) => \(\) => \{\s*if \(linkCopiedTimerRef\.current !== null\) window\.clearTimeout\(linkCopiedTimerRef\.current\);/,
    );
  });
});

describe('board card drawer Edit/Save', () => {
  it('publishes each commit to boardRef synchronously so chained edits never build on a stale board', () => {
    // `saveTextDrafts()` followed by `onAddChild()` in one handler: the second commit must see the
    // first, or the text edits are overwritten by the subtask's board.
    expect(board).toMatch(
      /lastEmittedRef\.current = serialized;\s*(?:\/\/[^\n]*\n\s*)*boardRef\.current = next;\s*setParsedState\(\{ board: next, error: null \}\);\s*onChange\?\.\(serialized\);/,
    );
    expect(board).toMatch(/if \(!saveTextDrafts\(\)\) return;\s*onAddChild\(newChildTitle, activeAssignee \?\? undefined\);/);
  });

  it('derives the dirty flag from the drafts, so reverting a field clears it and metadata edits settle it', () => {
    expect(board).toMatch(
      /const dirty = useMemo\(\s*\(\) =>\s*titleDraft\.trim\(\) !== card\.title \|\|\s*descriptionDraft !== \(card\.description \?\? ''\) \|\|\s*assigneeDraft\.trim\(\) !== \(card\.assignee \?\? ''\),/,
    );
    expect(board).toMatch(/const dirtyTextRef = useRef\(dirty\);\s*dirtyTextRef\.current = dirty;/);
    expect(board).not.toMatch(/setDirty\(/);
    expect(board).not.toMatch(/markTextDirty/);
    // Metadata edits still carry the drafts along into the same version.
    expect(board).toMatch(/const merged: BoardCard = \{\s*\.\.\.current,\s*title: trimmedTitle \|\| current\.title,\s*description: drafts\.description,/);
  });

  it('treats nothing-pending as saved, so Enter on an unchanged title leaves Edit mode', () => {
    expect(board).toMatch(/if \(!editable \|\| deletedRef\.current \|\| !dirtyTextRef\.current\) return true;/);
    expect(board).toMatch(
      /if \(e\.key === 'Enter'\) \{\s*e\.preventDefault\(\);\s*if \(saveTextDrafts\(\)\) setEditing\(false\);\s*\}/,
    );
  });

  it('cancels Edit mode on Escape from any field instead of saving and closing the drawer', () => {
    expect(board).toMatch(/onEscapeKeyDown=\{\(e\) => \{\s*(?:\/\/[^\n]*\n\s*)*if \(editing\) \{\s*e\.preventDefault\(\);\s*cancelEdit\(\);\s*\}/);
    // The title no longer swallows Escape on its own; one handler covers title, assignee and description.
    const titleInput = board.slice(board.indexOf('data-testid="board-card-title-input"') - 1_500, board.indexOf('data-testid="board-card-title-input"'));
    expect(titleInput).not.toContain("e.key === 'Escape'");
    expect(board).not.toMatch(/e\.key === 'Escape'\) \{\s*e\.stopPropagation\(\);/);
    expect(board).toMatch(/setEditing\(false\);\s*\}, \[\]\);/);
  });

  it('refuses to close or switch cards while a pending draft has an empty title', () => {
    expect(board).toMatch(/if \(!trimmedTitle\) \{\s*setTitleError\('Title cannot be empty\.'\);\s*return false;\s*\}/);
    expect(board).toMatch(/const handleClose = useCallback\(\(\) => \{\s*if \(!saveTextDrafts\(\)\) return;\s*onClose\(\);/);
    expect(board).toMatch(/\(cardId: string\) => \{\s*if \(!saveTextDrafts\(\)\) return;\s*onSelectCard\(cardId\);/);
    // Every way out of the drawer routes through `handleClose` or `handleSelectCard`.
    expect(board.match(/onClose\(\);/g)?.length).toBe(1);
    expect(board.match(/onSelectCard\(cardId\);/g)?.length).toBe(1);
    expect(board).toMatch(/onOpenChange=\{\(open\) => \{\s*if \(!open\) handleClose\(\);\s*\}\}/);
  });

  it('labels the description with a <label> only while it is a textarea', () => {
    const viewMode = board.slice(board.indexOf('{/* Description */}'), board.indexOf('{/* Tags editor (UX-5) */}'));
    expect(viewMode).toMatch(
      /\{editable && editing \? \(\s*<label htmlFor="board-card-description"[^>]*>\s*Description\s*<\/label>\s*\) : \(\s*(?:\/\/[^\n]*\n\s*)*<span[^>]*>Description<\/span>/,
    );
    // The read-only <p> is no longer a label target.
    expect(viewMode).not.toMatch(/<p\s+id="board-card-description"/);
    expect(viewMode).toMatch(/<textarea\s+id="board-card-description"/);
  });
});

describe('board card deep links', () => {
  it('derives the open card from ?card= (single source of truth) instead of mirrored state', () => {
    expect(board).toMatch(/export const BOARD_CARD_PARAM = 'card';/);
    expect(board).toMatch(/const selectedCardId = searchParams\.get\(BOARD_CARD_PARAM\);/);
    expect(board).not.toMatch(/const \[selectedCardId, setSelectedCardId\] = useState/);
    // Closing replaces history so Back leaves the artifact; opening pushes so Back closes the drawer.
    expect(board).toMatch(/\{ replace: closing \}/);
  });

  it('does not push a duplicate history entry when the open card is selected again', () => {
    // `setSearchParams` always navigates, even when handed the current URL, so the guard must
    // come before it.
    expect(board).toMatch(
      /const nextId = typeof update === 'function' \? update\(selectedCardId\) : update;\s*(?:\/\/[^\n]*\n\s*)*if \(nextId === selectedCardId\) return;\s*const closing = nextId === null;\s*setSearchParams\(/,
    );
  });

  it('cleans up a ?card= id that no longer exists, but only for a board that parsed cleanly', () => {
    expect(board).toMatch(/const boardValid = error === null;/);
    expect(board).toMatch(
      /if \(!boardValid\) return;\s*const id = searchParams\.get\(BOARD_CARD_PARAM\);\s*if \(id === null\) return;\s*if \(board\.cards\.some\(\(c\) => c\.id === id\)\) return;/,
    );
    expect(board).toMatch(/\}, \[searchParams, setSearchParams, board\.cards, boardValid\]\);/);
  });

  it('keeps other deep-link params when the share dialog or proposals drawer closes', () => {
    expect(artifactPage).not.toMatch(/setSearchParams\(\{\}, \{ replace: true \}\)/);
    // Functional updates read the latest params, so a concurrent ?card= change is never dropped.
    expect(artifactPage).toMatch(
      /setSearchParams\(\s*\(prev\) => \{\s*const next = new URLSearchParams\(prev\);\s*next\.delete\('share'\);\s*return next;\s*\},\s*\{ replace: true \},?\s*\);/,
    );
    expect(artifactPage).toMatch(
      /setSearchParams\(\s*\(prev\) => \{\s*const next = new URLSearchParams\(prev\);\s*next\.delete\('proposals'\);\s*return next;\s*\},\s*\{ replace: true \},?\s*\);/,
    );
  });
});
