import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  childPath,
  findJsonErrorOffset,
  flattenJson,
  jsonErrorLocation,
  jsonTypeOf,
  snippetFileName,
} from '../src/components/viewers/DocViewers';

import { EXCALIDRAW_FIT_OPTIONS } from '../src/lib/diagramFit';

const read = (rel: string): string => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');

describe('JSON inspector helpers', () => {
  it('builds JSONPath-style child paths, quoting non-identifier keys', () => {
    expect(childPath('$', 'service')).toBe('$.service');
    expect(childPath('$', 'rate limit')).toBe('$["rate limit"]');
    expect(childPath('$.cors.origins', 0)).toBe('$.cors.origins[0]');
  });

  it('flattens scalars and empty containers with depth and a row cap', () => {
    const doc = { a: 1, b: { c: 'x', d: [true, null] }, e: {}, f: [] };
    const all = flattenJson(doc, 100);
    expect(all.leaves.map((leaf) => leaf.path)).toEqual(['$.a', '$.b.c', '$.b.d[0]', '$.b.d[1]', '$.e', '$.f']);
    expect(all.leaves.map((leaf) => leaf.type)).toEqual(['number', 'string', 'boolean', 'null', 'object', 'array']);
    expect(all.total).toBe(6);
    expect(all.maxDepth).toBe(3);
    const capped = flattenJson(doc, 2);
    expect(capped.leaves).toHaveLength(2);
    expect(capped.total).toBe(6);
  });

  it('types values', () => {
    expect(jsonTypeOf(null)).toBe('null');
    expect(jsonTypeOf([])).toBe('array');
    expect(jsonTypeOf({})).toBe('object');
    expect(jsonTypeOf('s')).toBe('string');
  });

  it('reports parse errors with line and column (AI-7)', () => {
    const bad = '{\n  "a": 1,\n  "b": }\n';
    let message = '';
    try {
      JSON.parse(bad);
    } catch (err) {
      message = (err as Error).message;
    }
    expect(jsonErrorLocation(bad, message)).toEqual({ line: 3, column: 8 });
    expect(jsonErrorLocation('{\n x', 'Unexpected token at position 3')).toEqual({ line: 2, column: 2 });
    expect(jsonErrorLocation('x', 'no location')).toEqual({ line: 1, column: 1 });
    expect(jsonErrorLocation('{"ok": true}', 'no location')).toBeNull();
  });

  it('locates the first syntax error without relying on the engine message', () => {
    expect(findJsonErrorOffset('{"a": [1, 2, 3], "b": {"c": null}}')).toBeNull();
    expect(findJsonErrorOffset('\uFEFF{"bom": "\\u00e9"}')).toBeNull();
    expect(findJsonErrorOffset('{"a": 1,}')).toBe(8);
    expect(findJsonErrorOffset('[1, 2')).toBe(5);
    expect(findJsonErrorOffset('{"a": tru}')).toBe(9);
    expect(findJsonErrorOffset('{"a": 01}')).toBe(7);
    expect(findJsonErrorOffset('{} trailing')).toBe(3);
    expect(findJsonErrorOffset('"bad \\q escape"')).toBe(6);
  });

  it('derives download names from the title, never the body', () => {
    expect(snippetFileName('Webhook verifier', 'ts')).toBe('webhook-verifier.ts');
    expect(snippetFileName('  ', 'json')).toBe('snippet.json');
    expect(snippetFileName(undefined, 'txt')).toBe('snippet.txt');
  });
});

describe('render option wiring', () => {
  const viewers = read('../src/components/viewers/index.tsx');
  const docViewers = read('../src/components/viewers/DocViewers.tsx');
  const deck = read('../src/components/viewers/SlideDeck.tsx');
  const deckCss = read('../src/components/viewers/slide-deck.css');
  const docCss = read('../src/components/viewers/doc-viewers.css');

  it('JSON opens in Raw mode and only offers Table/Tree for valid JSON', () => {
    // Raw is the default when ?json= is absent or not a known mode.
    expect(docViewers).toMatch(/const mode: JsonMode = readJsonMode\(searchParams\);/);
    expect(read('../src/lib/deepLinks.ts')).toContain("return oneOf(JSON_MODES, search.get('json')) ?? 'raw';");
    expect(docViewers).toMatch(/disabled=\{!parsed\.ok && value !== 'raw'\}/);
  });

  it('downloads are always text/plain attachments, never rendered on BASE_URL', () => {
    expect(docViewers).toMatch(/type: 'text\/plain;charset=utf-8'/);
    expect(docViewers).toMatch(/link\.download = fileName/);
    expect(docViewers).not.toMatch(/dangerouslySetInnerHTML|innerHTML/);
  });

  it('Markdown read-only uses the editorial paper with outline and reading meta', () => {
    expect(viewers).toMatch(/data-testid="markdown-readonly-viewer" className="md-paper"/);
    expect(viewers).toMatch(/<ReadingMeta content=\{content\} \/>/);
  });

  it('slides present via the Fullscreen API with an overlay fallback, thumbnails hidden from a11y', () => {
    expect(deck).toMatch(/requestFullscreen/);
    expect(deck).toMatch(/fullscreenchange/);
    expect(deck).toMatch(/aria-hidden="true" inert/);
    expect(deckCss).toMatch(/\.slides-deck\.is-presenting \{\s*position: fixed;/);
  });

  it('print output stays plain for every new surface', () => {
    expect(deckCss).toMatch(/@media print/);
    expect(docCss).toMatch(/@media print[\s\S]*\.notepad__sheet \{\s*border: 0;/);
    expect(docCss).toMatch(/@media print[\s\S]*\.md-paper__aside \{\s*display: none;/);
  });

  it('respects reduced motion', () => {
    expect(deckCss).toMatch(/prefers-reduced-motion: reduce/);
    expect(docCss).toMatch(/prefers-reduced-motion: reduce/);
  });
});

describe('diagram fit and full-height canvas', () => {
  const workspaceCss = read('../src/pages/artifact/workspace.css');
  const mediaCss = read('../src/components/viewers/media-viewers.css');
  const page = read('../src/pages/ArtifactPage.tsx');

  it('fits Excalidraw to the viewport without zooming past 100%', () => {
    expect(EXCALIDRAW_FIT_OPTIONS).toMatchObject({ fitToViewport: true, maxZoom: 1 });
  });

  it('centers Mermaid and shrinks it to the stage', () => {
    expect(mediaCss).toMatch(/grid-template-rows: minmax\(0, 1fr\)/);
    expect(mediaCss).toMatch(/\.diagram-canvas--mermaid svg \{[^}]*max-height: 100%/);
  });

  it("leaves Excalidraw's own chrome positioning to the library so controls never clip", () => {
    // Excalidraw anchors its chrome itself: `.App-menu_bottom` is `position: absolute;
    // bottom: 1rem`, and `.App-top-bar`/`.layer-ui__wrapper` already paint at
    // `--zIndex-layerUI` (4) above the dot overlay (1). Any rule touching those classes here
    // reintroduces the override that pushed the bottom zoom/undo/help bar under the clip.
    const rules = [...mediaCss.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(
      ([, selector, body]) => ({ selector: selector!.trim(), body: body ?? '' }),
    );
    const chrome = rules.filter((rule) =>
      /\.(?:App-menu|Island|App-toolbar-container|layer-ui__wrapper_[a-z-]+)\b/.test(rule.selector),
    );
    expect(chrome.map((rule) => rule.selector)).toEqual([]);
    expect(mediaCss).toMatch(/\.diagram-dots-overlay \{[^}]*z-index: 1;/);
  });

  it('renders no owner/type caption above any artifact view', () => {
    expect(workspaceCss).not.toMatch(/workspace-reader__caption/);
    expect(page).not.toMatch(/workspaceCaption|captionOwner|workspace-reader__caption/);
    expect(read('../src/pages/artifact/reader.ts')).not.toMatch(/workspaceCaption|artifactTypeLabel/);
  });

  it('HTML/React run edge to edge, and the canvas tracks the live chrome height', () => {
    expect(workspaceCss).toMatch(/\.workspace-reader\[data-reader-type='text\/html'\],\n\.workspace-reader\[data-reader-type='application\/vnd\.curio\.react'\] \{\n\s+padding: 0;/);
    expect(workspaceCss).toMatch(/height: max\(420px, calc\(100dvh - var\(--workspace-top, 3rem\)\)\)/);
    expect(page).toMatch(/--workspace-top/);
  });

  it('no longer offers a Next file shortcut', () => {
    expect(page).not.toMatch(/workspace-next-file|openNextArtifact/);
  });
});
