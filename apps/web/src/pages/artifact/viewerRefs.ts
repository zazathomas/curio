import { useMemo, useRef, type RefObject } from 'react';
import type { VersionView } from '../../lib/api';
import { ViewerRequestGate } from '../../lib/viewerLoad';

/**
 * Mutable state shared by the viewer hooks.
 *
 * Async replies are judged against refs rather than render snapshots: a descriptor, source,
 * comment, or history read that lands after the user navigated, switched versions, or typed
 * into a draft must see the *current* slug, draft, and board queue — not the values captured
 * when the request started. Keeping them in one object lets the loader, editor, and live-event
 * controllers share that state without owning each other's React state.
 *
 * The object itself is stable for the lifetime of the page so effects can depend on it without
 * re-subscribing on every render.
 */
export interface ViewerRefs {
  /** Exact version currently on screen. */
  versionRef: RefObject<VersionView | null>;
  /** Slug whose page is mounted; a late reply for another slug is dropped. */
  activeSlugRef: RefObject<string>;
  /** Bumped on every slug/version navigation so a save continuation cannot apply to a new view. */
  navigationSeqRef: RefObject<number>;
  /** Newest descriptor reload; every older response is dropped after it lands. */
  loadGateRef: RefObject<ViewerRequestGate>;
  /** Source reads are independent of the descriptor so a preview is never invalidated by them. */
  sourceGateRef: RefObject<ViewerRequestGate>;
  editingRef: RefObject<boolean>;
  rawOpenRef: RefObject<boolean>;
  draftRef: RefObject<string>;
  boardSaveTimerRef: RefObject<number | null>;
  boardVersionRef: RefObject<number>;
  boardInFlightRef: RefObject<boolean>;
  boardPendingContentRef: RefObject<string | null>;
  boardDirtyRef: RefObject<boolean>;
  isBoardRef: RefObject<boolean>;
  isHistoricalVersionRef: RefObject<boolean>;
}

export function useViewerRefs(slug: string): ViewerRefs {
  const activeSlugRef = useRef(slug);
  activeSlugRef.current = slug;
  const versionRef = useRef<VersionView | null>(null);
  const navigationSeqRef = useRef(0);
  const loadGateRef = useRef(new ViewerRequestGate());
  const sourceGateRef = useRef(new ViewerRequestGate());
  const editingRef = useRef(false);
  const rawOpenRef = useRef(false);
  const draftRef = useRef('');
  const boardSaveTimerRef = useRef<number | null>(null);
  const boardVersionRef = useRef(1);
  const boardInFlightRef = useRef(false);
  const boardPendingContentRef = useRef<string | null>(null);
  const boardDirtyRef = useRef(false);
  const isBoardRef = useRef(false);
  const isHistoricalVersionRef = useRef(false);
  return useMemo(
    () => ({
      versionRef,
      activeSlugRef,
      navigationSeqRef,
      loadGateRef,
      sourceGateRef,
      editingRef,
      rawOpenRef,
      draftRef,
      boardSaveTimerRef,
      boardVersionRef,
      boardInFlightRef,
      boardPendingContentRef,
      boardDirtyRef,
      isBoardRef,
      isHistoricalVersionRef,
    }),
    [
      activeSlugRef,
      boardDirtyRef,
      boardInFlightRef,
      boardPendingContentRef,
      boardSaveTimerRef,
      boardVersionRef,
      draftRef,
      editingRef,
      isBoardRef,
      isHistoricalVersionRef,
      loadGateRef,
      navigationSeqRef,
      rawOpenRef,
      sourceGateRef,
      versionRef,
    ],
  );
}
