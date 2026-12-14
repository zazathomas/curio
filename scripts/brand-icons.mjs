// Run `node scripts/brand-icons.mjs` after changing the Refined tile.
import { readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';

const sharp = createRequire(new URL('../apps/server/package.json', import.meta.url))('sharp');
const icons = new URL('../apps/web/public/icons/', import.meta.url);
const tile = await readFile(new URL('curio.svg', icons), 'utf8');

for (const [name, size, fullBleed] of [
  ['apple-touch-icon', 180, true],
  ['curio-192', 192, false],
  ['curio-512', 512, false],
  ['curio-maskable-512', 512, true],
]) {
  // iOS and Android apply their own masks. The glyph stays inside the central 80% circle.
  const svg = fullBleed ? tile.replace(' rx="4"', '') : tile;
  const image = sharp(Buffer.from(svg), { density: 1152 }).resize(size, size);
  if (fullBleed) image.removeAlpha();
  await writeFile(new URL(`${name}.png`, icons), await image.png().toBuffer());
}
