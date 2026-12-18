import { describe, expect, it } from 'vitest';
import {
  bridgeMessageSchema,
  commentAnchorSchema,
  regionAnchorSchema,
} from '@curio/shared/schemas';
import { describeAnchor, isRegionAnchor } from '../src/lib/anchors';
import {
  excalidrawSceneToViewport,
  excalidrawViewportToScene,
  intersectRects,
  normalizeToSurface,
  rectOverlapArea,
} from '../src/lib/regionAdapters';
import { computePopoverPosition } from '../src/components/InlineRegionComposer';

describe('region annotation geometry and schema helpers', () => {
  it('normalizes viewport boxes onto a surface and clamps outside drags cleanly', () => {
    const surface = { x: 100, y: 200, width: 400, height: 200 };
    expect(normalizeToSurface({ x: 150, y: 250, width: 100, height: 50 }, surface)).toEqual({
      x: 0.125,
      y: 0.25,
      width: 0.25,
      height: 0.25,
    });

    // Partially outside surface clamps cleanly so x + width <= 1 and y + height <= 1.
    const clamped = normalizeToSurface({ x: 450, y: 350, width: 200, height: 150 }, surface);
    expect(clamped.x + clamped.width).toBeLessThanOrEqual(1);
    expect(clamped.y + clamped.height).toBeLessThanOrEqual(1);
    expect(clamped.width).toBeGreaterThan(0);
    expect(clamped.height).toBeGreaterThan(0);
  });

  it('round-trips Excalidraw viewport and scene coordinates across pan and zoom', () => {
    const viewport = { scrollX: -120, scrollY: 85, zoom: 1.5 };
    const local = { x: 180, y: 90, width: 150, height: 60 };
    const scene = excalidrawViewportToScene(local, viewport);
    expect(scene).toEqual({ x: 240, y: -25, width: 100, height: 40 });

    const projected = excalidrawSceneToViewport(scene, viewport);
    expect(projected.x).toBeCloseTo(local.x, 2);
    expect(projected.y).toBeCloseTo(local.y, 2);
    expect(projected.width).toBeCloseTo(local.width, 2);
    expect(projected.height).toBeCloseTo(local.height, 2);

    // Panning shifts projected box by delta * zoom without altering scene coordinates.
    const panned = excalidrawSceneToViewport(scene, { scrollX: -100, scrollY: 65, zoom: 1.5 });
    expect(panned.x).toBeCloseTo(local.x + 30, 2);
    expect(panned.y).toBeCloseTo(local.y - 30, 2);
  });

  it('computes overlap and intersection accurately', () => {
    const a = { x: 0, y: 0, width: 100, height: 100 };
    const b = { x: 50, y: 50, width: 100, height: 100 };
    expect(rectOverlapArea(a, b)).toBe(2500);
    expect(intersectRects(a, b)).toEqual({ x: 50, y: 50, width: 50, height: 50 });
    expect(intersectRects(a, { x: 200, y: 200, width: 10, height: 10 })).toBeNull();
  });

  it('clamps and flips the inline region popover inside the viewport', () => {
    const vp = { width: 1000, height: 700 };
    const pop = { width: 320, height: 200 };

    // Room below: places below the drawn box.
    const below = computePopoverPosition({ x: 100, y: 120, width: 140, height: 80 }, pop, vp);
    expect(below).toEqual({ left: 100, top: 210 });

    // Near bottom edge: flips above the box.
    const above = computePopoverPosition({ x: 100, y: 560, width: 140, height: 80 }, pop, vp);
    expect(above).toEqual({ left: 100, top: 350 });

    // Near right edge: clamps horizontally inside the viewport margin.
    const rightClamped = computePopoverPosition({ x: 850, y: 120, width: 120, height: 60 }, pop, vp);
    expect(rightClamped.left).toBe(1000 - 320 - 12);

    // Full-height tall selection: places to the right when space exists.
    const beside = computePopoverPosition({ x: 60, y: 40, width: 200, height: 620 }, pop, vp);
    expect(beside.left).toBe(270);
    expect(beside.top).toBe(40);
  });

  it('describes and type-guards region anchors cleanly', () => {
    const withLabel = { kind: 'region', x: 0.1, y: 0.2, width: 0.3, height: 0.4, label: 'Image: Revenue chart' };
    expect(isRegionAnchor(withLabel)).toBe(true);
    expect(describeAnchor(withLabel)).toBe('Image: Revenue chart');

    const onSlide = { kind: 'region', x: 0.1, y: 0.2, width: 0.3, height: 0.4, slideIndex: 3, excerpt: 'Quarterly margins' };
    expect(describeAnchor(onSlide)).toBe('slide 3 · “Quarterly margins”');

    const fallback = { kind: 'region', x: 0.24, y: 0.18, width: 0.2, height: 0.2 };
    expect(describeAnchor(fallback)).toBe('area (24%, 18%)');
    expect(isRegionAnchor({ kind: 'slide', index: 1 })).toBe(false);
  });

  it('validates region anchors and sandbox bridge region messages strictly via Zod', () => {
    expect(
      commentAnchorSchema.safeParse({
        kind: 'region',
        x: 0.1,
        y: 0.2,
        width: 0.3,
        height: 0.4,
        target: { selector: '#hero', tag: 'img', offsetX: 0, offsetY: 0, offsetW: 1, offsetH: 1 },
        label: 'Image: Hero',
      }).success,
    ).toBe(true);

    expect(
      regionAnchorSchema.safeParse({
        kind: 'region',
        x: 0.1,
        y: 0.2,
        width: 0,
        height: 0.4,
      }).success,
    ).toBe(false);

    expect(
      bridgeMessageSchema.safeParse({
        type: 'curio:shortcut',
        key: 'a',
        meta: false,
        ctrl: false,
      }).success,
    ).toBe(true);

    expect(
      bridgeMessageSchema.safeParse({
        type: 'curio:region-rects',
        rects: [{ id: 'c-1', x: 12.5, y: 40, width: 100, height: 60, visible: true }],
      }).success,
    ).toBe(true);
  });
});
