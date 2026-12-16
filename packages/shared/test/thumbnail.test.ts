import { describe, expect, it } from 'vitest';
import { extractThumbnailSource } from '../src/thumbnail.js';

describe('extractThumbnailSource (gallery live thumbnails)', () => {
  it('keeps only the top of line-based documents, cut at a line boundary', () => {
    const long = Array.from({ length: 2000 }, (_, i) => `line ${i} ${'x'.repeat(20)}`).join('\n');
    const source = extractThumbnailSource('text/plain', long);
    expect(source).not.toBeNull();
    expect(source!.length).toBeLessThanOrEqual(6000);
    expect(source!.startsWith('line 0 ')).toBe(true);
    expect(source!.endsWith('x')).toBe(true);
    expect(extractThumbnailSource('application/vnd.curio.code', 'const a = 1;\n')).toBe('const a = 1;\n');
    expect(extractThumbnailSource('text/csv', 'a,b\n1,2')).toBe('a,b\n1,2');
  });

  it('pretty-prints JSON like the reader and passes invalid JSON through', () => {
    expect(extractThumbnailSource('application/json', '{"a":1}')).toBe('{\n  "a": 1\n}');
    expect(extractThumbnailSource('application/json', '{"a":')).toBe('{"a":');
  });

  it('keeps slide 1 only', () => {
    expect(extractThumbnailSource('application/vnd.curio.slides', '# One\n\n---\n\n# Two\n')).toBe('# One');
  });

  it('slims boards to the first cards per column with counts', () => {
    const board = {
      version: 1,
      columns: [{ id: 'todo', title: 'To Do' }, { id: 'done', title: 'Done' }],
      cards: [
        ...Array.from({ length: 9 }, (_, i) => ({ id: `t${i}`, column_id: 'todo', title: `Task ${i}`, description: 'long text', tags: ['a', 'b', 'c', 'd'] })),
        { id: 'd1', column_id: 'done', title: 'Shipped', priority: 'high' },
      ],
    };
    const slim = JSON.parse(extractThumbnailSource('application/vnd.curio.board+json', JSON.stringify(board))!) as {
      cards: { id: string; tags?: string[]; description?: string }[];
      counts: Record<string, number>;
      total: number;
    };
    expect(slim.cards.filter((c) => c.id.startsWith('t'))).toHaveLength(6);
    expect(slim.counts).toEqual({ todo: 9, done: 1 });
    expect(slim.total).toBe(10);
    expect(slim.cards[0]?.tags).toEqual(['a', 'b', 'c']);
    expect(slim.cards[0]?.description).toBeUndefined();
  });

  it('drops deleted Excalidraw elements and embedded files', () => {
    const scene = {
      type: 'excalidraw',
      elements: [{ id: 'a', type: 'rectangle' }, { id: 'b', type: 'ellipse', isDeleted: true }],
      appState: { viewBackgroundColor: '#fff', zoom: { value: 3 } },
      files: { f1: { dataURL: 'data:image/png;base64,AAAA' } },
    };
    const slim = JSON.parse(extractThumbnailSource('application/vnd.excalidraw+json', JSON.stringify(scene))!) as Record<string, unknown>;
    expect((slim.elements as { id: string }[]).map((e) => e.id)).toEqual(['a']);
    expect(slim.files).toBeUndefined();
    expect(slim.appState).toEqual({ viewBackgroundColor: '#fff' });
  });

  it('returns null for empty, unparseable, oversized and sandboxed sources', () => {
    expect(extractThumbnailSource('text/markdown', '   ')).toBeNull();
    expect(extractThumbnailSource('application/vnd.curio.board+json', '{"columns":')).toBeNull();
    expect(extractThumbnailSource('application/vnd.curio.mermaid', 'graph TD\n' + 'A-->B\n'.repeat(20_000))).toBeNull();
    expect(extractThumbnailSource('text/html', '<h1>Hi</h1>')).toBeNull();
    expect(extractThumbnailSource('application/vnd.curio.react', 'export default () => null')).toBeNull();
  });
});
