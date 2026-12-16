import { useCallback, useEffect, useRef } from 'react';
import { api, ApiError, type MeResponse } from '../../lib/api';
import { hasLocalDraft } from '../../lib/viewerLoad';
import type { ToastOptions } from '../../components/ToastProvider';
import { insertSavedVersion } from './useArtifactHistory';
import type { useArtifactHistory } from './useArtifactHistory';
import type { useEditorSession } from './useEditorSession';
import type { useViewerDocument } from './useViewerDocument';
import type { ViewerLoader } from './useViewerLoader';
import type { ViewerRefs } from './viewerRefs';
import {
  boardSaveWasMerged,
  isSaveAcknowledged,
  shouldDeferLiveReload,
} from './viewerState';

export interface ArtifactEditorActionsInput {
  slug: string;
  me: MeResponse | null;
  refs: ViewerRefs;
  doc: ReturnType<typeof useViewerDocument>;
  editor: ReturnType<typeof useEditorSession>;
  history: ReturnType<typeof useArtifactHistory>;
  loader: ViewerLoader;
  canEdit: boolean;
  isCollab: boolean;
  isBoard: boolean;
  isHistoricalVersion: boolean;
  /** Router push, used to follow a link click the unsaved-edit guard intercepted. */
  navigate: (path: string) => void;
  toast: (options: ToastOptions) => void;
  announce: (message: string) => void;
}

export interface ArtifactEditorActions {
  hasUnsavedChanges: boolean;
  exitEditMode: () => void;
  performExitEditMode: () => void;
  /** Drop a navigation captured by the unsaved-edit guard (dismissed with Keep editing). */
  clearPendingNavigation: () => void;
  toggleRawSource: () => void;
  save: () => Promise<void>;
  saveNamedVersion: () => Promise<void>;
  /** Board edits persist in place; this queues one debounced autosave. */
  saveBoardInstant: (nextContent: string) => void;
  /** Apply the newest version when nothing local blocks it. */
  reloadToLatest: () => Promise<void>;
  /** Re-read authorized state after the live stream reconnects, honouring local guards. */
  refreshAfterReconnect: () => void;
}

/**
 * Router path a click on `href` would open, or `null` when the click keeps the reader on the page
 * (fragment jump, external origin, non-navigating scheme, or the page already on screen). `base` is
 * the document URL and `current` is this page's `pathname + search + hash`.
 */
export function internalNavigationPath(href: string, base: string, current: string): string | null {
  const trimmed = href.trim();
  if (trimmed.length === 0 || trimmed.startsWith('#')) return null;
  let url: URL;
  try {
    url = new URL(trimmed, base);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (url.origin !== new URL(base).origin) return null;
  const path = `${url.pathname}${url.search}${url.hash}`;
  return path === current ? null : path;
}

/**
 * Save, exit-edit, board autosave, and live-reload continuation for the current draft.
 *
 * Drafts are never replaced by a save acknowledgement that did not commit the exact parent the
 * write named, by a live update while a save or dirty draft exists, or by a navigation that
 * happened while the write was in flight. Board writes keep their own queue: one in flight, the
 * newest pending content flushed next, `pagehide` as the last-chance keepalive.
 */
export function useArtifactEditorActions(input: ArtifactEditorActionsInput): ArtifactEditorActions {
  const { slug, me, refs, doc, editor, history, loader, canEdit, isCollab, isBoard, isHistoricalVersion, navigate, toast, announce } = input;
  const { artifact, setArtifact, version, setVersion } = doc;
  const {
    editing,
    draft,
    setDraft,
    saveState,
    setSaveState,
    setConflict,
    rawOpen,
    setRawOpen,
    setUnsavedDialogOpen,
    setSnapshotState,
  } = editor;
  const { liveVersion, setLiveVersion, setVersions } = history;
  const { load, ensureViewerSource, closeSourceSurface } = loader;

  // Late replies read the live editor state through these refs: a source read or reconnect load
  // that lands after a keystroke must judge the draft as it stands then, not at request time.
  refs.editingRef.current = editing;
  refs.rawOpenRef.current = rawOpen;
  refs.draftRef.current = draft;

  /* Unsaved-edit guard: non-collab edits (CSV grid, raw source) only persist as a new
     immutable version on Save, so every exit path — Done, the `e` shortcut, the Command
     Palette, and closing the tab — must offer to save or discard instead of dropping the draft. */
  const hasUnsavedChanges = hasLocalDraft({ rawOpen, editing, isCollab, version, draft });
  /** Router target captured when the unsaved-edit guard intercepted an internal link click. */
  const pendingNavigationRef = useRef<string | null>(null);

  const reloadToLatest = useCallback(async (): Promise<void> => {
    const targetSlug = refs.activeSlugRef.current;
    if (!targetSlug) return;
    setLiveVersion(null);
    // A board with unsaved local edits must not be replaced underneath the editor.
    if (
      refs.isBoardRef.current &&
      (refs.boardDirtyRef.current || refs.boardInFlightRef.current || refs.isHistoricalVersionRef.current)
    ) {
      return;
    }
    // Reuse the lightweight viewer path so an HTML/React live update does not pull authored
    // source unless a source surface is open; comments arrive independently after the frame.
    await load({ live: true });
  }, [load, refs, setLiveVersion]);

  const flushBoardKeepalive = useCallback((targetSlug: string, content: string, parentVersion: number) => {
    if (!targetSlug) return;
    void fetch(`/api/v1/artifacts/${encodeURIComponent(targetSlug)}`, {
      method: 'PUT',
      credentials: 'same-origin',
      keepalive: true,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        content,
        parent_version: parentVersion,
        change_note: 'Board update',
      }),
    }).catch(() => {});
  }, []);

  useEffect(() => {
    const capturedSlug = slug;
    const onPageHide = (): void => {
      if (refs.boardSaveTimerRef.current !== null) {
        window.clearTimeout(refs.boardSaveTimerRef.current);
        refs.boardSaveTimerRef.current = null;
      }
      const pending = refs.boardPendingContentRef.current;
      if (pending !== null) {
        refs.boardPendingContentRef.current = null;
        refs.boardDirtyRef.current = false;
        flushBoardKeepalive(capturedSlug, pending, refs.boardVersionRef.current);
      }
    };
    window.addEventListener('pagehide', onPageHide);
    return () => {
      window.removeEventListener('pagehide', onPageHide);
      if (refs.boardSaveTimerRef.current !== null) {
        window.clearTimeout(refs.boardSaveTimerRef.current);
        refs.boardSaveTimerRef.current = null;
      }
      const pending = refs.boardPendingContentRef.current;
      refs.boardPendingContentRef.current = null;
      refs.boardDirtyRef.current = false;
      refs.boardInFlightRef.current = false;
      if (pending !== null) {
        flushBoardKeepalive(capturedSlug, pending, refs.boardVersionRef.current);
      }
    };
  }, [slug, refs, flushBoardKeepalive]);

  const flushBoardQueue = useCallback(
    (targetSlug: string): void => {
      if (refs.boardSaveTimerRef.current !== null) {
        window.clearTimeout(refs.boardSaveTimerRef.current);
        refs.boardSaveTimerRef.current = null;
      }
      if (refs.activeSlugRef.current !== targetSlug) return;
      if (refs.boardInFlightRef.current) return;
      const nextContent = refs.boardPendingContentRef.current;
      if (nextContent === null) {
        refs.boardDirtyRef.current = false;
        return;
      }
      refs.boardPendingContentRef.current = null;
      refs.boardInFlightRef.current = true;
      const baseVersion = refs.boardVersionRef.current;
      setSaveState('saving');
      void api
        .updateArtifact(targetSlug, {
          content: nextContent,
          parent_version: baseVersion,
          change_note: 'Board update',
        })
        .then((res) => {
          if (refs.activeSlugRef.current !== targetSlug) return;
          refs.boardInFlightRef.current = false;
          if (res.version) {
            refs.boardVersionRef.current = res.version;
            setArtifact((cur) => (cur && cur.slug === targetSlug ? { ...cur, current_version: res.version } : cur));
            setVersion((cur) => (cur ? { ...cur, version: res.version, content: nextContent } : cur));
            setLiveVersion((cur) => (cur !== null && cur <= res.version ? null : cur));
            setVersions((prev) => insertSavedVersion(prev, { version: res.version, change_note: 'Board update' }));
          }
          if (refs.boardPendingContentRef.current !== null) {
            flushBoardQueue(targetSlug);
          } else {
            refs.boardDirtyRef.current = false;
            setSaveState('saved');
            if (res.version && boardSaveWasMerged(res.version, baseVersion)) {
              // Server 3-way merged concurrent edits; pull the merged snapshot once the queue is idle.
              void reloadToLatest();
            } else {
              void api
                .versions(targetSlug)
                .then((list) => {
                  if (refs.activeSlugRef.current === targetSlug) {
                    setVersions(list.versions);
                  }
                })
                .catch(() => {});
            }
          }
        })
        .catch((err: unknown) => {
          if (refs.activeSlugRef.current !== targetSlug) return;
          refs.boardInFlightRef.current = false;
          if (err instanceof ApiError && err.status === 409) {
            refs.boardPendingContentRef.current = null;
            refs.boardDirtyRef.current = false;
            setSaveState('idle');
            toast({ title: 'Board updated elsewhere — reloaded latest version.', tone: 'warning' });
            void reloadToLatest();
          } else {
            toast({
              title: err instanceof ApiError ? err.message : 'Could not save board change.',
              tone: 'danger',
            });
            if (refs.boardPendingContentRef.current !== null) {
              flushBoardQueue(targetSlug);
            } else {
              refs.boardDirtyRef.current = false;
              setSaveState('idle');
            }
          }
        });
    },
    [refs, reloadToLatest, setArtifact, setLiveVersion, setSaveState, setVersion, setVersions, toast],
  );

  const saveBoardInstant = useCallback(
    (nextContent: string): void => {
      if (!canEdit || !artifact || isHistoricalVersion) return;
      const targetSlug = artifact.slug;
      setDraft(nextContent);
      refs.boardPendingContentRef.current = nextContent;
      refs.boardDirtyRef.current = true;
      setSaveState('saving');
      if (refs.boardInFlightRef.current) {
        return;
      }
      if (refs.boardSaveTimerRef.current !== null) window.clearTimeout(refs.boardSaveTimerRef.current);
      refs.boardSaveTimerRef.current = window.setTimeout(() => {
        refs.boardSaveTimerRef.current = null;
        flushBoardQueue(targetSlug);
      }, 250);
    },
    [canEdit, artifact, isHistoricalVersion, flushBoardQueue, refs, setDraft, setSaveState],
  );

  // Live updates refresh the viewer automatically as long as nobody is mid-edit (RD-7).
  useEffect(() => {
    if (liveVersion === null) return;
    if (
      shouldDeferLiveReload({
        editing,
        hasUnsavedChanges,
        saveState,
        isHistoricalVersion,
        isBoard,
        boardDirty: refs.boardDirtyRef.current,
        boardInFlight: refs.boardInFlightRef.current,
      })
    ) {
      return;
    }
    void reloadToLatest();
  }, [
    liveVersion,
    editing,
    hasUnsavedChanges,
    saveState,
    isHistoricalVersion,
    isBoard,
    refs,
    reloadToLatest,
  ]);

  const performExitEditMode = useCallback((): void => {
    const pending = pendingNavigationRef.current;
    pendingNavigationRef.current = null;
    setUnsavedDialogOpen(false);
    setConflict(null);
    setLiveVersion(null);
    closeSourceSurface();
    if (pending !== null) {
      // The reader chose to discard: finish the navigation the guard intercepted.
      navigate(pending);
      return;
    }
    void load();
  }, [closeSourceSurface, load, navigate, setConflict, setLiveVersion, setUnsavedDialogOpen]);

  const exitEditMode = useCallback((): void => {
    if (hasUnsavedChanges) {
      setUnsavedDialogOpen(true);
      return;
    }
    performExitEditMode();
  }, [hasUnsavedChanges, performExitEditMode, setUnsavedDialogOpen]);

  const toggleRawSource = useCallback((): void => {
    if (rawOpen) {
      if (hasUnsavedChanges && !editing) {
        setUnsavedDialogOpen(true);
        return;
      }
      setRawOpen(false);
      return;
    }
    void ensureViewerSource().then((ready) => {
      if (ready) setRawOpen(true);
    });
  }, [ensureViewerSource, rawOpen, hasUnsavedChanges, editing, setRawOpen, setUnsavedDialogOpen]);

  useEffect(() => {
    if (!hasUnsavedChanges) return;
    const onBeforeUnload = (event: BeforeUnloadEvent): void => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, [hasUnsavedChanges]);

  /**
   * Unsaved-edit guard for in-app navigation (P2 #6). A Raw Source or CSV draft exists only in this
   * component, so an internal link click (the sidebar Library link, a breadcrumb, …) would drop it
   * without a word. Capture the target at the document in the capture phase, cancel the navigation,
   * and let the existing unsaved-changes dialog decide: Keep editing stays, Discard changes follows
   * the captured path through the router. Modified clicks (new tab/window) are left alone.
   */
  useEffect(() => {
    if (!hasUnsavedChanges) return;
    const onCaptureClick = (event: MouseEvent): void => {
      if (event.defaultPrevented || event.button !== 0) return;
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      const anchor = (event.target as Element | null)?.closest?.('a[href]');
      if (!(anchor instanceof HTMLAnchorElement)) return;
      if (anchor.target !== '' && anchor.target !== '_self') return;
      if (anchor.hasAttribute('download')) return;
      const path = internalNavigationPath(
        anchor.getAttribute('href') ?? '',
        window.location.href,
        `${window.location.pathname}${window.location.search}${window.location.hash}`,
      );
      if (path === null) return;
      event.preventDefault();
      event.stopPropagation();
      pendingNavigationRef.current = path;
      setUnsavedDialogOpen(true);
    };
    document.addEventListener('click', onCaptureClick, true);
    return () => document.removeEventListener('click', onCaptureClick, true);
  }, [hasUnsavedChanges, setUnsavedDialogOpen]);

  const clearPendingNavigation = useCallback((): void => {
    pendingNavigationRef.current = null;
  }, []);

  /**
   * A reconnected live stream re-reads authorized state once. The descriptor loader keeps a dirty
   * draft and its frame, refuses to replace a board with queued work, and stays on the version
   * the viewer pinned; the only case worth skipping is a save that is still being acknowledged.
   */
  const refreshAfterReconnect = useCallback((): void => {
    if (saveState === 'saving') return;
    void load({ live: true });
  }, [saveState, load]);

  const save = useCallback(async (): Promise<void> => {
    if (!artifact || !version) return;
    const targetSlug = artifact.slug;
    const targetVersion = version.version;
    const navigation = refs.navigationSeqRef.current;
    setSaveState('saving');
    setConflict(null);
    try {
      const result = await api.updateArtifact(targetSlug, {
        content: draft,
        parent_version: targetVersion,
        change_note: `Edited in the browser by ${me?.user?.email ?? 'a teammate'}`,
      });
      // The user navigated while the write was in flight: leave the new view alone. The
      // descriptor that loaded it stays authoritative; never relabel it with this save.
      if (refs.navigationSeqRef.current !== navigation || refs.activeSlugRef.current !== targetSlug) {
        if (refs.activeSlugRef.current === targetSlug) setSaveState('idle');
        return;
      }
      if (!isSaveAcknowledged(result, targetVersion)) {
        setSaveState('idle');
        setConflict('No new version was confirmed. Your draft has been preserved.');
        return;
      }
      await load({ saved: { version: result.version, content: draft } });
      if (refs.navigationSeqRef.current === navigation && refs.activeSlugRef.current === targetSlug) {
        setSaveState('saved');
      }
    } catch (err) {
      setSaveState('idle');
      if (err instanceof ApiError && err.status === 409) {
        const payload = err.payload as { current_version?: number; diff?: string };
        setConflict(
          `Someone published version ${payload.current_version ?? 'unknown'} while you were editing. Copy the diff below and rebase your change (or continue editing after reloading).\n\n${payload.diff ?? ''}`,
        );
      } else if (err instanceof ApiError) {
        setConflict(err.message);
      } else {
        setConflict('Save failed.');
      }
    }
  }, [artifact, version, draft, me, refs, load, setConflict, setSaveState]);

  const saveNamedVersion = useCallback(async (): Promise<void> => {
    const targetSlug = refs.activeSlugRef.current;
    if (!targetSlug) return;
    setSnapshotState('saving');
    try {
      const result = await api.snapshot(targetSlug);
      toast({ title: result.message, tone: 'success' });
      announce(result.message);
      await load();
    } catch (err) {
      const message = err instanceof ApiError ? err.message : 'Could not save a version.';
      toast({ title: message, tone: 'danger' });
    } finally {
      setSnapshotState('idle');
    }
  }, [refs, setSnapshotState, load, toast, announce]);

  return {
    hasUnsavedChanges,
    exitEditMode,
    performExitEditMode,
    clearPendingNavigation,
    toggleRawSource,
    save,
    saveNamedVersion,
    saveBoardInstant,
    reloadToLatest,
    refreshAfterReconnect,
  };
}
