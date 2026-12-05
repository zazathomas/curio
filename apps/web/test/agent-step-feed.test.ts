import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  AgentRunSummaries,
  AgentStepFeed,
  elapsedLabel,
  formatRunDuration,
  runStatusLabel,
} from '../src/components/CommentRail';
import type { AgentRunLiveView, AgentRunSummaryView } from '../src/lib/api';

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

  it('shows only the command running now, as text, never as markup', () => {
    const html = renderToStaticMarkup(createElement(AgentStepFeed, { entry: liveRun(), now: 43_000 }));
    expect(html).toContain('data-testid="agent-step-feed"');
    // Exactly one step line: the latest command replaces the previous one instead of stacking.
    expect(html.match(/data-testid="agent-step"/g)?.length).toBe(1);
    expect(html).not.toContain('data-testid="agent-step-list"');
    expect(html).toContain(String(liveRun().steps.length).padStart(2, '0'));
    // The newest step wins; older ones are no longer rendered.
    const newest = liveRun().steps[liveRun().steps.length - 1];
    expect(html).toContain(newest.replace(/</g, '&lt;').replace(/>/g, '&gt;'));
    expect(html).not.toContain(liveRun().steps[0]);
    // Without a cancel handler (e.g. reactions not allowed) the feed falls back to the text hint.
    expect(html).toContain('@zee is working… · <span role="timer">42s elapsed</span>');
    expect(html).toContain('react 🚫 to cancel');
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
    // Both the rail and the board drawer render the same feed component.
    expect(rail).toMatch(/<LiveAgentRuns entries=\{active\} comment=\{comment\} canReact=\{canReact\} onReact=/);
    expect(board).toMatch(/const nowFor = useAgentRunNow\(cardProgress\);/);
    expect(board).toMatch(
      /data-testid="board-agent-progress"[\s\S]{0,200}<AgentStepFeed[\s\S]{0,120}now=\{now\(entry\)\}/,
    );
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
