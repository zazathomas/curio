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
import { extractCodeBlockLanguage } from '../src/components/viewers';

import { EXCALIDRAW_FIT_OPTIONS } from '../src/lib/diagramFit';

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

describe('diagram fit', () => {
  it('fits Excalidraw to the viewport without zooming past 100%', () => {
    expect(EXCALIDRAW_FIT_OPTIONS).toMatchObject({ fitToViewport: true, maxZoom: 1 });
  });
});

describe('Markdown Cool Atelier viewer helpers & contrast', () => {
  it('extracts a safe language label from sanitized code classes', () => {
    expect(extractCodeBlockLanguage(['language-typescript', 'hljs'])).toBe('typescript');
    expect(extractCodeBlockLanguage(['hljs', 'language-bash'])).toBe('bash');
    expect(extractCodeBlockLanguage(['language-'])).toBe('code');
    expect(extractCodeBlockLanguage(['hljs'])).toBe('code');
    expect(extractCodeBlockLanguage([])).toBe('code');
  });

  it('keeps Cool Atelier light, dark, and high-contrast paper text tokens accessible', () => {
    const css = readFileSync(fileURLToPath(new URL('../src/components/viewers/doc-viewers.css', import.meta.url)), 'utf8');

    const parseHex = (hex: string): [number, number, number] => {
      const clean = hex.replace('#', '');
      return [0, 2, 4].map((offset) => parseInt(clean.slice(offset, offset + 2), 16)) as [number, number, number];
    };
    const luminance = (hex: string): number => {
      const [r, g, b] = parseHex(hex).map((ch) => {
        const s = ch / 255;
        return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    const ratio = (fg: string, bg: string): number => {
      const [l1, l2] = [luminance(fg), luminance(bg)].sort((a, b) => b - a);
      return (l1 + 0.05) / (l2 + 0.05);
    };
    const blockTokens = (selector: string): Map<string, string> => {
      const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const match = css.match(new RegExp(`${escaped}\\s*\\{([^}]*)\\}`));
      if (!match?.[1]) throw new Error(`Missing block ${selector}`);
      const map = new Map<string, string>();
      for (const decl of match[1].replace(/\/\*[\s\S]*?\*\//g, ';').split(';')) {
        const [k, v] = decl.split(':').map((s) => s?.trim());
        if (k?.startsWith('--paper') && v) map.set(k, v);
      }
      return map;
    };

    const modes = [
      { selector: '.md-paper', min: 4.5 },
      { selector: ":root[data-theme='dark'] .md-paper", min: 4.5 },
      { selector: ":root[data-theme='high-contrast'] .md-paper", min: 7 },
    ] as const;

    for (const mode of modes) {
      const tokens = blockTokens(mode.selector);
      const paper = tokens.get('--paper')!;
      const field = tokens.get('--paper-field')!;
      const codeBg = tokens.get('--paper-code-bg')!;
      for (const key of ['--paper-ink', '--paper-soft', '--paper-muted', '--paper-lead', '--paper-accent']) {
        expect(ratio(tokens.get(key)!, paper), `${mode.selector} ${key} on paper`).toBeGreaterThanOrEqual(mode.min);
      }
      expect(ratio(tokens.get('--paper-muted')!, field), `${mode.selector} muted on field`).toBeGreaterThanOrEqual(mode.min);
      expect(ratio(tokens.get('--paper-code-ink')!, codeBg), `${mode.selector} code ink`).toBeGreaterThanOrEqual(mode.min);
    }
  });

  it('keeps Cool Atelier Plain Text and CSV tokens accessible across light, dark, and high-contrast themes', () => {
    const docCss = readFileSync(
      fileURLToPath(new URL('../src/components/viewers/doc-viewers.css', import.meta.url)),
      'utf8',
    );
    const mediaCss = readFileSync(
      fileURLToPath(new URL('../src/components/viewers/media-viewers.css', import.meta.url)),
      'utf8',
    );

    const parseHex = (hex: string): [number, number, number] => {
      const clean = hex.replace('#', '');
      return [0, 2, 4].map((offset) => parseInt(clean.slice(offset, offset + 2), 16)) as [number, number, number];
    };
    const luminance = (hex: string): number => {
      const [r, g, b] = parseHex(hex).map((ch) => {
        const s = ch / 255;
        return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    const ratio = (fg: string, bg: string): number => {
      const [l1, l2] = [luminance(fg), luminance(bg)].sort((a, b) => b - a);
      return (l1 + 0.05) / (l2 + 0.05);
    };
    const blockTokens = (css: string, selector: string, prefix: string): Map<string, string> => {
      const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const match = css.match(new RegExp(`${escaped}\\s*\\{([^}]*)\\}`));
      if (!match?.[1]) throw new Error(`Missing block ${selector}`);
      const map = new Map<string, string>();
      for (const decl of match[1].replace(/\/\*[\s\S]*?\*\//g, ';').split(';')) {
        const [k, v] = decl.split(':').map((s) => s?.trim());
        if (k?.startsWith(prefix) && v) map.set(k, v);
      }
      return map;
    };

    const noteModes = [
      { selector: '.notepad-stage', min: 4.5 },
      { selector: ":root[data-theme='dark'] .notepad-stage", min: 4.5 },
      { selector: ":root[data-theme='high-contrast'] .notepad-stage", min: 7 },
    ] as const;

    for (const mode of noteModes) {
      const t = blockTokens(docCss, mode.selector, '--note-');
      expect(ratio(t.get('--note-ink')!, t.get('--note-sheet')!), `${mode.selector} ink on sheet`).toBeGreaterThanOrEqual(mode.min);
      expect(ratio(t.get('--note-muted')!, t.get('--note-head-bg')!), `${mode.selector} muted on head`).toBeGreaterThanOrEqual(mode.min);
      expect(ratio(t.get('--note-gutter-ink')!, t.get('--note-gutter-bg')!), `${mode.selector} gutter`).toBeGreaterThanOrEqual(mode.min);
      expect(ratio(t.get('--note-accent')!, t.get('--note-sheet')!), `${mode.selector} accent on sheet`).toBeGreaterThanOrEqual(mode.min);
    }

    const csvModes = [
      { selector: '.csv-sheet', min: 4.5 },
      { selector: ":root[data-theme='dark'] .csv-sheet", min: 4.5 },
      { selector: ":root[data-theme='high-contrast'] .csv-sheet", min: 7 },
    ] as const;

    for (const mode of csvModes) {
      const t = blockTokens(mediaCss, mode.selector, '--csv-');
      expect(ratio(t.get('--csv-bar-ink')!, t.get('--csv-bar-bg')!), `${mode.selector} bar`).toBeGreaterThanOrEqual(mode.min);
      expect(ratio(t.get('--csv-badge-ink')!, t.get('--csv-badge-bg')!), `${mode.selector} badge`).toBeGreaterThanOrEqual(mode.min);
      expect(ratio(t.get('--csv-colhead-ink')!, t.get('--csv-letters-bg')!), `${mode.selector} letters`).toBeGreaterThanOrEqual(mode.min);
      expect(ratio(t.get('--csv-colhead-ink')!, t.get('--csv-gutter-bg')!), `${mode.selector} gutter`).toBeGreaterThanOrEqual(mode.min);
      expect(ratio(t.get('--csv-active-ring')!, t.get('--csv-active-bg')!), `${mode.selector} active`).toBeGreaterThanOrEqual(mode.min);
    }

    const gistModes = [
      { selector: '.gist-card', min: 4.5 },
      { selector: ":root[data-theme='dark'] .gist-card", min: 4.5 },
      { selector: ":root[data-theme='high-contrast'] .gist-card", min: 7 },
    ] as const;

    for (const mode of gistModes) {
      const t = blockTokens(docCss, mode.selector, '--gist-');
      expect(ratio(t.get('--gist-code-ink')!, t.get('--gist-code-bg')!), `${mode.selector} code ink`).toBeGreaterThanOrEqual(mode.min);
      expect(ratio(t.get('--gist-head-ink')!, t.get('--gist-head-bg')!), `${mode.selector} head ink`).toBeGreaterThanOrEqual(mode.min);
      expect(ratio(t.get('--gist-muted')!, t.get('--gist-head-bg')!), `${mode.selector} muted`).toBeGreaterThanOrEqual(mode.min);
      expect(ratio(t.get('--gist-gutter')!, t.get('--gist-gutter-bg')!), `${mode.selector} gutter`).toBeGreaterThanOrEqual(mode.min);
      expect(ratio(t.get('--gist-accent')!, t.get('--gist-accent-soft')!), `${mode.selector} accent badge`).toBeGreaterThanOrEqual(mode.min);
    }

    const jsonModes = [
      { selector: '.json-inspector', gist: '.gist-card', min: 4.5 },
      { selector: ":root[data-theme='dark'] .json-inspector", gist: ":root[data-theme='dark'] .gist-card", min: 4.5 },
      { selector: ":root[data-theme='high-contrast'] .json-inspector", gist: ":root[data-theme='high-contrast'] .gist-card", min: 7 },
    ] as const;

    for (const mode of jsonModes) {
      const g = blockTokens(docCss, mode.gist, '--gist-');
      const j = blockTokens(docCss, mode.selector, '--json-');
      const bg = g.get('--gist-code-bg')!;
      for (const key of ['--json-key', '--json-str', '--json-num', '--json-bool', '--json-null']) {
        expect(ratio(j.get(key)!, bg), `${mode.selector} ${key}`).toBeGreaterThanOrEqual(mode.min);
      }
    }
  });
});
