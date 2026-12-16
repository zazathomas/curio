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
