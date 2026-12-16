import { describe, expect, it } from 'vitest';
import {
  AGENT_STEP_FEED_MAX,
  applyAgentProgressFrame,
  isTerminalAgentPhase,
  removeAgentRun,
  type AgentProgress,
} from '../src/pages/artifact/agentProgress';
import {
  boardSaveWasMerged,
  isSaveAcknowledged,
  liveVersionAfterSave,
  shouldDeferLiveReload,
} from '../src/pages/artifact/viewerState';
import { insertSavedVersion } from '../src/pages/artifact/useArtifactHistory';
import { readerFillMode } from '../src/pages/artifact/reader';
import type { VersionView } from '../src/lib/api';

const baseLiveReload = {
  editing: false,
  hasUnsavedChanges: false,
  saveState: 'idle' as const,
  isHistoricalVersion: false,
  isBoard: false,
  boardDirty: false,
  boardInFlight: false,
};

describe('reader canvas fill', () => {
  it('fills the viewport for apps, diagrams, slides and scrollable sheets, the page for documents', () => {
    expect(readerFillMode('text/html')).toBe('viewport');
    expect(readerFillMode('application/vnd.curio.react')).toBe('viewport');
    expect(readerFillMode('application/vnd.curio.mermaid')).toBe('viewport');
    expect(readerFillMode('application/vnd.excalidraw+json')).toBe('viewport');
    // Spreadsheets scroll inside the canvas in both modes, keeping their chrome pinned.
    expect(readerFillMode('text/csv')).toBe('viewport');
    // SVG artboards and slide decks paint their own background to the bottom of the viewport.
    expect(readerFillMode('image/svg+xml')).toBe('viewport');
    expect(readerFillMode('application/vnd.curio.slides')).toBe('viewport');
    for (const type of ['text/plain', 'text/markdown', 'application/json', 'application/vnd.curio.code', 'application/vnd.curio.board+json']) {
      expect(readerFillMode(type)).toBe('page');
    }
    expect(readerFillMode(null)).toBeUndefined();
  });

  it('falls back to the viewer layout for split source, browser checks and edit surfaces', () => {
    expect(readerFillMode('text/html', { rawOpen: true })).toBeUndefined();
    expect(readerFillMode('text/csv', { rawOpen: true })).toBeUndefined();
    expect(readerFillMode('image/svg+xml', { rawOpen: true })).toBeUndefined();
    expect(readerFillMode('application/vnd.curio.slides', { rawOpen: true })).toBeUndefined();
    expect(readerFillMode('text/html', { checksOpen: true })).toBeUndefined();
    expect(readerFillMode('image/svg+xml', { checksOpen: true })).toBeUndefined();
    expect(readerFillMode('application/vnd.curio.slides', { checksOpen: true })).toBeUndefined();
    expect(readerFillMode('application/vnd.excalidraw+json', { editing: true })).toBeUndefined();
    // The slides editor keeps the collab surface's own layout instead of the fitted deck.
    expect(readerFillMode('application/vnd.curio.slides', { editing: true })).toBeUndefined();
    expect(readerFillMode('image/svg+xml', { editing: true })).toBeUndefined();
    expect(readerFillMode('text/csv', { editing: true })).toBe('viewport');
  });
});

describe('viewer live-reload rules', () => {
  it('applies a live update only when nothing local is in flight', () => {
    expect(shouldDeferLiveReload(baseLiveReload)).toBe(false);
    for (const patch of [
      { editing: true },
      { hasUnsavedChanges: true },
      { saveState: 'saving' as const },
      { isHistoricalVersion: true },
      { isBoard: true, boardDirty: true },
      { isBoard: true, boardInFlight: true },
    ]) {
      expect(shouldDeferLiveReload({ ...baseLiveReload, ...patch }), JSON.stringify(patch)).toBe(true);
    }
    // A board with no local work still follows a live update.
    expect(shouldDeferLiveReload({ ...baseLiveReload, isBoard: true })).toBe(false);
    // `saved` is a settled state, not a pending write.
    expect(shouldDeferLiveReload({ ...baseLiveReload, saveState: 'saved' })).toBe(false);
  });

  it('acknowledges only the exact parent version or its immediate successor', () => {
    expect(isSaveAcknowledged({ version: 2 }, 1)).toBe(true);
    expect(isSaveAcknowledged({ version: 1, no_op: true }, 1)).toBe(true);
    expect(isSaveAcknowledged({ version: 1 }, 1)).toBe(false);
    expect(isSaveAcknowledged({ version: 3 }, 1)).toBe(false);
    expect(isSaveAcknowledged({ version: 2.5 }, 1)).toBe(false);
    expect(isSaveAcknowledged({ version: Number.NaN }, 1)).toBe(false);
    expect(isSaveAcknowledged({ version: 2, no_op: true }, 1)).toBe(true);
  });

  it('treats a jump of more than one version as a server-side merge', () => {
    expect(boardSaveWasMerged(2, 1)).toBe(false);
    expect(boardSaveWasMerged(3, 1)).toBe(true);
  });

  it('keeps a writer that landed during the save acknowledgement on the live badge', () => {
    expect(liveVersionAfterSave(2, null, 2)).toBeNull();
    expect(liveVersionAfterSave(3, null, 2)).toBe(3);
    expect(liveVersionAfterSave(2, 4, 2)).toBe(4);
    expect(liveVersionAfterSave(2, 2, 2)).toBeNull();
  });
});

describe('version history list', () => {
  const base = {
    version: 1,
    title: 'Board',
    type: 'application/vnd.curio.board+json',
    language: null,
    content: '{}',
    files: null,
    content_sha256: 'sha',
    byte_size: 2,
    capabilities: [],
    change_note: null,
    author_id: null,
    client: 'web',
    session_id: null,
    created_at: 10,
  } as VersionView;

  it('prepends a just-saved board version without duplicating it', () => {
    const next = insertSavedVersion([base], { version: 2, change_note: 'Board update' });
    expect(next.map((entry) => entry.version)).toEqual([2, 1]);
    expect(next[0]?.change_note).toBe('Board update');
    expect(insertSavedVersion(next, { version: 2 })).toBe(next);
    // An empty list has no shape to copy, so it is left for the history read to fill.
    expect(insertSavedVersion([], { version: 2 })).toEqual([]);
  });
});

function frame(phase: 'thinking' | 'working' | 'done', detail: string | null, ts: number) {
  return { comment_id: 'comment-1', handle: '@pi', phase, detail, ts };
}

describe('live agent progress feed', () => {
  it('starts a run afresh when the daemon reopens it', () => {
    let progress: AgentProgress = {};
    progress = applyAgentProgressFrame(progress, frame('thinking', 'starting', 1_000));
    progress = applyAgentProgressFrame(progress, frame('working', 'read file', 2_000));
    expect(progress['comment-1:@pi']?.steps).toEqual(['read file']);
    expect(progress['comment-1:@pi']?.started_at).toBe(1_000);

    progress = applyAgentProgressFrame(progress, frame('thinking', 'starting', 5_000));
    expect(progress['comment-1:@pi']?.steps).toEqual([]);
    expect(progress['comment-1:@pi']?.step_count).toBe(0);
    expect(progress['comment-1:@pi']?.started_at).toBe(5_000);
  });

  it('never rewinds the clock, collapses repeated steps, and counts past the visible cap', () => {
    let progress: AgentProgress = {};
    progress = applyAgentProgressFrame(progress, frame('thinking', 'starting', 1_000));
    progress = applyAgentProgressFrame(progress, frame('working', 'first', 2_000));
    // An out-of-order frame keeps the newer timestamp.
    progress = applyAgentProgressFrame(progress, frame('working', 'second', 1_500));
    expect(progress['comment-1:@pi']?.ts).toBe(2_000);
    expect(progress['comment-1:@pi']?.steps).toEqual(['first', 'second']);

    // Repeating the newest step is not a new step.
    progress = applyAgentProgressFrame(progress, frame('working', 'second', 2_400));
    expect(progress['comment-1:@pi']?.steps).toEqual(['first', 'second']);
    expect(progress['comment-1:@pi']?.step_count).toBe(2);

    // Phase notices without a tool detail never become steps.
    progress = applyAgentProgressFrame(progress, frame('thinking', 'waiting', 2_500));
    expect(progress['comment-1:@pi']?.steps).toEqual(['first', 'second']);

    for (let index = 0; index < AGENT_STEP_FEED_MAX + 10; index += 1) {
      progress = applyAgentProgressFrame(progress, frame('working', `step-${index}`, 3_000 + index));
    }
    const run = progress['comment-1:@pi'];
    expect(run?.steps).toHaveLength(AGENT_STEP_FEED_MAX);
    expect(run?.steps[run.steps.length - 1]).toBe(`step-${AGENT_STEP_FEED_MAX + 9}`);
    expect(run?.step_count).toBe(2 + AGENT_STEP_FEED_MAX + 10);
  });

  it('drops terminal runs and reports the terminal phases', () => {
    let progress: AgentProgress = applyAgentProgressFrame({}, frame('working', 'read file', 1_000));
    expect(isTerminalAgentPhase('done')).toBe(true);
    expect(isTerminalAgentPhase('cancelled')).toBe(true);
    expect(isTerminalAgentPhase('error')).toBe(true);
    expect(isTerminalAgentPhase('working')).toBe(false);
    progress = removeAgentRun(progress, 'comment-1:@pi');
    expect(progress).toEqual({});
    expect(removeAgentRun(progress, 'comment-1:@pi')).toBe(progress);
  });
});
