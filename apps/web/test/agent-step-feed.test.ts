import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * Live agent step feed (web): invariants for the ephemeral step list under a comment and the
 * persisted run summary shown next to the ✅/❌ reaction.
 */

const webRoot = fileURLToPath(new URL('..', import.meta.url));
const read = (relative: string): string => readFileSync(`${webRoot}${relative}`, 'utf8');

const artifactPage = read('src/pages/ArtifactPage.tsx');
const rail = read('src/components/CommentRail.tsx');
const api = read('src/lib/api.ts');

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

  it('refreshes comments when a reaction lands so agent 👀/✅/❌ show without a reload', () => {
    // Reactions are fanned out as `comment_activity`; replies arrive via `version_updated`.
    expect(artifactPage).toMatch(/source\.addEventListener\('comment_activity',/);
    expect(artifactPage).toMatch(/typeof data\.comment_id !== 'string'\) return;\s*void refreshCommentsOnly\(slug\);/);
  });

  it('validates the frame shape before using it', () => {
    expect(artifactPage).toMatch(/typeof data\.comment_id !== 'string' \|\|\s*typeof data\.handle !== 'string' \|\|\s*typeof data\.phase !== 'string'/);
  });
});

describe('agent step feed (comment rail)', () => {
  it('renders steps as text in a list, never as markup', () => {
    expect(rail).toMatch(/<ol[^>]*data-testid="agent-step-list"/);
    expect(rail).toMatch(/<li key=\{`\$\{index\}:\$\{step\}`\}[^>]*data-testid="agent-step"/);
    expect(rail).toMatch(/<span className="min-w-0 flex-1 break-words">\{step\}<\/span>/);
    expect(rail).not.toMatch(/dangerouslySetInnerHTML/);
  });

  it('shows the persisted run summary with status, duration, step count and error', () => {
    expect(rail).toMatch(/const runs = comment\.agent_runs \?\? \[\];/);
    expect(rail).toMatch(/data-testid="agent-run-summary"[\s\S]{0,120}data-run-status=\{run\.status\}/);
    expect(rail).toMatch(/formatRunDuration\(run\.duration_ms\)\} · \{run\.step_count\} step/);
    expect(rail).toMatch(/run\.status === 'error' && run\.error \? \([\s\S]{0,200}data-testid="agent-run-error"/);
    expect(rail).not.toMatch(/dangerouslySetInnerHTML/);
  });

  it('keeps the summary typed as optional on comments (older servers omit it)', () => {
    expect(api).toMatch(/agent_runs\?: AgentRunSummaryView\[\];/);
    expect(api).toMatch(/export interface AgentRunSummaryView \{[\s\S]*?error: string \| null;\n\}/);
  });
});

describe('board card deep links', () => {
  const board = read('src/components/viewers/BoardViewer.tsx');
  it('derives the open card from ?card= (single source of truth) instead of mirrored state', () => {
    expect(board).toMatch(/export const BOARD_CARD_PARAM = 'card';/);
    expect(board).toMatch(/const selectedCardId = searchParams\.get\(BOARD_CARD_PARAM\);/);
    expect(board).not.toMatch(/const \[selectedCardId, setSelectedCardId\] = useState/);
    // Closing replaces history so Back leaves the artifact; opening pushes so Back closes the drawer.
    expect(board).toMatch(/\{ replace: closing \?\? true \}/);
  });
  it('cleans up a ?card= id that no longer exists', () => {
    expect(board).toMatch(/if \(boardRef\.current\.cards\.some\(\(c\) => c\.id === id\)\) return;/);
  });
  it('keeps other deep-link params when the share dialog or proposals drawer closes', () => {
    expect(artifactPage).not.toMatch(/setSearchParams\(\{\}, \{ replace: true \}\)/);
    expect(artifactPage).toMatch(/next\.delete\('share'\);/);
    expect(artifactPage).toMatch(/next\.delete\('proposals'\);/);
  });
});
