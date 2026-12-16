/**
 * Adaptive contrast edge.
 *
 * Artifacts paint their own backgrounds: a white app on the light theme's near-white page, or a
 * navy deck on the dark theme's near-black page, loses its edge. Rather than framing every
 * artifact, compare the artifact's real edge colour with the surface around it (WCAG relative
 * luminance) and only when they are too close add a hairline + soft shadow in the opposite tone.
 */

export type EdgeTone = 'on-light' | 'on-dark';

interface Rgba {
  r: number;
  g: number;
  b: number;
  a: number;
}

/** `rgb()` / `rgba()` (as getComputedStyle returns) or `#rgb[a]` / `#rrggbb[aa]`; else null. */
export function parseColor(input: string | null | undefined): Rgba | null {
  if (!input) return null;
  const value = input.trim().toLowerCase();
  if (value === 'transparent') return { r: 0, g: 0, b: 0, a: 0 };
  const rgb = /^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)(?:\s*[,/]\s*([\d.]+%?))?\s*\)$/.exec(value);
  if (rgb) {
    const alphaRaw = rgb[4];
    const a = alphaRaw === undefined ? 1 : alphaRaw.endsWith('%') ? Number(alphaRaw.slice(0, -1)) / 100 : Number(alphaRaw);
    return { r: Number(rgb[1]), g: Number(rgb[2]), b: Number(rgb[3]), a: Number.isFinite(a) ? a : 1 };
  }
  const hex = /^#([0-9a-f]{3,8})$/.exec(value)?.[1];
  if (hex && [3, 4, 6, 8].includes(hex.length)) {
    const full = hex.length <= 4 ? [...hex].map((ch) => ch + ch).join('') : hex;
    const n = (i: number) => parseInt(full.slice(i, i + 2), 16);
    return { r: n(0), g: n(2), b: n(4), a: full.length === 8 ? n(6) / 255 : 1 };
  }
  return null;
}

function channel(value: number): number {
  const c = value / 255;
  return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

export function luminance(color: Rgba): number {
  return 0.2126 * channel(color.r) + 0.7152 * channel(color.g) + 0.0722 * channel(color.b);
}

export function contrastRatio(a: Rgba, b: Rgba): number {
  const la = luminance(a);
  const lb = luminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

/** Composite a translucent colour over an opaque backdrop. */
function over(top: Rgba, back: Rgba): Rgba {
  const a = top.a;
  return { r: top.r * a + back.r * (1 - a), g: top.g * a + back.g * (1 - a), b: top.b * a + back.b * (1 - a), a: 1 };
}

/** Below this ratio the boundary reads as one surface (white on #fbfcfe is ~1.02). */
export const EDGE_CONTRAST_THRESHOLD = 1.3;

/**
 * Which edge (if any) an artifact needs against its surroundings: `on-light` draws a dark-toned
 * hairline/shadow for light surroundings, `on-dark` a light-toned ring and deeper shadow.
 * Transparent or unknown artifacts blend by design and get none.
 */
export function adaptiveEdge(
  artifactBg: string | readonly string[] | null | undefined,
  surroundBg: string | null | undefined,
  options: { seamlessIsIntentional?: boolean } = {},
): EdgeTone | null {
  const { seamlessIsIntentional = true } = options;
  const surround = parseColor(surroundBg);
  if (!surround) return null;
  const back = surround.a < 1 ? over(surround, { r: 255, g: 255, b: 255, a: 1 }) : surround;
  const candidates = (typeof artifactBg === 'string' ? [artifactBg] : artifactBg ?? [])
    .map(parseColor)
    .filter((color): color is Rgba => color !== null && color.a >= 0.5)
    .map((color) => (color.a < 1 ? over(color, back) : color));
  if (candidates.length === 0) return null;
  // A surface painted in exactly the page colour is designed to be seamless (a stage, a field).
  if (seamlessIsIntentional && candidates.every((color) => sameRgb(color, back))) return null;
  // Gradients: the weakest stop decides, because that is where the edge disappears.
  const weakest = Math.min(...candidates.map((color) => contrastRatio(color, back)));
  if (weakest >= EDGE_CONTRAST_THRESHOLD) return null;
  return luminance(back) > 0.4 ? 'on-light' : 'on-dark';
}

function sameRgb(a: Rgba, b: Rgba): boolean {
  return Math.round(a.r) === Math.round(b.r) && Math.round(a.g) === Math.round(b.g) && Math.round(a.b) === Math.round(b.b);
}

/**
 * The colours an element visibly paints: its opaque background colour plus every colour stop of a
 * background gradient, else (a few levels down) its first child's. Empty when nothing is painted.
 */
export function paintedBackground(element: Element | null, depth = 4): string[] {
  let el: Element | null = element;
  for (let level = 0; el && level <= depth; level += 1) {
    const style = getComputedStyle(el);
    const colors: string[] = [];
    const color = parseColor(style.backgroundColor);
    if (color && color.a >= 0.5) colors.push(style.backgroundColor);
    for (const stop of style.backgroundImage.match(/rgba?\([^)]*\)/g) ?? []) {
      if ((parseColor(stop)?.a ?? 0) >= 0.5) colors.push(stop);
    }
    if (colors.length > 0) return colors;
    el = el.firstElementChild;
  }
  return [];
}

/** The opaque colour behind an element (its nearest painted ancestor, else the page). */
export function surroundingBackground(element: Element | null): string | null {
  let el = element?.parentElement ?? null;
  while (el) {
    const style = getComputedStyle(el);
    const color = parseColor(style.backgroundColor);
    if (color && color.a >= 0.5) return style.backgroundColor;
    el = el.parentElement;
  }
  return getComputedStyle(document.body).backgroundColor || null;
}
