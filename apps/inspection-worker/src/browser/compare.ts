/**
 * Deterministic, bounded pixel comparison and labeled visual composites.
 * Inputs are two screenshots rendered with identical viewport/theme/scenario.
 */

import sharp from 'sharp';
import type { InspectComparisonThresholds } from '@curio/shared';

export interface PixelComparison {
  pixel_diff_count: number;
  total_pixels: number;
  diff_ratio: number;
  changed: boolean;
  /** Highlighted difference panel as raw RGBA bytes (width * height * 4). */
  overlayRaw: Buffer;
  width: number;
  height: number;
}

function differs(
  a: Buffer,
  b: Buffer,
  offset: number,
  threshold: number,
): boolean {
  for (let channel = 0; channel < 3; channel += 1) {
    if (Math.abs(a[offset + channel]! - b[offset + channel]!) / 255 > threshold) return true;
  }
  // Alpha differences also count when threshold permits.
  if (Math.abs(a[offset + 3]! - b[offset + 3]!) / 255 > threshold) return true;
  return false;
}

function matchesAt(a: Buffer, aOffset: number, b: Buffer, bOffset: number, threshold: number): boolean {
  for (let channel = 0; channel < 2; channel += 1) {
    if (Math.abs(a[aOffset + channel]! - b[bOffset + channel]!) / 255 > threshold) return false;
  }
  return true;
}

export async function compareScreenshots(
  baseBuffer: Buffer,
  compareBuffer: Buffer,
  thresholds: InspectComparisonThresholds,
): Promise<PixelComparison> {
  const baseDecoded = await sharp(baseBuffer).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const compareDecoded = await sharp(compareBuffer).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const width = baseDecoded.info.width;
  const height = baseDecoded.info.height;
  if (compareDecoded.info.width !== width || compareDecoded.info.height !== height) {
    throw new Error('Comparison images have different dimensions.');
  }
  const base = baseDecoded.data;
  const compare = compareDecoded.data;
  const totalPixels = width * height;
  if (totalPixels <= 0 || base.length < totalPixels * 4 || compare.length < totalPixels * 4) {
    throw new Error('Comparison images could not be decoded.');
  }
  const overlay = Buffer.alloc(totalPixels * 4);
  const threshold = thresholds.pixel_threshold;
  let diffCount = 0;

  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const pixel = y * width + x;
      const offset = pixel * 4;
      const isDiff = differs(base, compare, offset, threshold);
      let effectiveDiff = isDiff;
      if (isDiff && thresholds.ignore_antialiasing) {
        // Ignore isolated sub-pixel edge noise: a differing pixel that matches a 4-neighbour
        // in the opposite image is treated as antialiasing, not a real layout/colour change.
        let antialias = false;
        const neighbours: Array<[number, number]> = [
          [x - 1, y],
          [x + 1, y],
          [x, y - 1],
          [x, y + 1],
        ];
        for (const [nx, ny] of neighbours) {
          if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue;
          const nOffset = (ny * width + nx) * 4;
          if (
            matchesAt(base, nOffset, compare, offset, threshold) ||
            matchesAt(base, offset, compare, nOffset, threshold)
          ) {
            antialias = true;
            break;
          }
        }
        if (antialias) effectiveDiff = false;
      }
      if (effectiveDiff) {
        diffCount += 1;
        overlay[offset] = 239;
        overlay[offset + 1] = 68;
        overlay[offset + 2] = 68;
        overlay[offset + 3] = 255;
      } else {
        const luminance = Math.round(
          (base[offset]! * 0.2126 + base[offset + 1]! * 0.7152 + base[offset + 2]! * 0.0722) * 0.55 + 70,
        );
        overlay[offset] = luminance;
        overlay[offset + 1] = luminance;
        overlay[offset + 2] = luminance;
        overlay[offset + 3] = 255;
      }
    }
  }

  const diffRatio = diffCount / totalPixels;
  return {
    pixel_diff_count: diffCount,
    total_pixels: totalPixels,
    diff_ratio: diffRatio,
    changed: diffRatio > thresholds.max_diff_ratio,
    overlayRaw: overlay,
    width,
    height,
  };
}

function labelSvg(width: number, height: number, labels: Array<{ x: number; label: string }>): string {
  const headerHeight = 26;
  const text = labels
    .map(
      ({ x, label }) =>
        `<text x="${x + 10}" y="18" font-family="ui-sans-serif, system-ui, sans-serif" font-size="13" font-weight="600" fill="#f8fafc">${label.replace(
          /[<>&"']/g,
          '',
        )}</text>`,
    )
    .join('');
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><rect width="${width}" height="${headerHeight}" fill="#111827"/>${text}</svg>`;
}

export async function composeComparisonImage(input: {
  base: Buffer;
  compare: Buffer;
  overlayRaw: Buffer;
  overlayWidth: number;
  overlayHeight: number;
  baseLabel: string;
  compareLabel: string;
  format: 'png' | 'jpeg';
}): Promise<Buffer> {
  const panelWidth = input.overlayWidth;
  const panelHeight = input.overlayHeight;
  const headerHeight = 26;
  const gap = 6;
  const totalWidth = panelWidth * 3 + gap * 2;
  const totalHeight = panelHeight + headerHeight;
  if (totalWidth > 16_384 || totalHeight > 16_384) {
    throw new Error('Comparison composite exceeds maximum image dimensions.');
  }
  const basePanel = await sharp(input.base)
    .resize({ width: panelWidth, height: panelHeight, fit: 'fill' })
    .png()
    .toBuffer();
  const comparePanel = await sharp(input.compare)
    .resize({ width: panelWidth, height: panelHeight, fit: 'fill' })
    .png()
    .toBuffer();
  const overlayPanel = await sharp(input.overlayRaw, {
    raw: { width: input.overlayWidth, height: input.overlayHeight, channels: 4 },
  })
    .png()
    .toBuffer();
  const svg = Buffer.from(
    labelSvg(totalWidth, headerHeight, [
      { x: 0, label: input.baseLabel },
      { x: panelWidth + gap, label: input.compareLabel },
      { x: (panelWidth + gap) * 2, label: 'DIFF' },
    ]),
  );
  const composed = sharp({
    create: {
      width: totalWidth,
      height: totalHeight,
      channels: 4,
      background: { r: 17, g: 24, b: 39, alpha: 1 },
    },
  }).composite([
    { input: svg, left: 0, top: 0 },
    { input: basePanel, left: 0, top: headerHeight },
    { input: comparePanel, left: panelWidth + gap, top: headerHeight },
    { input: overlayPanel, left: (panelWidth + gap) * 2, top: headerHeight },
  ]);
  return input.format === 'jpeg'
    ? composed.jpeg({ quality: 85 }).toBuffer()
    : composed.png({ compressionLevel: 9 }).toBuffer();
}
