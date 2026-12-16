import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { Schema, type Node as ProseMirrorNode } from '@tiptap/pm/model';
import { EditorState } from '@tiptap/pm/state';
import { scrollBehaviorFor, smoothScrollBehavior } from '../src/lib/follow';
import { transactionTouchesNodes } from '../src/lib/editorExtensions';
import { CSV_SERIALIZE_DEBOUNCE_MS } from '../src/components/editors/CsvGridEditor';

/**
 * Regression coverage for the editor/viewer performance pass.
 *
 * The pure scroll-motion helper and debounce constant are exercised directly; the remaining
 * wiring assertions pin the specific perf/correctness patterns in source so a future refactor
 * cannot quietly reintroduce per-keystroke re-parses, stale closures or layout thrash.
 */

const webRoot = fileURLToPath(new URL('..', import.meta.url));

function read(relativePath: string): string {
  return readFileSync(`${webRoot}${relativePath}`, 'utf8');
}

describe('editor/viewer performance regressions', () => {
  it('defers slide preview work, skips local double-sync, and caches filmstrip slides', () => {
    const slides = read('src/components/editors/SlidesCollabEditor.tsx');
    expect(slides).toContain('useDeferredValue(value)');
    expect(slides).toContain("transaction.origin === 'local'");
    expect(slides).toContain('splitSlides(deferredValue)');

    const deck = read('src/components/viewers/SlideDeck.tsx');
    expect(deck).toContain('memo(function FilmstripSlideItem');
    expect(deck).toContain('liteHtmlCache');
    expect(deck).toContain('parseLiteHtml');
  });

  it('fixes TipTap readOnly/content loops and source-mode per-keystroke reparsing', () => {
    const tiptap = read('src/components/editors/TipTapMarkdownEditor.tsx');
    expect(tiptap).toContain('editor.setEditable(!readOnly)');
    expect(tiptap).toContain("contentType: 'markdown', emitUpdate: false");
    expect(tiptap).toContain('sourceDraftRef');
    expect(tiptap).toContain('onBlur={flushSourceDraft}');
    expect(tiptap).not.toContain("editor.commands.setContent(event.target.value, { contentType: 'markdown' })");
  });

  it('maps unaffected ProseMirror decoration sets and keeps decoration-only semantics', () => {
    const schema = new Schema({
      nodes: {
        doc: { content: 'block+' },
        paragraph: { content: 'inline*', group: 'block' },
        heading: { content: 'inline*', group: 'block', attrs: { level: { default: 1 } } },
        text: { group: 'inline' },
      },
    });
    const doc = schema.node('doc', null, [
      schema.node('paragraph', null, [schema.text('intro')]),
      schema.node('heading', { level: 1 }, [schema.text('Title')]),
      schema.node('paragraph', null, [schema.text('body')]),
    ]);
    const state = EditorState.create({ schema, doc });
    const tr = state.tr.insertText('hello world ', 1);
    let headingPos = -1;
    let headingSize = 0;
    tr.doc.descendants((node: ProseMirrorNode, pos: number) => {
      if (node.type.name === 'heading') {
        headingPos = pos;
        headingSize = node.nodeSize;
        return false;
      }
      return undefined;
    });
    expect(headingPos).toBeGreaterThanOrEqual(0);
    tr.delete(headingPos, headingPos + headingSize);
    expect(transactionTouchesNodes(tr, state.doc, tr.doc, (node) => node.type.name === 'heading')).toBe(true);

    const plain = EditorState.create({ schema, doc });
    const bodyTr = plain.tr.insertText('!', doc.content.size - 2);
    expect(transactionTouchesNodes(bodyTr, plain.doc, bodyTr.doc, (node) => node.type.name === 'heading')).toBe(
      false,
    );
    const extensions = read('src/lib/editorExtensions.ts');
    expect(extensions).toContain('export function transactionTouchesNodes');
    expect(extensions.match(/old\.map\(tr\.mapping, tr\.doc\)/g)?.length ?? 0).toBeGreaterThanOrEqual(3);
    expect(extensions).toContain('highlightSpanCache');
    const pipe = read('src/components/editors/pipeTableDecorations.ts');
    expect(pipe).toContain('old.map(tr.mapping, tr.doc)');
    expect(pipe).toContain('transactionTouchesNodes');
  });

  it('isolates collab awareness updates and respects reduced-motion scrolling', () => {
    const collab = read('src/components/editors/MarkdownCollabEditor.tsx');
    expect(collab).toContain('function MarkdownPresenceHeader');
    expect(collab).toContain('useFollowPresenter(provider');
    expect(collab).toContain('smoothScrollBehavior()');
    const outline = read('src/components/DocumentOutline.tsx');
    expect(outline).toContain('smoothScrollBehavior()');
    expect(scrollBehaviorFor(true)).toBe('auto');
    expect(scrollBehaviorFor(false)).toBe('smooth');
    expect(['auto', 'smooth']).toContain(smoothScrollBehavior());
  });

  it('caches marked/HTML, defers CSV filtering, precomputes numeric cells, and memoizes rows', () => {
    const viewers = read('src/components/viewers/index.tsx');
    expect(viewers).toContain('markedApiCache');
    expect(viewers).toContain('parseMarkdownHtml');
    expect(viewers).toContain('mathPlaceholderCache');
    expect(viewers).toContain('useDeferredValue(filter)');
    expect(viewers).toContain('new WeakMap<string[], boolean[]>()');
    expect(viewers).toContain('const CsvViewerRow = memo');
    expect(viewers).toContain('copyTimerRef');
    expect(viewers).toContain('let cancelled = false;');
  });

  it('debounces CSV serialization but flushes on blur, structure, save shortcut and unmount', () => {
    const grid = read('src/components/editors/CsvGridEditor.tsx');
    expect(CSV_SERIALIZE_DEBOUNCE_MS).toBeGreaterThan(0);
    expect(grid).toContain('scheduleFlush');
    expect(grid).toContain('flushNow');
    expect(grid).toContain('onBlur={flushNow}');
    expect(grid).toContain('onKeyDownCapture');
    expect(grid).toContain('useEffect(() => () => flushNow(), [flushNow])');
    const widths = read('src/components/viewers/useCsvColumnWidths.ts');
    expect(widths).toContain('dragFrameRef');
    expect(widths).toContain('requestAnimationFrame');
    expect(widths).toContain('onLostPointerCapture');
  });

  it('defers JSON validation and memoizes source/snippet rows with timer cleanup', () => {
    const source = read('src/components/editors/SourceEditor.tsx');
    expect(source).toContain('useDeferredValue(content)');
    expect(source).toContain('jsonDraftError(deferredContent)');
    expect(source).toContain('const SourceRow = memo');
    const docViewers = read('src/components/viewers/DocViewers.tsx');
    expect(docViewers).toContain('const SnippetLineRow = memo');
    expect(docViewers).toContain('timerRef');
    expect(docViewers).toContain('window.clearTimeout(timerRef.current)');
  });

  it('fixes BoardViewer stale closures, focus restoration, memoized rows and paint-heavy CSS', () => {
    const board = read('src/components/viewers/BoardViewer.tsx');
    expect(board).toContain('selectedCardIdRef');
    expect(board).not.toContain('[selectedCardId, setSearchParams]');
    expect(board).toContain('const BoardListRow = memo');
    expect(board).toContain('useDialogFocusRestore');
    expect(board).toContain('cancelAnimationFrame');
    const dialogs = read('src/components/viewers/BoardDialogs.tsx');
    expect(dialogs.match(/useDialogFocusRestore\(/g)?.length ?? 0).toBeGreaterThanOrEqual(2);
    const css = read('src/components/viewers/board.css');
    expect(css).not.toContain('backdrop-filter');
    expect(css).not.toMatch(/transition:[^;{}]*box-shadow/s);
    expect(css).toContain('box-shadow: var(--board-card-hover-shadow)');
  });

  it('batches Excalidraw remote scene updates incrementally, and coalesces pane/scroll layout reads', () => {
    const excalidraw = read('src/components/editors/ExcalidrawCollabEditor.tsx');
    expect(excalidraw).toContain('parsedCacheRef');
    expect(excalidraw).toContain('event.keysChanged');
    expect(excalidraw).toContain('parsedCacheRef.current.size === 0 && elementsMap.size > 0');
    expect(excalidraw).toContain('scheduleRemoteSceneUpdate');
    expect(excalidraw).toContain('requestAnimationFrame');
    expect(excalidraw).toContain("window.EXCALIDRAW_ASSET_PATH = '/vendor/excalidraw/'");

    const split = read('src/components/SplitPane.tsx');
    expect(split).toContain('requestAnimationFrame');
    expect(split).toContain('onLostPointerCapture');
    expect(split.match(/getBoundingClientRect\(\)/g)?.length ?? 0).toBe(1);

    const scroll = read('src/components/ScrollArea.tsx');
    expect(scroll).toContain('ResizeObserver');
    expect(scroll).toContain('scheduleMeasure');
    expect(scroll).toContain("addEventListener('scroll'");
    expect(scroll).toContain('requestAnimationFrame');
    expect(scroll).not.toMatch(/useEffect\(\(\) => \{\s*measure\(\);\s*\}\);/);
  });
});
