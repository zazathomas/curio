/**
 * GFM pipe-table readability for the Markdown editors (P2 #10).
 *
 * Neither editor has a ProseMirror table node: the shared schema is TipTap StarterKit + Image,
 * and the collaborative room is seeded server-side with each pipe-table row as its own paragraph
 * (`markdown-collab.ts`). That keeps the Markdown lossless, but in edit mode those rows read as
 * plain prose. These are decoration-only: a paragraph that is a pipe-table row gets a class the
 * editor styles as monospace, and the shared document never changes.
 */

import { Extension } from '@tiptap/react';
import { Plugin, PluginKey } from '@tiptap/pm/state';
import { Decoration, DecorationSet } from '@tiptap/pm/view';
import type { Node as ProseMirrorNode } from '@tiptap/pm/model';
import { transactionTouchesNodes } from '../../lib/editorExtensions';

export const PIPE_TABLE_ROW_CLASS = 'curio-pipe-row';
export const PIPE_TABLE_DELIMITER_CLASS = 'curio-pipe-delimiter';

/** `| --- | :---: |` — the line that turns the rows around it into a table. */
const DELIMITER_ROW_RE = /^\|?[ \t]*:?-{3,}:?[ \t]*(?:\|[ \t]*:?-{3,}:?[ \t]*)*\|?$/;
/** `| a | b |` — a leading pipe is what separates a table row from prose that contains one. */
const PIPE_ROW_RE = /^\|.*\|?$/;

/** `delimiter` for the separator line, `row` for a bordered row line, `null` for prose. */
export function pipeTableRowKind(text: string): 'delimiter' | 'row' | null {
  const trimmed = text.trim();
  if (trimmed.length === 0) return null;
  if (DELIMITER_ROW_RE.test(trimmed)) return 'delimiter';
  if (trimmed.length > 1 && PIPE_ROW_RE.test(trimmed)) return 'row';
  return null;
}

function pipeTableDecorations(doc: ProseMirrorNode): DecorationSet {
  const decorations: Decoration[] = [];
  doc.descendants((node, pos) => {
    if (node.type.name !== 'paragraph' || node.childCount === 0) return;
    const kind = pipeTableRowKind(node.textContent);
    if (kind === null) return;
    decorations.push(
      Decoration.node(pos, pos + node.nodeSize, {
        class: kind === 'delimiter' ? PIPE_TABLE_DELIMITER_CLASS : PIPE_TABLE_ROW_CLASS,
      }),
    );
  });
  return DecorationSet.create(doc, decorations);
}

const PIPE_TABLE_KEY = new PluginKey<DecorationSet>('curioPipeTableDecorations');

/**
 * Marks pipe-table paragraphs for styling. Decoration-only and cached in PluginState, so typing
 * and remote awareness updates never rewrite the shared Yjs document.
 */
export const PipeTableDecorations = Extension.create({
  name: 'curioPipeTableDecorations',
  addProseMirrorPlugins() {
    return [
      new Plugin({
        key: PIPE_TABLE_KEY,
        state: {
          init: (_, state) => pipeTableDecorations(state.doc),
          apply(tr, old, oldState, newState) {
            if (!tr.docChanged) return old;
            const affectsPipeTable = (node: ProseMirrorNode): boolean =>
              node.type.name === 'paragraph' && pipeTableRowKind(node.textContent) !== null;
            if (!transactionTouchesNodes(tr, oldState.doc, newState.doc, affectsPipeTable)) {
              return old.map(tr.mapping, tr.doc);
            }
            return pipeTableDecorations(newState.doc);
          },
        },
        props: {
          decorations: (state) => PIPE_TABLE_KEY.getState(state),
        },
      }),
    ];
  },
});
