import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * Wiring checks for the viewer/sandbox responsiveness pass: the pure viewer-load rules are
 * covered in `viewer-load.test.ts`, and the UI behavior is exercised by the browser suite
 * (`e2e/viewer-critical-path.spec.ts`, `e2e/sandbox.spec.ts`, `e2e/phase4-viewer-state.spec.ts`).
 * These assertions pin the structural guarantees that keep sandbox bridges alive and stop reload
 * storms from creeping back in.
 */

const webRoot = fileURLToPath(new URL('..', import.meta.url));

function read(relativePath: string): string {
  return readFileSync(`${webRoot}${relativePath}`, 'utf8');
}

describe('SandboxFrame bridge mount identity', () => {
  const frame = read('src/components/SandboxFrame.tsx');

  it('keys the iframe by the exact bridge-mount identity and serializes capabilities', () => {
    expect(frame).toContain("const capabilitiesKey = doc.capabilities.join('\\0');");
    expect(frame).toContain('const mountIdentity = [');
    for (const part of [
      'doc.mode,',
      'doc.slug,',
      'doc.version,',
      "doc.src ?? doc.html ?? '',",
      'capabilitiesKey,',
      "storageMode ?? '',",
      'maxDownloadBytes,',
      "doc.byok_allowed === true ? '1' : '0',",
    ]) {
      expect(frame, part).toContain(part);
    }
    expect(frame).toContain('key={mountIdentity}');
    expect(frame).toContain('capabilities: capabilitiesRef.current as never');
    // The fresh capabilities array identity from a descriptor reload must not re-run the bridge.
    expect(frame).not.toContain('doc.capabilities as never');
    expect(frame).not.toMatch(/\[[^\]]*\bdoc\.capabilities\b[^\]]*\]/);
  });

  it('keeps the sandbox attribute scripts-only', () => {
    const sandbox = /\bsandbox="([^"]*)"/.exec(frame)?.[1];
    expect(sandbox).toBe('allow-scripts');
  });
});

describe('artifact viewer reload and responsiveness wiring', () => {
  const page = read('src/pages/ArtifactPage.tsx');
  const loader = read('src/pages/artifact/useViewerLoader.ts');
  const inspect = read('src/components/InspectDrawer.tsx');
  const events = read('src/pages/artifact/useArtifactLiveEvents.ts');

  it('reuses unchanged render documents and caches the static owned folder list', () => {
    expect(loader).toContain('shouldReuseRenderDoc');
    expect(loader).toContain('shouldReuseRenderDoc(previousDoc, exactDoc) ? previousDoc : exactDoc');
    expect(loader).toContain('foldersLoadedForRef');
    expect(loader).toContain('foldersLoadedForRef.current !== foldersKey');
    expect(loader).toContain('foldersLoadedForRef.current = null;');
  });

  it('uses SPA navigation and comment-only refreshes instead of full descriptor reloads', () => {
    expect(page).not.toContain('window.location.assign');
    expect(page).toContain('void refreshCommentsOnly(artifact.slug)');
    expect(page).not.toContain('onCommentPosted={isBoard ?');
    expect(page).not.toContain('onCommentPosted: () => void load()');
    expect(page).not.toContain('if (isBoard) void refreshCommentsOnly(artifact.slug);');
    // ProposalsDrawer publishes a new version and updates proposal counts, so its onChanged
    // still reloads the artifact rather than refreshing comments only.
    expect(page).toMatch(/onChanged=\{\(\) => \{\s*void load\(\);\s*\}\}/);
    expect(page).not.toMatch(/onChanged=\{\(\) => \{\s*void refreshCommentsOnly/);
    expect(page).toContain("navigate(`/a/${artifact.slug}/v/${option.version}`)");
    expect(page).toContain("navigate(`/a/${result.slug}`)");
  });

  it('memoizes heavy derivations and coalesces selection/layout observers', () => {
    expect(page).toContain('const deferredDraft = useDeferredValue(draft);');
    expect(page).toContain('const draftJsonError = useMemo(');
    expect(page).toContain('const folderOptions = useMemo(');
    expect(page).toContain('const openCommentsCount = useMemo(');
    expect(page).toContain('const needsCommentReply = useMemo(');
    expect(page).toContain('const historyPrompt = useMemo(');
    expect(page).toContain('window.requestAnimationFrame(measure)');
    expect(page).toContain('window.cancelAnimationFrame(frame)');
    expect(page).toContain('new ResizeObserver(measure)');
    expect(page).not.toContain('observer?.observe(document.body)');
    expect(page).toContain('if (previousTop === top) return;');
    expect(page).toContain("const dialogOpen = document.querySelector('[role=\"dialog\"]') !== null;");
    expect(page).toContain("if (dialogOpen && event.key !== 'Escape') return;");
    expect(page).toContain(
      '}, [artifact, version, toggleComments, canAnnotate, toggleAnnotateMode, annotateMode, canEdit, isEditableType, editing, focusMode, exitFocusMode, exitEditMode, setEditing]);',
    );
    expect(page).toContain('exportRevokeTimersRef');
    expect(page).toContain('for (const timer of exportRevokeTimersRef.current) window.clearTimeout(timer);');
  });

  it('bounds viewer crashes and restores focus for state-driven dialogs', () => {
    expect(page).toContain('class ViewerErrorBoundary');
    expect(page).toContain('resetKey={`${slug}:${version?.version}`}');
    expect(page).toContain('componentDidUpdate');
    expect(page).toContain('data-testid="viewer-retry"');
    expect(page).toContain('useDialogFocusRestore');
    expect(page).toContain('{...pendingEditFocus}');
    expect(page).toContain('{...unsavedEditsFocus}');
    expect(page).toContain('{...deleteArtifactFocus}');
    expect(inspect).toContain("useDialogFocusRestore('[data-testid=\"artifact-actions-menu\"]')");
    expect(inspect).toContain('{...focus}');
    expect(page).toContain('renderMode={viewerDoc?.mode ?? null}');
  });

  it('skips redundant render-doc minting in the inspect drawer', () => {
    expect(inspect).toContain("import { isSandboxViewer } from '../lib/viewerLoad';");
    expect(inspect).toContain("renderMode?: 'origin' | 'srcdoc' | null | undefined;");
    expect(inspect).toContain('if (!open || knownRenderMode !== null || !isSandboxViewer(version.type))');
    expect(inspect).toContain('api\n      .renderDoc(artifact.slug, version.version)');
    expect(inspect).toContain("not applicable (source-rendered viewer)");
  });

  it('stops terminal live-event retries and keeps the preview poll stable across edit toggles', () => {
    expect(events).toContain("source.addEventListener('error', () => {");
    expect(events).toContain('source.readyState === EventSource.CLOSED');
    expect(events).toContain('if (source.readyState === EventSource.CLOSED) source.close();');
    expect(page).toContain('const preview = editing || rawOpen ? null : livePreview;');
    expect(page).not.toContain('!editing && !rawOpen && !error && !revoked');
    expect(page).toContain('const canSubscribeEvents = Boolean(!error && (me?.authenticated || artifact?.public));');
  });
});
