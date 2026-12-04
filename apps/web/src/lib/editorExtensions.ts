import { Extension } from '@tiptap/react';
import { Plugin, PluginKey } from '@tiptap/pm/state';
import { Decoration, DecorationSet } from '@tiptap/pm/view';
import type { Node as ProseMirrorNode } from '@tiptap/pm/model';

type HljsInstance = typeof import('highlight.js').default;

let hljsCache: HljsInstance | null = null;
let hljsPromise: Promise<HljsInstance> | null = null;

function ensureHljs(): Promise<HljsInstance> {
  if (hljsCache) return Promise.resolve(hljsCache);
  if (!hljsPromise) {
    hljsPromise = import('highlight.js').then((mod) => {
      hljsCache = mod.default;
      return mod.default;
    });
  }
  return hljsPromise;
}

const HIGHLIGHT_KEY = new PluginKey<DecorationSet>('curioCodeBlockHighlight');

/**
 * Parse highlight.js HTML output (`<span class="hljs-keyword">const</span>`) into
 * flat `{ from, to, className }` spans relative to the codeBlock's text start.
 */
function parseHljsSpans(html: string): { from: number; to: number; className: string }[] {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const spans: { from: number; to: number; className: string }[] = [];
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
      const result =
        lang && hljs.getLanguage(lang)
          ? hljs.highlight(text, { language: lang, ignoreIllegals: true })
          : hljs.highlightAuto(text);
      const base = pos + 1;
      for (const span of parseHljsSpans(result.value)) {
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

/**
 * Live syntax highlighting for TipTap `codeBlock` nodes using the bundled `highlight.js`.
 */
export const CodeBlockHighlight = Extension.create({
  name: 'curioCodeBlockHighlight',
  addProseMirrorPlugins() {
    return [
      new Plugin({
        key: HIGHLIGHT_KEY,
        state: {
          init: (_, state) => buildHighlightDecorations(state.doc),
          apply(tr, old, _oldState, newState) {
            if (tr.docChanged || tr.getMeta(HIGHLIGHT_KEY)) {
              return buildHighlightDecorations(newState.doc);
            }
            return old.map(tr.mapping, tr.doc);
          },
        },
        view(editorView) {
          let destroyed = false;
          if (!hljsCache) {
            void ensureHljs().then(() => {
              if (!destroyed) {
                editorView.dispatch(editorView.state.tr.setMeta(HIGHLIGHT_KEY, true));
              }
            });
          }
          return {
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
