import { Extension } from '@tiptap/react';
import { Plugin, PluginKey, type Transaction } from '@tiptap/pm/state';
import { Decoration, DecorationSet } from '@tiptap/pm/view';
import type { Node as ProseMirrorNode } from '@tiptap/pm/model';
import { slugifyHeading } from './headingAnchors';
import { detectCallout } from './callouts';

type HljsInstance = typeof import('highlight.js/lib/common').default;
type HighlightSpan = { from: number; to: number; className: string };

let hljsCache: HljsInstance | null = null;
let hljsPromise: Promise<HljsInstance> | null = null;

function ensureHljs(): Promise<HljsInstance> {
  if (hljsCache) return Promise.resolve(hljsCache);
  if (!hljsPromise) {
    hljsPromise = import('highlight.js/lib/common').then((mod) => {
      hljsCache = mod.default;
      return mod.default;
    });
  }
  return hljsPromise;
}

const HIGHLIGHT_KEY = new PluginKey<DecorationSet>('curioCodeBlockHighlight');
const HEADING_ANCHORS_KEY = new PluginKey<DecorationSet>('curioHeadingAnchors');
const CALLOUT_DECORATIONS_KEY = new PluginKey<DecorationSet>('curioCalloutDecorations');

const MAX_HIGHLIGHT_CACHE = 200;
const highlightSpanCache = new Map<string, HighlightSpan[]>();

/**
 * True when a transaction's changed ranges overlap a node matching `predicate` in either the
 * old or the new document. Decoration plugins use this to `old.map(tr.mapping, tr.doc)` for
 * unrelated edits instead of rebuilding the whole decoration set on every keystroke.
 */
export function transactionTouchesNodes(
  tr: Transaction,
  oldDoc: ProseMirrorNode,
  newDoc: ProseMirrorNode,
  predicate: (node: ProseMirrorNode) => boolean,
): boolean {
  if (!tr.docChanged) return false;
  const maps = tr.mapping.maps;
  let touched = false;
  const check = (doc: ProseMirrorNode, from: number, to: number): boolean => {
    if (touched) return true;
    const start = Math.max(0, from - 1);
    const end = Math.min(doc.content.size, to + 1);
    if (start > end) return false;
    doc.nodesBetween(start, end, (node) => {
      if (touched) return false;
      if (predicate(node)) {
        touched = true;
        return false;
      }
      return undefined;
    });
    return touched;
  };
  for (let index = 0; index < maps.length && !touched; index += 1) {
    const map = maps[index]!;
    const before = tr.mapping.slice(0, index).invert();
    const rest = tr.mapping.slice(index + 1);
    map.forEach((oldStart, oldEnd, newStart, newEnd) => {
      if (touched) return;
      // `oldStart`/`oldEnd` are positions in the document after earlier steps, so map them
      // back through the inverted prefix before checking the original document.
      const oldFrom = before.map(oldStart, -1);
      const oldTo = before.map(oldEnd, 1);
      if (check(oldDoc, Math.min(oldFrom, oldTo), Math.max(oldFrom, oldTo))) return;
      const newFrom = rest.map(newStart, 1);
      const newTo = rest.map(newEnd, -1);
      check(newDoc, Math.min(newFrom, newTo), Math.max(newFrom, newTo));
    });
  }
  return touched;
}

/**
 * Parse highlight.js HTML output (`<span class="hljs-keyword">const</span>`) into
 * flat `{ from, to, className }` spans relative to the codeBlock's text start.
 */
function parseHljsSpans(html: string): HighlightSpan[] {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const spans: HighlightSpan[] = [];
  let offset = 0;

  const walk = (node: Node, inheritedClass: string | null): void => {
    if (node.nodeType === Node.TEXT_NODE) {
      const len = node.textContent?.length ?? 0;
      if (len > 0 && inheritedClass) {
        spans.push({ from: offset, to: offset + len, className: inheritedClass });
      }
      offset += len;
      return;
    }
    if (node.nodeType === Node.ELEMENT_NODE) {
      const el = node as HTMLElement;
      const cls = el.className && typeof el.className === 'string' ? el.className : inheritedClass;
      for (const child of el.childNodes) {
        walk(child, cls);
      }
    }
  };

  walk(doc.body, null);
  return spans;
}

function getCachedHighlightSpans(hljs: HljsInstance, lang: string, text: string): HighlightSpan[] {
  const cacheKey = `${lang}\0${text}`;
  const cached = highlightSpanCache.get(cacheKey);
  if (cached) return cached;
  const result =
    lang && hljs.getLanguage(lang)
      ? hljs.highlight(text, { language: lang, ignoreIllegals: true })
      : hljs.highlightAuto(text);
  const spans = parseHljsSpans(result.value);
  if (highlightSpanCache.size >= MAX_HIGHLIGHT_CACHE) {
    const oldest = highlightSpanCache.keys().next().value;
    if (oldest !== undefined) highlightSpanCache.delete(oldest);
  }
  highlightSpanCache.set(cacheKey, spans);
  return spans;
}

function hasCodeBlock(doc: ProseMirrorNode): boolean {
  let found = false;
  doc.descendants((node) => {
    if (found) return false;
    if (node.type.name === 'codeBlock') {
      found = true;
      return false;
    }
    return undefined;
  });
  return found;
}

function buildHighlightDecorations(doc: ProseMirrorNode): DecorationSet {
  const hljs = hljsCache;
  if (!hljs) return DecorationSet.empty;
  const decorations: Decoration[] = [];
  doc.descendants((node, pos) => {
    if (node.type.name !== 'codeBlock') return;
    const text = node.textContent;
    if (!text) return;
    const lang = typeof node.attrs.language === 'string' ? node.attrs.language.trim() : '';
    try {
      const base = pos + 1;
      for (const span of getCachedHighlightSpans(hljs, lang, text)) {
        if (span.from < span.to && base + span.to <= pos + 1 + text.length) {
          decorations.push(Decoration.inline(base + span.from, base + span.to, { class: span.className }));
        }
      }
    } catch {
      /* leave unhighlighted on parser failure */
    }
  });
  return DecorationSet.create(doc, decorations);
}

function isHeadingNode(node: ProseMirrorNode): boolean {
  return node.type.name === 'heading';
}

function headingDecorations(doc: ProseMirrorNode): DecorationSet {
  const seen = new Map<string, number>();
  const decorations: Decoration[] = [];
  doc.descendants((node, pos) => {
    if (node.type.name !== 'heading') return;
    const base = slugifyHeading(node.textContent) || 'section';
    const count = seen.get(base) ?? 0;
    seen.set(base, count + 1);
    const id = count === 0 ? base : `${base}-${count + 1}`;
    decorations.push(Decoration.node(pos, pos + node.nodeSize, { id }));
  });
  return DecorationSet.create(doc, decorations);
}

/**
 * TipTap extension that gives collaborative Markdown headings the same ids as the static
 * viewer, without writing attributes into the shared document. Cached in PluginState so
 * cursor moves and remote awareness updates never re-walk the document.
 */
export const HeadingAnchors = Extension.create({
  name: 'curioHeadingAnchors',
  addProseMirrorPlugins() {
    return [
      new Plugin({
        key: HEADING_ANCHORS_KEY,
        state: {
          init: (_, state) => headingDecorations(state.doc),
          apply(tr, old, oldState, newState) {
            if (!tr.docChanged) return old;
            if (!transactionTouchesNodes(tr, oldState.doc, newState.doc, isHeadingNode)) {
              return old.map(tr.mapping, tr.doc);
            }
            return headingDecorations(newState.doc);
          },
        },
        props: {
          decorations: (state) => HEADING_ANCHORS_KEY.getState(state),
        },
      }),
    ];
  },
});

function isBlockquoteNode(node: ProseMirrorNode): boolean {
  return node.type.name === 'blockquote';
}

function calloutDecorations(doc: ProseMirrorNode): DecorationSet {
  const decorations: Decoration[] = [];
  doc.descendants((node, pos) => {
    if (node.type.name !== 'blockquote') return;
    const first = node.firstChild;
    const kind = detectCallout(first ? first.textContent : '');
    if (!kind) return;
    decorations.push(Decoration.node(pos, pos + node.nodeSize, { 'data-callout': kind }));
  });
  return DecorationSet.create(doc, decorations);
}

/**
 * Adds `data-callout="<kind>"` to alert blockquotes so CSS can style them. Decoration-only:
 * the Markdown source keeps its `> [!NOTE]` line. Cached in PluginState across selection moves.
 */
export const CalloutDecorations = Extension.create({
  name: 'curioCalloutDecorations',
  addProseMirrorPlugins() {
    return [
      new Plugin({
        key: CALLOUT_DECORATIONS_KEY,
        state: {
          init: (_, state) => calloutDecorations(state.doc),
          apply(tr, old, oldState, newState) {
            if (!tr.docChanged) return old;
            if (!transactionTouchesNodes(tr, oldState.doc, newState.doc, isBlockquoteNode)) {
              return old.map(tr.mapping, tr.doc);
            }
            return calloutDecorations(newState.doc);
          },
        },
        props: {
          decorations: (state) => CALLOUT_DECORATIONS_KEY.getState(state),
        },
      }),
    ];
  },
});

/**
 * Live syntax highlighting for TipTap `codeBlock` nodes using the bundled `highlight.js`.
 * Loads `highlight.js/lib/common` on demand only once a `codeBlock` exists in the document.
 */
export const CodeBlockHighlight = Extension.create({
  name: 'curioCodeBlockHighlight',
  addProseMirrorPlugins() {
    return [
      new Plugin({
        key: HIGHLIGHT_KEY,
        state: {
          init: (_, state) => buildHighlightDecorations(state.doc),
          apply(tr, old, oldState, newState) {
            if (!tr.docChanged && !tr.getMeta(HIGHLIGHT_KEY)) return old;
            if (
              tr.docChanged &&
              !tr.getMeta(HIGHLIGHT_KEY) &&
              !transactionTouchesNodes(tr, oldState.doc, newState.doc, (node) => node.type.name === 'codeBlock')
            ) {
              return old.map(tr.mapping, tr.doc);
            }
            return buildHighlightDecorations(newState.doc);
          },
        },
        view(editorView) {
          let destroyed = false;
          let loadStarted = false;
          const maybeLoad = (doc: ProseMirrorNode): void => {
            if (hljsCache || loadStarted || !hasCodeBlock(doc)) return;
            loadStarted = true;
            void ensureHljs().then(() => {
              if (!destroyed) {
                editorView.dispatch(editorView.state.tr.setMeta(HIGHLIGHT_KEY, true));
              }
            });
          };
          maybeLoad(editorView.state.doc);
          return {
            update(view) {
              if (!hljsCache && !loadStarted) maybeLoad(view.state.doc);
            },
            destroy() {
              destroyed = true;
            },
          };
        },
        props: {
          decorations(state) {
            return HIGHLIGHT_KEY.getState(state);
          },
        },
      }),
    ];
  },
});

const PARAGRAPH_TASK_RE = /^([-*])\s+\[([ xX])\]\s*/;
const LIST_ITEM_TASK_RE = /^\[([ xX])\]\s*/;

/**
 * Continue Markdown checklists on `Enter`:
 * - Inside a `- [ ] ...` paragraph: creates a new `- [ ] ` paragraph (or clears an empty item).
 * - Inside a `bulletList > listItem` starting with `[ ] ...`: splits into a new `[ ] ` list item
 *   (or lifts out of the list when empty).
 */
export const ChecklistContinuation = Extension.create({
  name: 'curioChecklistContinuation',
  priority: 1000,
  addKeyboardShortcuts() {
    return {
      Enter: ({ editor }) => {
        const { state } = editor;
        const { selection } = state;
        if (!selection.empty) return false;
        const { $from } = selection;
        if ($from.parent.type.name !== 'paragraph') return false;

        const text = $from.parent.textContent;
        const parentStart = $from.start();
        const inListItem = $from.depth >= 2 && $from.node($from.depth - 1).type.name === 'listItem';

        // Case 1: bulletList -> listItem -> paragraph starting with "[ ] " or "[x] "
        if (inListItem) {
          const match = LIST_ITEM_TASK_RE.exec(text);
          if (!match) return false;
          const prefixLen = match[0].length;
          const rest = text.slice(prefixLen).trim();
          if (rest.length === 0) {
            // Empty checklist item: remove "[ ] " and exit the list cleanly.
            return editor
              .chain()
              .deleteRange({ from: parentStart, to: parentStart + prefixLen })
              .liftListItem('listItem')
              .run();
          }
          return editor
            .chain()
            .splitListItem('listItem')
            .insertContent('[ ] ')
            .run();
        }

        // Case 2: standalone paragraph starting with "- [ ] " or "* [ ] "
        const match = PARAGRAPH_TASK_RE.exec(text);
        if (!match) return false;
        const bullet = match[1] ?? '-';
        const prefixLen = match[0].length;
        const rest = text.slice(prefixLen).trim();
        if (rest.length === 0) {
          // Empty checklist item: clear prefix to exit the checklist.
          return editor
            .chain()
            .deleteRange({ from: parentStart, to: parentStart + prefixLen })
            .run();
        }
        return editor
          .chain()
          .splitBlock()
          .insertContent(`${bullet} [ ] `)
          .run();
      },
    };
  },
});
