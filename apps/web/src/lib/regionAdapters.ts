/**
 * Coordinate resolution, live projection, and jump helpers for `region` comment anchors
 * across every rendered Curio artifact type (Host-DOM, Slides, SVG, Mermaid, CSV,
 * Excalidraw, and opaque-origin HTML/React sandboxed iframes).
 */

import type { RegionAnchor, RegionAnchorTarget } from '@curio/shared/schemas';
import { ANCHOR_EVENTS, prefersReducedMotion } from './anchors';
import type { SandboxRegionBridge } from '../components/SandboxFrame';
import type { SandboxRegionRect } from './bridge';
import type { ExcalidrawRegionBridge } from '../components/viewers';

export interface PixelRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ProjectedRegionBox {
  id: string;
  /** Coordinates relative to the overlay layer's top-left corner. */
  x: number;
  y: number;
  width: number;
  height: number;
  visible: boolean;
}

export interface RegionAdapterContext {
  type: string;
  canvasEl: HTMLElement | null;
  sandboxBridge?: SandboxRegionBridge | null | undefined;
  excalidrawBridge?: ExcalidrawRegionBridge | null | undefined;
}

export function clampUnit(value: number): number {
  if (!Number.isFinite(value)) return 0;
  if (value < 0) return 0;
  if (value > 1) return 1;
  return value;
}

export function round4(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

export function rectOverlapArea(a: PixelRect, b: PixelRect): number {
  const ix = Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x));
  const iy = Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y));
  return ix * iy;
}

export function intersectRects(a: PixelRect, b: PixelRect): PixelRect | null {
  const x1 = Math.max(a.x, b.x);
  const y1 = Math.max(a.y, b.y);
  const x2 = Math.min(a.x + a.width, b.x + b.width);
  const y2 = Math.min(a.y + a.height, b.y + b.height);
  if (x2 <= x1 || y2 <= y1) return null;
  return { x: x1, y: y1, width: x2 - x1, height: y2 - y1 };
}

function domRectToPixel(rect: DOMRect): PixelRect {
  return { x: rect.left, y: rect.top, width: rect.width, height: rect.height };
}

/** Normalize a viewport rect against a surface rect into clamped 0..1 coordinates. */
export function normalizeToSurface(box: PixelRect, surface: PixelRect): { x: number; y: number; width: number; height: number } {
  const sw = Math.max(1, surface.width);
  const sh = Math.max(1, surface.height);
  const clampedLeft = Math.max(surface.x, Math.min(surface.x + sw - 1, box.x));
  const clampedTop = Math.max(surface.y, Math.min(surface.y + sh - 1, box.y));
  const clampedRight = Math.max(clampedLeft + 1, Math.min(surface.x + sw, box.x + box.width));
  const clampedBottom = Math.max(clampedTop + 1, Math.min(surface.y + sh, box.y + box.height));
  const nx = clampUnit((clampedLeft - surface.x) / sw);
  const ny = clampUnit((clampedTop - surface.y) / sh);
  const nw = Math.max(0.0001, Math.min(1 - nx, clampUnit((clampedRight - clampedLeft) / sw)));
  const nh = Math.max(0.0001, Math.min(1 - ny, clampUnit((clampedBottom - clampedTop) / sh)));
  return { x: round4(nx), y: round4(ny), width: round4(nw), height: round4(nh) };
}

/** Convert an Excalidraw viewport rect (relative to the viewer box) into world-space scene coordinates. */
export function excalidrawViewportToScene(
  localRect: PixelRect,
  viewport: { scrollX: number; scrollY: number; zoom: number },
): PixelRect {
  const zoom = viewport.zoom > 0 ? viewport.zoom : 1;
  return {
    x: round4(localRect.x / zoom - viewport.scrollX),
    y: round4(localRect.y / zoom - viewport.scrollY),
    width: Math.max(1, round4(localRect.width / zoom)),
    height: Math.max(1, round4(localRect.height / zoom)),
  };
}

/** Project an Excalidraw world-space scene rect back into container-local CSS pixels. */
export function excalidrawSceneToViewport(
  sceneRect: PixelRect,
  viewport: { scrollX: number; scrollY: number; zoom: number },
): PixelRect {
  const zoom = viewport.zoom > 0 ? viewport.zoom : 1;
  return {
    x: (sceneRect.x + viewport.scrollX) * zoom,
    y: (sceneRect.y + viewport.scrollY) * zoom,
    width: sceneRect.width * zoom,
    height: sceneRect.height * zoom,
  };
}

export function isSandboxType(type: string): boolean {
  return type === 'text/html' || type === 'application/vnd.curio.react';
}

export function currentSlideIndex(canvasEl: HTMLElement | null): number {
  const slideEl = canvasEl?.querySelector<HTMLElement>('.curio-slide[data-slide-index]');
  const attr = Number(slideEl?.dataset.slideIndex);
  if (Number.isInteger(attr) && attr >= 1) return attr;
  const fromWindow = typeof window !== 'undefined' ? Number(window.__curioSlideIndex) : NaN;
  if (Number.isInteger(fromWindow) && fromWindow >= 1) return fromWindow;
  return 1;
}

/** Return the active drawable viewport rect (in client coordinates) where box dragging is captured. */
export function getDrawableViewportRect(ctx: RegionAdapterContext): PixelRect | null {
  const { type, canvasEl, sandboxBridge, excalidrawBridge } = ctx;
  if (!canvasEl) return null;
  if (isSandboxType(type)) {
    const iframe = sandboxBridge?.getIframe() ?? canvasEl.querySelector<HTMLElement>('[data-testid="artifact-frame"]');
    return iframe ? domRectToPixel(iframe.getBoundingClientRect()) : domRectToPixel(canvasEl.getBoundingClientRect());
  }
  if (type === 'application/vnd.excalidraw+json') {
    const el = excalidrawBridge?.getContainer() ?? canvasEl.querySelector<HTMLElement>('[data-testid="excalidraw-readonly-viewer"]');
    return el ? domRectToPixel(el.getBoundingClientRect()) : domRectToPixel(canvasEl.getBoundingClientRect());
  }
  if (type === 'application/vnd.curio.slides') {
    const slide = canvasEl.querySelector<HTMLElement>('.curio-slide-sizer') ?? canvasEl.querySelector<HTMLElement>('.curio-slide');
    return slide ? domRectToPixel(slide.getBoundingClientRect()) : domRectToPixel(canvasEl.getBoundingClientRect());
  }
  if (type === 'text/csv') {
    const scroll = canvasEl.querySelector<HTMLElement>('.csv-sheet__scroll');
    return scroll ? domRectToPixel(scroll.getBoundingClientRect()) : domRectToPixel(canvasEl.getBoundingClientRect());
  }
  return domRectToPixel(canvasEl.getBoundingClientRect());
}

/** Locate the coordinate surface and clip container for a Host-DOM viewer. */
function getHostSurfaceAndClip(canvasEl: HTMLElement, type: string): { surface: HTMLElement; clip: HTMLElement } {
  if (type === 'application/vnd.curio.slides') {
    const surface =
      canvasEl.querySelector<HTMLElement>('.curio-slide-sizer') ??
      canvasEl.querySelector<HTMLElement>('.curio-slide') ??
      canvasEl;
    const clip = canvasEl.querySelector<HTMLElement>('.slides-deck__stage') ?? surface;
    return { surface, clip };
  }
  if (type === 'image/svg+xml') {
    const clip = canvasEl.querySelector<HTMLElement>('[data-testid="svg-viewer"]') ?? canvasEl;
    const surface = clip.querySelector<HTMLElement>('img') ?? clip;
    return { surface, clip };
  }
  if (type === 'application/vnd.curio.mermaid') {
    const clip = canvasEl.querySelector<HTMLElement>('[data-testid="mermaid-figure"]') ?? canvasEl;
    const surface = (clip.querySelector('svg') as HTMLElement | null) ?? clip;
    return { surface, clip };
  }
  if (type === 'text/csv') {
    const clip = canvasEl.querySelector<HTMLElement>('.csv-sheet__scroll') ?? canvasEl;
    const surface = clip.querySelector<HTMLElement>('table') ?? clip;
    return { surface, clip };
  }
  if (type === 'text/markdown') {
    const surface = canvasEl.querySelector<HTMLElement>('.prose') ?? canvasEl;
    return { surface, clip: canvasEl };
  }
  return { surface: canvasEl, clip: canvasEl };
}

function escapeCssIdent(value: string): string {
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') return CSS.escape(value);
  return value.replace(/[^a-zA-Z0-9_-]/g, (ch) => `\\${ch}`);
}

/** Build a scoped, structural CSS selector relative to `surface` (never relying on ephemeral classes). */
export function buildRelativeSelector(el: Element, surface: HTMLElement): string | null {
  if (el === surface || !surface.contains(el)) return null;
  try {
    const id = el.getAttribute('id');
    if (id && id.length <= 120) {
      const idSel = `#${escapeCssIdent(id)}`;
      if (surface.querySelectorAll(idSel).length === 1) return idSel;
    }
    const testId = el.getAttribute('data-testid');
    if (testId && testId.length <= 120 && !testId.includes('"') && !testId.includes('\\')) {
      const tidSel = `[data-testid="${testId}"]`;
      if (surface.querySelectorAll(tidSel).length === 1) return tidSel;
    }
    const parts: string[] = [];
    let cursor: Element | null = el;
    let depth = 0;
    while (cursor && cursor !== surface && depth < 12) {
      const cid = cursor.getAttribute('id');
      if (cid && cid.length <= 120) {
        const cidSel = `#${escapeCssIdent(cid)}`;
        if (surface.querySelectorAll(cidSel).length === 1) {
          parts.unshift(cidSel);
          break;
        }
      }
      const tag = cursor.tagName.toLowerCase();
      if (!/^[a-z0-9-]+$/.test(tag)) break;
      let nth = 1;
      let sib = cursor.previousElementSibling;
      while (sib) {
        if (sib.tagName.toLowerCase() === tag) nth += 1;
        sib = sib.previousElementSibling;
      }
      parts.unshift(`${tag}:nth-of-type(${nth})`);
      cursor = cursor.parentElement;
      depth += 1;
    }
    if (parts.length === 0) return null;
    const selector = parts.join(' > ');
    if (selector.length > 500) return null;
    return surface.querySelector(selector) === el ? selector : null;
  } catch {
    return null;
  }
}

function findEnclosingTarget(box: PixelRect, surface: HTMLElement): RegionAnchorTarget | undefined {
  const boxArea = box.width * box.height;
  if (boxArea <= 0 || typeof document.elementsFromPoint !== 'function') return undefined;
  const samplePoints: [number, number][] = [
    [box.x + box.width * 0.5, box.y + box.height * 0.5],
    [box.x + box.width * 0.25, box.y + box.height * 0.25],
    [box.x + box.width * 0.75, box.y + box.height * 0.25],
    [box.x + box.width * 0.25, box.y + box.height * 0.75],
    [box.x + box.width * 0.75, box.y + box.height * 0.75],
  ];
  const seen = new Set<Element>();
  for (const [px, py] of samplePoints) {
    for (const el of document.elementsFromPoint(px, py)) {
      if (el !== surface && surface.contains(el) && !el.closest('[data-region-overlay]')) {
        seen.add(el);
      }
    }
  }
  let best: { el: Element; rect: PixelRect; selector: string; area: number } | null = null;
  for (const candidate of seen) {
    const rect = domRectToPixel(candidate.getBoundingClientRect());
    if (rect.width < 4 || rect.height < 4) continue;
    if (rectOverlapArea(box, rect) / boxArea < 0.85) continue;
    const area = rect.width * rect.height;
    if (best && area >= best.area) continue;
    const selector = buildRelativeSelector(candidate, surface);
    if (selector) best = { el: candidate, rect, selector, area };
  }
  if (!best) return undefined;
  const offset = normalizeToSurface(box, best.rect);
  const tag = best.el.tagName.toLowerCase().slice(0, 32);
  return {
    selector: best.selector,
    ...(tag ? { tag } : {}),
    offsetX: offset.x,
    offsetY: offset.y,
    offsetW: offset.width,
    offsetH: offset.height,
  };
}

function mediaLabelForElement(el: Element): { label: string; tag: string } {
  const tag = el.tagName.toLowerCase();
  let desc = (el.getAttribute('alt') ?? el.getAttribute('aria-label') ?? '').trim();
  if (!desc && tag === 'svg') {
    desc = el.querySelector('title')?.textContent?.trim() ?? '';
  }
  const kindMap: Record<string, string> = {
    img: 'Image',
    svg: 'Diagram',
    canvas: 'Chart',
    video: 'Video',
    table: 'Table',
  };
  const prefix = kindMap[tag] ?? tag;
  return { label: desc ? `${prefix}: ${desc}` : prefix, tag };
}

function extractCsvContext(box: PixelRect, surface: HTMLElement): { excerpt?: string; label?: string } {
  const cells = Array.from(surface.querySelectorAll<HTMLElement>('td[data-row][data-col], th[data-row][data-col]'));
  let minRow = Infinity;
  let maxRow = -1;
  let minCol = Infinity;
  let maxCol = -1;
  const texts: string[] = [];
  for (const cell of cells.slice(0, 800)) {
    const rect = domRectToPixel(cell.getBoundingClientRect());
    if (rectOverlapArea(box, rect) <= 0) continue;
    const row = Number(cell.dataset.row);
    const col = Number(cell.dataset.col);
    if (Number.isInteger(row) && Number.isInteger(col)) {
      minRow = Math.min(minRow, row);
      maxRow = Math.max(maxRow, row);
      minCol = Math.min(minCol, col);
      maxCol = Math.max(maxCol, col);
    }
    const text = cell.textContent?.replace(/\s+/g, ' ').trim();
    if (text && texts.length < 12) texts.push(text);
  }
  if (maxRow < 0) return {};
  const label =
    minRow === maxRow && minCol === maxCol
      ? `Cell R${minRow + 1}C${minCol + 1}`
      : `Cells R${minRow + 1}C${minCol + 1}–R${maxRow + 1}C${maxCol + 1}`;
  const excerpt = texts.join(' · ').slice(0, 500);
  return { label, ...(excerpt ? { excerpt } : {}) };
}

function extractDomContext(box: PixelRect, surface: HTMLElement, type: string): { excerpt?: string; label?: string } {
  if (type === 'text/csv') return extractCsvContext(box, surface);
  if (type === 'image/svg+xml') {
    return { label: 'SVG region' };
  }
  const boxArea = Math.max(1, box.width * box.height);
  let bestMedia: { label: string; overlap: number } | null = null;
  const mediaEls = Array.from(surface.querySelectorAll('img, svg, canvas, video, table')).slice(0, 300);
  for (const el of mediaEls) {
    const rect = domRectToPixel(el.getBoundingClientRect());
    const overlap = rectOverlapArea(box, rect);
    if (overlap <= 0) continue;
    if (!bestMedia || overlap > bestMedia.overlap) {
      bestMedia = { label: mediaLabelForElement(el).label, overlap };
    }
  }

  const texts: string[] = [];
  let charCount = 0;
  const walker = document.createTreeWalker(surface, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      const parent = node.parentElement;
      if (!parent || parent.closest('[data-print-hide], [data-region-overlay]')) return NodeFilter.FILTER_REJECT;
      return (node.textContent?.trim().length ?? 0) > 0 ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP;
    },
  });
  let current = walker.nextNode();
  let visited = 0;
  while (current && visited < 500 && charCount < 520) {
    visited += 1;
    const parent = current.parentElement;
    if (parent && rectOverlapArea(box, domRectToPixel(parent.getBoundingClientRect())) > 0) {
      try {
        const range = document.createRange();
        range.selectNodeContents(current);
        if (rectOverlapArea(box, domRectToPixel(range.getBoundingClientRect())) > 0) {
          const piece = (current.textContent ?? '').replace(/\s+/g, ' ').trim();
          if (piece) {
            texts.push(piece);
            charCount += piece.length + 1;
          }
        }
      } catch {
        /* detached node */
      }
    }
    current = walker.nextNode();
  }

  const excerpt = texts.join(' ').replace(/\s+/g, ' ').trim().slice(0, 500);
  let label: string | undefined;
  if (bestMedia && (bestMedia.overlap / boxArea >= 0.25 || !excerpt)) {
    label = bestMedia.label.slice(0, 200);
  } else if (excerpt) {
    label = excerpt.slice(0, 80);
  } else if (bestMedia) {
    label = bestMedia.label.slice(0, 200);
  }
  const finalExcerpt = excerpt || bestMedia?.label.slice(0, 500);
  return {
    ...(finalExcerpt ? { excerpt: finalExcerpt } : {}),
    ...(label ? { label } : {}),
  };
}

/** Resolve a drawn viewport rectangle (client CSS pixels) into a `RegionAnchor`. */
export async function resolveDrawnRegion(
  ctx: RegionAdapterContext,
  viewportBox: PixelRect,
): Promise<RegionAnchor> {
  const { type, canvasEl, sandboxBridge, excalidrawBridge } = ctx;
  const vw = Math.min(20_000, Math.max(1, Math.round(window.innerWidth || 1)));
  const vh = Math.min(20_000, Math.max(1, Math.round(window.innerHeight || 1)));

  // 1. Sandboxed HTML / React iframe: ask the bridge for scroll-aware doc coords + bounded context.
  if (isSandboxType(type) && sandboxBridge) {
    const iframe = sandboxBridge.getIframe();
    if (iframe) {
      const iframeRect = domRectToPixel(iframe.getBoundingClientRect());
      const localBox: PixelRect = {
        x: viewportBox.x - iframeRect.x,
        y: viewportBox.y - iframeRect.y,
        width: viewportBox.width,
        height: viewportBox.height,
      };
      if (sandboxBridge.isConnected()) {
        try {
          return await sandboxBridge.resolveRegion(localBox);
        } catch {
          /* fall through to viewport-normalized fallback */
        }
      }
      const norm = normalizeToSurface(viewportBox, iframeRect);
      return { kind: 'region', ...norm, viewportWidth: vw, viewportHeight: vh };
    }
  }

  // 2. Excalidraw whiteboard: map to world-space scene coordinates + capture intersecting text.
  if (type === 'application/vnd.excalidraw+json' && excalidrawBridge) {
    const container = excalidrawBridge.getContainer();
    const vp = excalidrawBridge.getViewportState();
    if (container && vp) {
      const cRect = domRectToPixel(container.getBoundingClientRect());
      const localBox: PixelRect = {
        x: viewportBox.x - cRect.x,
        y: viewportBox.y - cRect.y,
        width: viewportBox.width,
        height: viewportBox.height,
      };
      const norm = normalizeToSurface(viewportBox, cRect);
      const scene = excalidrawViewportToScene(localBox, vp);
      const hits = excalidrawBridge.getElements().filter((el) => {
        const elBox: PixelRect = {
          x: Math.min(el.x, el.x + el.width),
          y: Math.min(el.y, el.y + el.height),
          width: Math.max(1, Math.abs(el.width)),
          height: Math.max(1, Math.abs(el.height)),
        };
        return rectOverlapArea(scene, elBox) > 0;
      });
      const texts = hits
        .map((el) => (typeof el.text === 'string' ? el.text.replace(/\s+/g, ' ').trim() : ''))
        .filter(Boolean);
      const excerpt = texts.join(' · ').slice(0, 500);
      let label = excerpt.slice(0, 80);
      if (!label) {
        label = hits.length > 0 ? `${hits.length} whiteboard ${hits.length === 1 ? 'element' : 'elements'}` : 'Whiteboard area';
      }
      return {
        kind: 'region',
        ...norm,
        scene,
        viewportWidth: vw,
        viewportHeight: vh,
        ...(excerpt ? { excerpt } : {}),
        ...(label ? { label } : {}),
      };
    }
  }

  // 3. Host-DOM viewers (Markdown, Slides, SVG, Mermaid, CSV, Code, JSON, Plain, Board).
  if (!canvasEl) {
    return { kind: 'region', x: 0, y: 0, width: 0.1, height: 0.1, viewportWidth: vw, viewportHeight: vh };
  }
  const { surface } = getHostSurfaceAndClip(canvasEl, type);
  const surfaceRect = domRectToPixel(surface.getBoundingClientRect());
  const norm = normalizeToSurface(viewportBox, surfaceRect);
  const target =
    type === 'image/svg+xml' || type === 'application/vnd.curio.mermaid' || type === 'application/vnd.curio.slides'
      ? undefined
      : findEnclosingTarget(viewportBox, surface);
  const context = extractDomContext(viewportBox, surface, type);
  const slideIndex = type === 'application/vnd.curio.slides' ? currentSlideIndex(canvasEl) : undefined;
  return {
    kind: 'region',
    ...norm,
    ...(slideIndex !== undefined ? { slideIndex } : {}),
    ...(target ? { target } : {}),
    viewportWidth: vw,
    viewportHeight: vh,
    ...(context.excerpt ? { excerpt: context.excerpt } : {}),
    ...(context.label ? { label: context.label } : {}),
  };
}

/** Project one saved `RegionAnchor` onto overlay-layer coordinates. */
export function projectRegionToOverlay(
  id: string,
  anchor: RegionAnchor,
  ctx: RegionAdapterContext,
  layerRect: PixelRect,
  sandboxRects: ReadonlyMap<string, SandboxRegionRect>,
): ProjectedRegionBox {
  const { type, canvasEl, sandboxBridge, excalidrawBridge } = ctx;
  const hidden: ProjectedRegionBox = { id, x: 0, y: 0, width: 0, height: 0, visible: false };
  if (!canvasEl) return hidden;

  // 1. Sandboxed HTML / React iframe: use bridge-tracked rects (or iframe-normalized fallback).
  if (isSandboxType(type)) {
    const iframe = sandboxBridge?.getIframe() ?? canvasEl.querySelector<HTMLElement>('[data-testid="artifact-frame"]');
    if (!iframe) return hidden;
    const iframeRect = domRectToPixel(iframe.getBoundingClientRect());
    const live = sandboxRects.get(id);
    const viewportBox: PixelRect = live
      ? { x: iframeRect.x + live.x, y: iframeRect.y + live.y, width: live.width, height: live.height }
      : {
          x: iframeRect.x + anchor.x * iframeRect.width,
          y: iframeRect.y + anchor.y * iframeRect.height,
          width: anchor.width * iframeRect.width,
          height: anchor.height * iframeRect.height,
        };
    if (live && !live.visible) return hidden;
    const clipped = intersectRects(viewportBox, iframeRect);
    if (!clipped) return hidden;
    return {
      id,
      x: clipped.x - layerRect.x,
      y: clipped.y - layerRect.y,
      width: clipped.width,
      height: clipped.height,
      visible: true,
    };
  }

  // 2. Excalidraw whiteboard: project scene rect via live scrollX/scrollY/zoom.
  if (type === 'application/vnd.excalidraw+json' && excalidrawBridge) {
    const container = excalidrawBridge.getContainer();
    const vp = excalidrawBridge.getViewportState();
    if (!container || !vp) return hidden;
    const cRect = domRectToPixel(container.getBoundingClientRect());
    const localBox = anchor.scene
      ? excalidrawSceneToViewport(anchor.scene, vp)
      : {
          x: anchor.x * cRect.width,
          y: anchor.y * cRect.height,
          width: anchor.width * cRect.width,
          height: anchor.height * cRect.height,
        };
    const viewportBox: PixelRect = {
      x: cRect.x + localBox.x,
      y: cRect.y + localBox.y,
      width: localBox.width,
      height: localBox.height,
    };
    const clipped = intersectRects(viewportBox, cRect);
    if (!clipped) return hidden;
    return {
      id,
      x: clipped.x - layerRect.x,
      y: clipped.y - layerRect.y,
      width: clipped.width,
      height: clipped.height,
      visible: true,
    };
  }

  // 3. Slides: show only annotations belonging to the active slide.
  if (type === 'application/vnd.curio.slides') {
    const activeSlide = currentSlideIndex(canvasEl);
    if (anchor.slideIndex !== undefined && anchor.slideIndex !== activeSlide) {
      return hidden;
    }
  }

  // 4. Host-DOM viewers: prefer matched DOM target element, fall back to surface-normalized coords.
  const { surface, clip } = getHostSurfaceAndClip(canvasEl, type);
  const surfaceRect = domRectToPixel(surface.getBoundingClientRect());
  const clipRect = domRectToPixel(clip.getBoundingClientRect());
  if (surfaceRect.width <= 0 || surfaceRect.height <= 0) return hidden;

  let viewportBox: PixelRect | null = null;
  if (anchor.target?.selector) {
    try {
      const targetEl = surface.querySelector(anchor.target.selector);
      if (targetEl) {
        const tr = domRectToPixel(targetEl.getBoundingClientRect());
        if (tr.width > 0 && tr.height > 0) {
          viewportBox = {
            x: tr.x + anchor.target.offsetX * tr.width,
            y: tr.y + anchor.target.offsetY * tr.height,
            width: anchor.target.offsetW * tr.width,
            height: anchor.target.offsetH * tr.height,
          };
        }
      }
    } catch {
      /* invalid selector fallback */
    }
  }
  if (!viewportBox) {
    viewportBox = {
      x: surfaceRect.x + anchor.x * surfaceRect.width,
      y: surfaceRect.y + anchor.y * surfaceRect.height,
      width: anchor.width * surfaceRect.width,
      height: anchor.height * surfaceRect.height,
    };
  }
  const clipped = type === 'text/csv' ? intersectRects(viewportBox, clipRect) : viewportBox;
  if (!clipped || clipped.width < 1 || clipped.height < 1) return hidden;
  return {
    id,
    x: clipped.x - layerRect.x,
    y: clipped.y - layerRect.y,
    width: clipped.width,
    height: clipped.height,
    visible: true,
  };
}

/** Scroll / navigate a viewer so a saved `RegionAnchor` is centered in view. */
export function jumpToRegionAnchor(ctx: RegionAdapterContext, anchor: RegionAnchor): boolean {
  const { type, canvasEl, sandboxBridge, excalidrawBridge } = ctx;
  const behavior: ScrollBehavior = prefersReducedMotion() ? 'auto' : 'smooth';

  if (isSandboxType(type)) {
    if (sandboxBridge) {
      sandboxBridge.jumpToRegion({
        x: anchor.x,
        y: anchor.y,
        width: anchor.width,
        height: anchor.height,
        ...(anchor.target ? { target: anchor.target } : {}),
      });
      return true;
    }
    return false;
  }

  if (type === 'application/vnd.excalidraw+json' && excalidrawBridge) {
    if (anchor.scene) {
      excalidrawBridge.scrollToSceneRect(anchor.scene);
      return true;
    }
    return true;
  }

  if (type === 'application/vnd.curio.slides' && anchor.slideIndex !== undefined) {
    window.dispatchEvent(new CustomEvent(ANCHOR_EVENTS.gotoSlide, { detail: { index: anchor.slideIndex } }));
    window.location.hash = `#slide-${anchor.slideIndex}`;
    return true;
  }

  if (!canvasEl) return false;
  const { surface, clip } = getHostSurfaceAndClip(canvasEl, type);

  if (anchor.target?.selector) {
    try {
      const targetEl = surface.querySelector(anchor.target.selector);
      if (targetEl instanceof HTMLElement) {
        targetEl.scrollIntoView({ block: 'center', inline: 'nearest', behavior });
        return true;
      }
    } catch {
      /* fallback below */
    }
  }

  const surfaceRect = surface.getBoundingClientRect();
  if (type === 'text/csv' && clip !== surface) {
    const targetLeft = Math.max(0, anchor.x * surface.scrollWidth - clip.clientWidth / 3);
    const targetTop = Math.max(0, anchor.y * surface.scrollHeight - clip.clientHeight / 3);
    clip.scrollTo({ left: targetLeft, top: targetTop, behavior });
    return true;
  }

  const targetPageY = Math.max(0, window.scrollY + surfaceRect.top + anchor.y * surfaceRect.height - window.innerHeight / 3);
  window.scrollTo({ top: targetPageY, behavior });
  return true;
}
