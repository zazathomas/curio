import { useCallback, useEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import { api, ApiError, clearRenderDocPrefetch, primeRenderDoc, type FolderView } from '../../lib/api';
import { reconcileRefreshSchedule } from '../../lib/refresh';
import {
  draftConflictsWithDescriptor,
  isSandboxViewer,
  renderDocMatches,
  shouldReuseRenderDoc,
} from '../../lib/viewerLoad';
import type { ToastOptions } from '../../components/ToastProvider';
import { loadVersionList } from './useArtifactHistory';
import { liveVersionAfterSave } from './viewerState';
import type { useArtifactComments } from './useArtifactComments';
import type { useArtifactHistory } from './useArtifactHistory';
import type { useEditorSession } from './useEditorSession';
import type { useViewerDocument } from './useViewerDocument';
import type { ViewerRefs } from './viewerRefs';

export interface ViewerLoaderInput {
  slug: string;
  requestedVersion: number | undefined;
  /** Stable identity for the signed-in viewer; owned folders are static per user. */
  userKey?: string | null;
  /** True once the viewer's access was revoked (live room, SSE, or a failed re-check). */
  revoked: boolean;
  refs: ViewerRefs;
  doc: ReturnType<typeof useViewerDocument>;
  editor: ReturnType<typeof useEditorSession>;
  history: ReturnType<typeof useArtifactHistory>;
  comments: ReturnType<typeof useArtifactComments>;
  toast: (options: ToastOptions) => void;
  setTagDraft: Dispatch<SetStateAction<string>>;
  /** Proposal badge refresh, owned by the page (it also reloads after live proposal events). */
  onLoadProposals: () => void;
}

export interface ViewerLoader {
  /** Paint the descriptor for the current slug/version (or the exact version a save committed). */
  load: (options?: { live?: boolean; saved?: { version: number; content: string }; forceReload?: boolean }) => Promise<void>;
  /** Fetch authored source only when a source surface needs it. */
  ensureViewerSource: () => Promise<boolean>;
  /** Enter edit mode only after the exact version's source is present. */
  setEditing: (next: boolean) => void;
  /** Close source surfaces without invalidating the descriptor load that is applying state. */
  closeSourceSurface: () => void;
  /** Stop accepting outstanding reads and close source surfaces after navigation or revocation. */
  invalidateViewerReads: () => void;
  sourceLoading: boolean;
}

/**
 * Descriptor loading, exact-source hydration, and the request gates that keep a late reply from
 * repainting another artifact or version.
 *
 * Every response is checked twice: against a monotonic gate (a newer load/navigation superseded
 * it) and against the live slug/version refs (the user moved even if the gate token was current
 * when the reply was requested). Nothing here writes a draft that is dirty against the version on
 * screen, and a board with local work never has a live reload applied underneath it.
 */
export function useViewerLoader(input: ViewerLoaderInput): ViewerLoader {
  const {
    slug,
    requestedVersion,
    userKey = null,
    revoked,
    refs,
    doc,
    editor,
    history,
    comments,
    toast,
    setTagDraft,
    onLoadProposals,
  } = input;
  const {
    setArtifact,
    setVersion,
    setViewerDoc,
    setViewerFiles,
    setRefreshSchedule,
    setFolders,
    setError,
  } = doc;
  const {
    setEditingState,
    setRawOpen,
    setDraft,
    setSaveState,
    setConflict,
    setUnsavedDialogOpen,
  } = editor;
  const { setVersions, setLiveVersion } = history;
  const { setComments, refreshCommentsOnly, beginLoad: beginCommentLoad, resetForNavigation } = comments;
  const [sourceLoading, setSourceLoading] = useState(false);
  const viewerDocRef = useRef(doc.viewerDoc);
  viewerDocRef.current = doc.viewerDoc;
  const foldersLoadedForRef = useRef<string | null>(null);
  const foldersRequestKeyRef = useRef<string | null>(null);

  const closeSourceSurface = useCallback((): void => {
    refs.sourceGateRef.current.invalidate();
    setSourceLoading(false);
    setEditingState(false);
    setRawOpen(false);
    refs.editingRef.current = false;
    refs.rawOpenRef.current = false;
    refs.draftRef.current = '';
    setDraft('');
  }, [refs, setDraft, setEditingState, setRawOpen]);

  const invalidateViewerReads = useCallback((): void => {
    refs.loadGateRef.current.invalidate();
    closeSourceSurface();
  }, [closeSourceSurface, refs]);

  /**
   * Fetch authored source only when an action needs it (raw source, edit). The descriptor
   * already supplies it for source-driven viewers, so this is a no-op there and for any
   * executable whose metadata carried no source. The exact version is bound on both sides:
   * a response for another version is dropped instead of replacing the draft.
   */
  const ensureViewerSource = useCallback(async (): Promise<boolean> => {
    const current = refs.versionRef.current;
    const currentArtifact = doc.artifact;
    if (!current || !currentArtifact) return false;
    if (current.content !== null) return true;
    if (current.files !== null) {
      toast({ title: 'Raw source editing is available for single-file artifacts.', tone: 'warning' });
      return false;
    }
    const targetSlug = currentArtifact.slug;
    const targetVersion = current.version;
    const gate = refs.sourceGateRef.current;
    const sequence = gate.next();
    setSourceLoading(true);
    try {
      const full = await api.getArtifact(targetSlug, { version: targetVersion });
      if (
        !gate.isCurrent(sequence) ||
        refs.activeSlugRef.current !== targetSlug ||
        refs.versionRef.current?.version !== targetVersion ||
        full.version?.version !== targetVersion
      ) {
        return false;
      }
      setArtifact(full);
      setVersion(full.version);
      setViewerFiles(full.version?.files ? Object.keys(full.version.files) : []);
      setDraft(full.version?.content ?? '');
      refs.draftRef.current = full.version?.content ?? '';
      if (full.version?.content === null) {
        toast({ title: 'Raw source editing is available for single-file artifacts.', tone: 'warning' });
        return false;
      }
      return true;
    } catch (err) {
      if (gate.isCurrent(sequence) && refs.activeSlugRef.current === targetSlug) {
        toast({
          title: err instanceof ApiError ? err.message : 'Could not load this version’s source.',
          tone: 'danger',
        });
      }
      return false;
    } finally {
      if (gate.isCurrent(sequence)) setSourceLoading(false);
    }
  }, [doc.artifact, refs, setArtifact, setDraft, setVersion, setViewerFiles, toast]);

  const setEditing = useCallback(
    (next: boolean): void => {
      if (!next) {
        setEditingState(false);
        return;
      }
      void ensureViewerSource().then((ready) => {
        if (ready) setEditingState(true);
      });
    },
    [ensureViewerSource, setEditingState],
  );

  const load = useCallback(
    async (options: { live?: boolean; saved?: { version: number; content: string }; forceReload?: boolean } = {}) => {
      if (!slug) return;
      const targetSlug = slug;
      // Pin the acknowledgement, not whatever another writer may publish before this GET.
      const targetVersion = options.saved?.version ?? requestedVersion;
      const gate = refs.loadGateRef.current;
      const sequence = gate.next();
      // A new descriptor supersedes any source read (and its late reply) for an older state.
      refs.sourceGateRef.current.invalidate();
      setSourceLoading(false);
      // A full load supersedes any comment refresh already in flight.
      beginCommentLoad();
      setError(null);
      if (!options.live && !options.saved) setSaveState('idle');
      try {
        // One round trip is enough to paint: metadata plus, for HTML/React, the exact-version
        // render document. Comments, history, grants, and refresh state are fetched separately
        // below and must never delay the executable preview.
        const descriptor = await api.viewerDescriptor(
          targetSlug,
          targetVersion === undefined ? undefined : targetVersion,
          { usePrefetch: !options.live && !options.saved && !options.forceReload },
        );
        if (!gate.isCurrent(sequence) || refs.activeSlugRef.current !== targetSlug) return;
        let view = descriptor.artifact;
        const resolvedVersion = view.version?.version;
        if (options.saved && resolvedVersion !== options.saved.version) {
          setConflict(
            'Could not confirm the saved version. Your draft is still based on the previous version.',
          );
          return;
        }
        let exactDoc =
          descriptor.render_doc &&
          isSandboxViewer(view.version?.type) &&
          renderDocMatches(descriptor.render_doc, view.slug, resolvedVersion)
            ? descriptor.render_doc
            : null;

        // Executable descriptors omit source. If the raw/edit surface is open, fetch the exact
        // version's source before replacing state, so an open pane is never seeded with the
        // metadata's empty body. A failed or mismatched read only closes an untouched pane; a
        // dirty draft keeps its text and current frame until the user resolves the conflict.
        const sourceActive = refs.editingRef.current || refs.rawOpenRef.current;
        // Judge a failed (or mismatched) source read against the draft as it stands when the reply
        // lands: the user may have typed while the live GET was still in flight.
        const hasDirtySource = (): boolean =>
          (refs.editingRef.current || refs.rawOpenRef.current) &&
          refs.draftRef.current !== refs.versionRef.current?.content;
        if (options.saved && view.version && isSandboxViewer(view.version.type)) {
          // HTML/React saves commit the submitted source. A metadata-only descriptor must
          // not replace it with null or make a second read a prerequisite for saving again.
          view = { ...view, version: { ...view.version, content: options.saved.content } };
        } else if (
          sourceActive &&
          view.version &&
          isSandboxViewer(view.version.type) &&
          view.version.content === null
        ) {
          try {
            const sourceView = await api.getArtifact(targetSlug, { version: view.version.version });
            if (!gate.isCurrent(sequence) || refs.activeSlugRef.current !== targetSlug) return;
            if (
              sourceView.version?.version === view.version.version &&
              sourceView.version.content !== null
            ) {
              view = { ...view, version: sourceView.version };
              exactDoc =
                descriptor.render_doc &&
                renderDocMatches(descriptor.render_doc, view.slug, sourceView.version.version)
                  ? descriptor.render_doc
                  : null;
            } else if (!hasDirtySource()) {
              // A bundle or a mismatched reply cannot seed the raw editor; close only an untouched
              // pane rather than showing an empty source over a different version.
              closeSourceSurface();
            }
          } catch {
            if (!gate.isCurrent(sequence) || refs.activeSlugRef.current !== targetSlug) return;
            if (!hasDirtySource()) closeSourceSurface();
          }
        }

        // Boards autosave in place: a *live* reload must never replace one while it has local
        // work in flight. Explicit navigation (history → latest) still applies normally.
        if (
          options.live &&
          view.version?.type === 'application/vnd.curio.board+json' &&
          (refs.boardDirtyRef.current || refs.boardInFlightRef.current || refs.isHistoricalVersionRef.current)
        ) {
          return;
        }

        // An open source surface with a local edit keeps its draft. A draft that already matches
        // the incoming descriptor (save/reload) or an untouched pane is rehydrated losslessly.
        const currentVersion = refs.versionRef.current;
        const preserveDraft = draftConflictsWithDescriptor({
          active: refs.editingRef.current || refs.rawOpenRef.current,
          draft: refs.draftRef.current,
          currentSource: currentVersion?.content,
          descriptorSource: view.version?.content,
        });
        if (!options.saved && preserveDraft) {
          setArtifact((current) => (current ? { ...view, version: current.version } : view));
          if (view.version && currentVersion && view.version.version !== currentVersion.version) {
            setLiveVersion(view.current_version);
          }
          if (!view.public) void refreshCommentsOnly(targetSlug);
          return;
        }

        refs.boardVersionRef.current = resolvedVersion ?? 1;
        const previousDoc = viewerDocRef.current;
        const nextViewerDoc =
          !options.forceReload && shouldReuseRenderDoc(previousDoc, exactDoc) ? previousDoc : exactDoc;
        if (nextViewerDoc && resolvedVersion !== undefined) {
          // Seed the short-lived cache so opening Inspect or Checks immediately never has to
          // mint another document for the same exact version.
          primeRenderDoc(view.slug, resolvedVersion, nextViewerDoc);
        }
        setArtifact(view);
        setVersion(view.version);
        setViewerDoc(nextViewerDoc);
        viewerDocRef.current = nextViewerDoc;
        setViewerFiles(
          view.version?.files ? Object.keys(view.version.files) : (descriptor.file_manifest ?? []),
        );
        // Advance the baseline after our PUT even when the user continued typing. Never
        // overwrite edits made while either the PUT or its exact descriptor was in flight.
        const continuedEditing = options.saved && refs.draftRef.current !== options.saved.content;
        if (!continuedEditing) {
          setDraft(view.version?.content ?? '');
          refs.draftRef.current = view.version?.content ?? '';
          if (options.saved) setEditingState(false);
        }
        if (options.saved) {
          const savedVersion = options.saved.version;
          setLiveVersion((pending) => liveVersionAfterSave(view.current_version, pending, savedVersion));
        }
        setTagDraft((view.tags ?? []).join(', '));
        if (view.public) setComments([]);
        else void refreshCommentsOnly(targetSlug);
        // Fire secondary metadata requests in parallel instead of chaining them serially.
        void onLoadProposals();
        void loadVersionList(targetSlug, view).then((versionList) => {
          if (refs.activeSlugRef.current === targetSlug && gate.isCurrent(sequence)) {
            setVersions(versionList);
          }
        });
        // Schedule details (connector, target, errors) are for people with a role on the artifact;
        // anonymous public-link viewers (role null) never fetch or render them (AC-8).
        if (view.role !== null) {
          void api
            .refreshSchedule(targetSlug)
            .then((result) => {
              if (refs.activeSlugRef.current === targetSlug && gate.isCurrent(sequence)) {
                setRefreshSchedule((current) => reconcileRefreshSchedule(result.schedule, current));
              }
            })
            .catch(() => {
              if (refs.activeSlugRef.current === targetSlug && gate.isCurrent(sequence)) {
                setRefreshSchedule(null);
              }
            });
        } else {
          setRefreshSchedule(null);
        }
        if (view.role !== null) {
          const foldersKey = userKey ?? '';
          if (foldersLoadedForRef.current !== foldersKey && foldersRequestKeyRef.current !== foldersKey) {
            const switchingUser = foldersLoadedForRef.current !== null;
            foldersLoadedForRef.current = null;
            foldersRequestKeyRef.current = foldersKey;
            if (switchingUser) setFolders([]);
            void api
              .folders()
              .then((owned) => {
                if (foldersRequestKeyRef.current !== foldersKey) return;
                foldersRequestKeyRef.current = null;
                foldersLoadedForRef.current = foldersKey;
                const ownedFolders: FolderView[] = owned.folders.filter((folder) => folder.role === 'owner');
                if (refs.activeSlugRef.current === targetSlug) setFolders(ownedFolders);
              })
              .catch(() => {
                // Allow the next reload to retry a static folder list that failed to load.
                if (foldersRequestKeyRef.current === foldersKey) foldersRequestKeyRef.current = null;
              });
          }
        }
      } catch (err) {
        if (!gate.isCurrent(sequence) || refs.activeSlugRef.current !== targetSlug) return;
        if (err instanceof ApiError) setError({ status: err.status, message: err.message });
        else setError({ status: 500, message: 'Could not load this artifact.' });
      }
    },
    [
      slug,
      requestedVersion,
      userKey,
      onLoadProposals,
      setTagDraft,
      refs,
      beginCommentLoad,
      closeSourceSurface,
      refreshCommentsOnly,
      setArtifact,
      setComments,
      setConflict,
      setDraft,
      setEditingState,
      setError,
      setFolders,
      setLiveVersion,
      setRefreshSchedule,
      setSaveState,
      setVersion,
      setVersions,
      setViewerDoc,
      setViewerFiles,
    ],
  );

  const prevSlugRef = useRef<string>(slug);
  useEffect(() => {
    if (prevSlugRef.current === slug) return;
    prevSlugRef.current = slug;
    refs.navigationSeqRef.current += 1;
    setArtifact(null);
    setVersion(null);
    setViewerDoc(null);
    viewerDocRef.current = null;
    foldersLoadedForRef.current = null;
    foldersRequestKeyRef.current = null;
    setViewerFiles([]);
    setVersions([]);
    setLiveVersion(null);
    resetForNavigation();
    // Justified navigation: drop every in-flight viewer/source read and any signed document
    // cached for the previous mount.
    invalidateViewerReads();
    clearRenderDocPrefetch();
    setUnsavedDialogOpen(false);
    setConflict(null);
    setRefreshSchedule(null);
    refs.versionRef.current = null;
  }, [
    slug,
    refs,
    invalidateViewerReads,
    resetForNavigation,
    setArtifact,
    setConflict,
    setLiveVersion,
    setRefreshSchedule,
    setUnsavedDialogOpen,
    setVersion,
    setVersions,
    setViewerDoc,
    setViewerFiles,
  ]);

  useEffect(() => {
    // Navigating to another version closes source surfaces and rehydrates the exact source for
    // the version that is about to load. Responses from the old version are already invalid.
    refs.navigationSeqRef.current += 1;
    invalidateViewerReads();
    setUnsavedDialogOpen(false);
    setConflict(null);
    setLiveVersion(null);
  }, [requestedVersion, refs, invalidateViewerReads, setConflict, setLiveVersion, setUnsavedDialogOpen]);

  // A remounting viewer must not inherit a render URL minted for the previous mount.
  useEffect(() => {
    return () => {
      clearRenderDocPrefetch();
      refs.loadGateRef.current.invalidate();
      refs.sourceGateRef.current.invalidate();
    };
  }, [refs]);

  /** Losing access ends every outstanding read and closes any source surface immediately. */
  useEffect(() => {
    if (!revoked) return;
    invalidateViewerReads();
  }, [revoked, invalidateViewerReads]);

  useEffect(() => {
    void load();
  }, [load]);

  return {
    load,
    ensureViewerSource,
    setEditing,
    closeSourceSurface,
    invalidateViewerReads,
    sourceLoading,
  };
}
