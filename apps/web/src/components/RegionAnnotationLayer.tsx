/**
 * Visual region annotation layer mounted over the artifact canvas.
 *
 * Supports two coordinated behaviors across every rendered artifact type:
 * 1. Explicit drag-to-draw box selection (`annotateMode`), opening an inline comment popover.
 * 2. Live-projected saved region overlays synced two-way with `CommentRail` (hover, click, jump).
 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import type { RegionAnchor } from '@curio/shared/schemas';
import type { CommentView } from '../lib/api';
import { describeAnchor, isRegionAnchor } from '../lib/anchors';
import type { SandboxRegionRect, SandboxTrackedRegion } from '../lib/bridge';
import {
  getDrawableViewportRect,
  isSandboxType,
  projectRegionToOverlay,
  resolveDrawnRegion,
  type PixelRect,
  type ProjectedRegionBox,
  type RegionAdapterContext,
} from '../lib/regionAdapters';
import type { SandboxRegionBridge } from './SandboxFrame';
import type { ExcalidrawRegionBridge } from './viewers';
import { InlineRegionComposer } from './InlineRegionComposer';
import './region-annotations.css';

const MIN_DRAG_PX = 8;

export interface RegionAnnotationLayerProps {
  slug: string;
  artifactType: string;
  currentVersion: number;
  canvasRef: RefObject<HTMLDivElement | null>;
  comments: readonly CommentView[];
  annotateMode: boolean;
  showAnnotations: boolean;
  hoveredCommentId: string | null;
  focusedCommentId: string | null;
  flashingCommentId: string | null;
  sandboxBridge: SandboxRegionBridge | null;
  excalidrawBridge: ExcalidrawRegionBridge | null;
  onHoverComment: (commentId: string | null) => void;
  onSelectComment: (commentId: string) => void;
  onPosted: (commentId: string) => void;
  onExitAnnotate: () => void;
}

interface ActiveDrag {
  pointerId: number;
  startX: number;
  startY: number;
  curX: number;
  curY: number;
}

interface PendingDraft {
  anchor: RegionAnchor;
  viewportRect: PixelRect;
  overlayRect: PixelRect;
}

interface DisplayRegionItem {
  comment: CommentView;
  anchor: RegionAnchor;
  number: number;
  stale: boolean;
}

function clampToRect(x: number, y: number, bounds: PixelRect): { x: number; y: number } {
  return {
    x: Math.max(bounds.x, Math.min(bounds.x + bounds.width, x)),
    y: Math.max(bounds.y, Math.min(bounds.y + bounds.height, y)),
  };
}

function rectFromPoints(ax: number, ay: number, bx: number, by: number): PixelRect {
  return {
    x: Math.min(ax, bx),
    y: Math.min(ay, by),
    width: Math.abs(bx - ax),
    height: Math.abs(by - ay),
  };
}

export function RegionAnnotationLayer({
  slug,
  artifactType,
  currentVersion,
  canvasRef,
  comments,
  annotateMode,
  showAnnotations,
  hoveredCommentId,
  focusedCommentId,
  flashingCommentId,
  sandboxBridge,
  excalidrawBridge,
  onHoverComment,
  onSelectComment,
  onPosted,
  onExitAnnotate,
}: RegionAnnotationLayerProps) {
  const layerRef = useRef<HTMLDivElement | null>(null);
  const [drag, setDrag] = useState<ActiveDrag | null>(null);
  const dragRef = useRef<ActiveDrag | null>(null);
  dragRef.current = drag;
  const [pendingDraft, setPendingDraft] = useState<PendingDraft | null>(null);
  const [captureOverlayRect, setCaptureOverlayRect] = useState<PixelRect | null>(null);
  const [projectedBoxes, setProjectedBoxes] = useState<ProjectedRegionBox[]>([]);
  const sandboxRectsRef = useRef<Map<string, SandboxRegionRect>>(new Map());
  const resolveSeqRef = useRef(0);

  // Clear draft/drag state when switching artifact, type, or exiting annotate mode.
  useEffect(() => {
    resolveSeqRef.current += 1;
    setDrag(null);
    setPendingDraft(null);
  }, [slug, artifactType]);

  useEffect(() => {
    if (!annotateMode) {
      resolveSeqRef.current += 1;
      setDrag(null);
      setPendingDraft(null);
    }
  }, [annotateMode]);

  // Build stable 1-based numbering for unresolved root region comments (plus a temporarily jumped resolved one).
  const displayItems = useMemo<DisplayRegionItem[]>(() => {
    const items: DisplayRegionItem[] = [];
    let ordinal = 0;
    for (const comment of comments) {
      if (comment.parent_id !== null) continue;
      if (!isRegionAnchor(comment.anchor)) continue;
      const isOpen = comment.resolved_at === null;
      if (!isOpen && comment.id !== flashingCommentId) continue;
      ordinal += 1;
      items.push({
        comment,
        anchor: comment.anchor,
        number: ordinal,
        stale: comment.version !== currentVersion,
      });
    }
    return items;
  }, [comments, currentVersion, flashingCommentId]);

  const showSavedBoxes = (showAnnotations || flashingCommentId !== null) && displayItems.length > 0;

  const adapterCtx = useCallback(
    (): RegionAdapterContext => ({
      type: artifactType,
      canvasEl: canvasRef.current,
      sandboxBridge,
      excalidrawBridge,
    }),
    [artifactType, canvasRef, sandboxBridge, excalidrawBridge],
  );

  // Recompute overlay positions for both the capture surface and saved region boxes.
  const measureAll = useCallback((): void => {
    const layer = layerRef.current;
    if (!layer) return;
    const lr = layer.getBoundingClientRect();
    const layerRect: PixelRect = { x: lr.left, y: lr.top, width: lr.width, height: lr.height };
    const ctx = adapterCtx();

    if (annotateMode) {
      const drawable = getDrawableViewportRect(ctx);
      if (drawable && drawable.width > 0 && drawable.height > 0) {
        setCaptureOverlayRect({
          x: drawable.x - layerRect.x,
          y: drawable.y - layerRect.y,
          width: drawable.width,
          height: drawable.height,
        });
      } else {
        setCaptureOverlayRect({ x: 0, y: 0, width: layerRect.width, height: layerRect.height });
      }
    } else {
      setCaptureOverlayRect(null);
    }

    if (showSavedBoxes) {
      const next = displayItems.map((item) =>
        projectRegionToOverlay(item.comment.id, item.anchor, ctx, layerRect, sandboxRectsRef.current),
      );
      setProjectedBoxes(next);
    } else {
      setProjectedBoxes((prev) => (prev.length === 0 ? prev : []));
    }
  }, [adapterCtx, annotateMode, displayItems, showSavedBoxes]);

  // Push opaque geometry (never comment bodies or emails) to the sandboxed iframe when tracking.
  useEffect(() => {
    if (!isSandboxType(artifactType) || !sandboxBridge) return;
    if (!showSavedBoxes) {
      sandboxRectsRef.current.clear();
      sandboxBridge.trackRegions([]);
      return;
    }
    const payload: SandboxTrackedRegion[] = displayItems.map((item) => ({
      id: item.comment.id,
      x: item.anchor.x,
      y: item.anchor.y,
      width: item.anchor.width,
      height: item.anchor.height,
      ...(item.anchor.target ? { target: item.anchor.target } : {}),
    }));
    sandboxBridge.trackRegions(payload);
    const unsub = sandboxBridge.subscribeRects((rects) => {
      const next = new Map<string, SandboxRegionRect>();
      for (const rect of rects) next.set(rect.id, rect);
      sandboxRectsRef.current = next;
      measureAll();
    });
    return () => {
      unsub();
      sandboxBridge.trackRegions([]);
    };
  }, [artifactType, sandboxBridge, showSavedBoxes, displayItems, measureAll]);

  // Subscribe to layout/scroll/slide/Excalidraw changes while overlays or capture mode are active.
  useLayoutEffect(() => {
    if (!annotateMode && !showSavedBoxes) {
      setProjectedBoxes([]);
      setCaptureOverlayRect(null);
      return;
    }
    let raf = 0;
    const schedule = (): void => {
      if (raf) return;
      raf = window.requestAnimationFrame(() => {
        raf = 0;
        measureAll();
      });
    };
    measureAll();
    // Re-measure once on next frame so async viewers (Mermaid/SlideCanvas scale) settle.
    const settleTimer = window.setTimeout(schedule, 120);

    const canvas = canvasRef.current;
    const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(schedule) : null;
    if (ro && canvas) {
      ro.observe(canvas);
      if (canvas.lastElementChild && canvas.lastElementChild !== layerRef.current) {
        ro.observe(canvas.lastElementChild);
      }
    }
    window.addEventListener('resize', schedule, { passive: true });
    window.addEventListener('curio:slide-changed', schedule);
    canvas?.addEventListener('scroll', schedule, { capture: true, passive: true });
    const unsubExcalidraw = excalidrawBridge?.subscribeScroll(schedule);

    return () => {
      window.clearTimeout(settleTimer);
      if (raf) window.cancelAnimationFrame(raf);
      ro?.disconnect();
      window.removeEventListener('resize', schedule);
      window.removeEventListener('curio:slide-changed', schedule);
      canvas?.removeEventListener('scroll', schedule, { capture: true });
      unsubExcalidraw?.();
    };
  }, [annotateMode, showSavedBoxes, canvasRef, excalidrawBridge, measureAll]);

  const finishDrag = useCallback(
    (finalX: number, finalY: number, cancelled: boolean): void => {
      const active = dragRef.current;
      dragRef.current = null;
      setDrag(null);
      if (!active || cancelled) return;
      const layer = layerRef.current;
      if (!layer) return;
      const lr = layer.getBoundingClientRect();
      const viewportBox = rectFromPoints(active.startX, active.startY, finalX, finalY);
      if (viewportBox.width < MIN_DRAG_PX || viewportBox.height < MIN_DRAG_PX) return;

      const overlayRect: PixelRect = {
        x: viewportBox.x - lr.left,
        y: viewportBox.y - lr.top,
        width: viewportBox.width,
        height: viewportBox.height,
      };
      const seq = ++resolveSeqRef.current;
      void resolveDrawnRegion(adapterCtx(), viewportBox).then((anchor) => {
        if (seq !== resolveSeqRef.current) return;
        setPendingDraft({ anchor, viewportRect: viewportBox, overlayRect });
      });
    },
    [adapterCtx],
  );

  // Compute live marquee rect during active drag.
  const liveMarqueeRect = useMemo<PixelRect | null>(() => {
    if (!drag || !layerRef.current) return null;
    const lr = layerRef.current.getBoundingClientRect();
    const box = rectFromPoints(drag.startX, drag.startY, drag.curX, drag.curY);
    return { x: box.x - lr.left, y: box.y - lr.top, width: box.width, height: box.height };
  }, [drag]);

  const itemById = useMemo(() => new Map(displayItems.map((item) => [item.comment.id, item] as const)), [displayItems]);

  return (
    <div ref={layerRef} className="region-overlay-root" data-region-overlay="true" data-print-hide>
      {/* Saved region comment overlays */}
      {showSavedBoxes
        ? projectedBoxes.map((box) => {
            if (!box.visible) return null;
            const item = itemById.get(box.id);
            if (!item) return null;
            const highlighted = hoveredCommentId === box.id || focusedCommentId === box.id;
            const flashing = flashingCommentId === box.id;
            const summary = describeAnchor(item.anchor);
            const author = item.comment.author_label ?? item.comment.author_email ?? 'Comment';
            const snippet = item.comment.body.replace(/\s+/g, ' ').trim().slice(0, 80);
            const ariaLabel = `Comment ${item.number} on ${summary} by ${author}: ${snippet}`;

            return (
              <div
                key={box.id}
                data-testid={`region-overlay-${box.id}`}
                data-region-comment-id={box.id}
                className={[
                  'region-box',
                  item.stale ? 'is-stale' : '',
                  highlighted ? 'is-highlighted' : '',
                  flashing ? 'is-flashing' : '',
                ]
                  .filter(Boolean)
                  .join(' ')}
                style={{
                  left: Math.round(box.x),
                  top: Math.round(box.y),
                  width: Math.max(8, Math.round(box.width)),
                  height: Math.max(8, Math.round(box.height)),
                }}
              >
                <button
                  type="button"
                  className="region-box__badge"
                  data-testid={`region-badge-${box.id}`}
                  aria-label={ariaLabel}
                  title={`${summary}${item.stale ? ` (v${item.comment.version})` : ''} — ${snippet}`}
                  onMouseEnter={() => onHoverComment(box.id)}
                  onMouseLeave={() => onHoverComment(null)}
                  onFocus={() => onHoverComment(box.id)}
                  onBlur={() => onHoverComment(null)}
                  onClick={() => onSelectComment(box.id)}
                >
                  <span>{item.number}</span>
                  {item.stale ? <span className="region-box__version">v{item.comment.version}</span> : null}
                </button>
              </div>
            );
          })
        : null}

      {/* Drag-to-draw capture layer (strictly drag-to-draw while box-select mode is active) */}
      {annotateMode && captureOverlayRect ? (
        <div
          data-testid="region-capture-surface"
          data-region-overlay="true"
          className="region-capture-surface"
          style={{
            left: Math.round(captureOverlayRect.x),
            top: Math.round(captureOverlayRect.y),
            width: Math.round(captureOverlayRect.width),
            height: Math.round(captureOverlayRect.height),
          }}
          onPointerDown={(event) => {
            if (event.button !== 0) return;
            event.preventDefault();
            // Starting a fresh drag supersedes any open inline draft box.
            resolveSeqRef.current += 1;
            setPendingDraft(null);
            const bounds = event.currentTarget.getBoundingClientRect();
            const start = clampToRect(event.clientX, event.clientY, {
              x: bounds.left,
              y: bounds.top,
              width: bounds.width,
              height: bounds.height,
            });
            try {
              event.currentTarget.setPointerCapture(event.pointerId);
            } catch {
              /* synthetic test events may not support capture */
            }
            const next: ActiveDrag = {
              pointerId: event.pointerId,
              startX: start.x,
              startY: start.y,
              curX: start.x,
              curY: start.y,
            };
            dragRef.current = next;
            setDrag(next);
          }}
          onPointerMove={(event) => {
            const active = dragRef.current;
            if (!active || active.pointerId !== event.pointerId) return;
            const bounds = event.currentTarget.getBoundingClientRect();
            const cur = clampToRect(event.clientX, event.clientY, {
              x: bounds.left,
              y: bounds.top,
              width: bounds.width,
              height: bounds.height,
            });
            const next: ActiveDrag = { ...active, curX: cur.x, curY: cur.y };
            dragRef.current = next;
            setDrag(next);
          }}
          onPointerUp={(event) => {
            const active = dragRef.current;
            if (!active || active.pointerId !== event.pointerId) return;
            const bounds = event.currentTarget.getBoundingClientRect();
            const end = clampToRect(event.clientX, event.clientY, {
              x: bounds.left,
              y: bounds.top,
              width: bounds.width,
              height: bounds.height,
            });
            if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
              try {
                event.currentTarget.releasePointerCapture(event.pointerId);
              } catch {
                /* ignore */
              }
            }
            finishDrag(end.x, end.y, false);
          }}
          onPointerCancel={(event) => {
            const active = dragRef.current;
            if (!active || active.pointerId !== event.pointerId) return;
            finishDrag(active.curX, active.curY, true);
          }}
          onLostPointerCapture={(event) => {
            const active = dragRef.current;
            if (!active || active.pointerId !== event.pointerId) return;
            finishDrag(active.curX, active.curY, false);
          }}
        />
      ) : null}

      {/* Active marquee box while dragging or while the inline composer is open */}
      {liveMarqueeRect && liveMarqueeRect.width >= 2 && liveMarqueeRect.height >= 2 ? (
        <div
          className="region-draft-box"
          data-testid="region-draft-box"
          style={{
            left: Math.round(liveMarqueeRect.x),
            top: Math.round(liveMarqueeRect.y),
            width: Math.round(liveMarqueeRect.width),
            height: Math.round(liveMarqueeRect.height),
          }}
        />
      ) : pendingDraft ? (
        <div
          className="region-draft-box"
          data-testid="region-draft-box"
          style={{
            left: Math.round(pendingDraft.overlayRect.x),
            top: Math.round(pendingDraft.overlayRect.y),
            width: Math.round(pendingDraft.overlayRect.width),
            height: Math.round(pendingDraft.overlayRect.height),
          }}
        />
      ) : null}

      {/* Bottom hint pill while in box-select mode (portaled to body to escape containment) */}
      {annotateMode && !pendingDraft && typeof document !== 'undefined'
        ? createPortal(
            <div className="region-capture-hint curio-overlay-shadow" data-testid="region-annotate-hint" data-print-hide>
              <span>Drag a box around any area to comment</span>
              <kbd>Esc</kbd>
              <button
                type="button"
                onClick={onExitAnnotate}
                className="btn btn-ghost"
                style={{ minHeight: '24px', padding: '2px 7px', fontSize: '11px' }}
              >
                Done
              </button>
            </div>,
            document.body,
          )
        : null}

      {/* Floating inline comment composer (portaled to body so viewport clamping is never clipped) */}
      {pendingDraft && typeof document !== 'undefined'
        ? createPortal(
            <InlineRegionComposer
              slug={slug}
              anchor={pendingDraft.anchor}
              anchorViewportRect={pendingDraft.viewportRect}
              onPosted={(commentId) => {
                setPendingDraft(null);
                onPosted(commentId);
              }}
              onCancel={() => {
                setPendingDraft(null);
              }}
            />,
            document.body,
          )
        : null}
    </div>
  );
}
