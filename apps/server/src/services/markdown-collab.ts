/**
 * Markdown ↔ ProseMirror ↔ Y.XmlFragment bridge for collaborative Markdown rooms.
 *
 * TipTap's collaboration extension stores a ProseMirror document in a `Y.XmlFragment`, so
 * the server needs the exact same schema to seed a room from a published Markdown version
 * and to serialize a snapshot back to Markdown. Every node and mark name here matches
 * TipTap StarterKit + Image (`bulletList`, `orderedList`, `listItem`, `codeBlock`,
 * `horizontalRule`, `hardBreak`, `bold`, `italic`, `strike`, `underline`, `code`, `link`)
 * so neither side drops content or fails deserialization.
 */

import markdownit from 'markdown-it';
import {
  Fragment,
  Schema,
  type Attrs,
  type MarkSpec,
  type Node as ProseMirrorNode,
  type NodeSpec,
} from 'prosemirror-model';
import { schema as basicSchema } from 'prosemirror-schema-basic';
import { MarkdownParser, MarkdownSerializer, defaultMarkdownSerializer } from 'prosemirror-markdown';
import { prosemirrorJSONToYXmlFragment, yXmlFragmentToProsemirrorJSON } from 'y-prosemirror';
import type * as Y from 'yjs';

const docSpec = basicSchema.spec.nodes.get('doc');
const paragraphSpec = basicSchema.spec.nodes.get('paragraph');
const blockquoteSpec = basicSchema.spec.nodes.get('blockquote');
const headingSpec = basicSchema.spec.nodes.get('heading');
const textSpec = basicSchema.spec.nodes.get('text');
const strongSpec = basicSchema.spec.marks.get('strong');
const emSpec = basicSchema.spec.marks.get('em');
const codeMarkSpec = basicSchema.spec.marks.get('code');

if (!docSpec || !paragraphSpec || !blockquoteSpec || !headingSpec || !textSpec || !strongSpec || !emSpec || !codeMarkSpec) {
  throw new Error('prosemirror-schema-basic is missing required base node/mark specs.');
}

const nodes: Record<string, NodeSpec> = {
  doc: docSpec,
  paragraph: paragraphSpec,
  blockquote: blockquoteSpec,
  heading: headingSpec,
  text: textSpec,
  bulletList: {
    content: 'listItem+',
    group: 'block',
    parseDOM: [{ tag: 'ul' }],
    toDOM: () => ['ul', 0],
  },
  orderedList: {
    content: 'listItem+',
    group: 'block',
    attrs: { start: { default: 1 }, type: { default: null } },
    parseDOM: [
      {
        tag: 'ol',
        getAttrs: (dom: unknown) => {
          const el = dom as { hasAttribute: (name: string) => boolean; getAttribute: (name: string) => string | null };
          return {
            start: el.hasAttribute('start') ? Number(el.getAttribute('start')) || 1 : 1,
            type: el.getAttribute('type'),
          };
        },
      },
    ],
    toDOM: (node) => (node.attrs.start === 1 ? ['ol', 0] : ['ol', { start: node.attrs.start }, 0]),
  },
  listItem: {
    content: 'paragraph block*',
    defining: true,
    parseDOM: [{ tag: 'li' }],
    toDOM: () => ['li', 0],
  },
  codeBlock: {
    content: 'text*',
    marks: '',
    group: 'block',
    code: true,
    defining: true,
    attrs: { language: { default: null } },
    parseDOM: [{ tag: 'pre', preserveWhitespace: 'full' }],
    toDOM: () => ['pre', ['code', 0]],
  },
  horizontalRule: {
    group: 'block',
    parseDOM: [{ tag: 'hr' }],
    toDOM: () => ['hr'],
  },
  hardBreak: {
    inline: true,
    group: 'inline',
    selectable: false,
    parseDOM: [{ tag: 'br' }],
    toDOM: () => ['br'],
  },
  /**
   * Inline images (CM-7): uploaded assets are referenced by URL, so the collaborative
   * Markdown schema must round-trip `![alt](src)` like TipTap's Image extension does.
   */
  image: {
    inline: true,
    attrs: {
      src: { default: null },
      alt: { default: null },
      title: { default: null },
      width: { default: null },
      height: { default: null },
    },
    group: 'inline',
    draggable: true,
    parseDOM: [
      {
        tag: 'img[src]',
        getAttrs: (dom: unknown) => {
          const element = dom as { getAttribute: (name: string) => string | null };
          return {
            src: element.getAttribute('src'),
            alt: element.getAttribute('alt'),
            title: element.getAttribute('title'),
          };
        },
      },
    ],
    toDOM: (node) => ['img', { src: node.attrs.src, alt: node.attrs.alt, title: node.attrs.title }],
  },
};

const marks: Record<string, MarkSpec> = {
  link: {
    attrs: {
      href: { default: null },
      title: { default: null },
      target: { default: null },
      rel: { default: null },
      class: { default: null },
    },
    inclusive: false,
    parseDOM: [
      {
        tag: 'a[href]',
        getAttrs: (dom: unknown) => {
          const element = dom as { getAttribute: (name: string) => string | null };
          return { href: element.getAttribute('href'), title: element.getAttribute('title') };
        },
      },
    ],
    toDOM: (node) => ['a', { href: node.attrs.href, title: node.attrs.title }, 0],
  },
  bold: strongSpec,
  italic: emSpec,
  code: codeMarkSpec,
  strike: {
    parseDOM: [{ tag: 's' }, { tag: 'del' }, { tag: 'strike' }],
    toDOM: () => ['s', 0],
  },
  underline: {
    parseDOM: [{ tag: 'u' }],
    toDOM: () => ['u', 0],
  },
};

/** Shared schema: TipTap StarterKit + Image compatible names for nodes and marks. */
export const markdownSchema = new Schema({ nodes, marks });

const markdownIt = markdownit('commonmark', { html: false }).enable('strikethrough');

const parser = new MarkdownParser(markdownSchema, markdownIt, {
  blockquote: { block: 'blockquote' },
  paragraph: { block: 'paragraph' },
  list_item: { block: 'listItem' },
  bullet_list: { block: 'bulletList' },
  ordered_list: {
    block: 'orderedList',
    getAttrs: (tok) => ({ start: Number(tok.attrGet('start')) || 1 }),
  },
  heading: {
    block: 'heading',
    getAttrs: (tok) => ({ level: Number(tok.tag.slice(1)) }),
  },
  code_block: { block: 'codeBlock', noCloseToken: true },
  fence: {
    block: 'codeBlock',
    getAttrs: (tok) => ({ language: tok.info.trim() || null }),
    noCloseToken: true,
  },
  hr: { node: 'horizontalRule' },
  image: {
    node: 'image',
    getAttrs: (tok) => ({
      src: tok.attrGet('src'),
      title: tok.attrGet('title') || null,
      alt: tok.children?.[0]?.content || null,
    }),
  },
  hardbreak: { node: 'hardBreak' },
  em: { mark: 'italic' },
  strong: { mark: 'bold' },
  s: { mark: 'strike' },
  link: {
    mark: 'link',
    getAttrs: (tok) => ({
      href: tok.attrGet('href'),
      title: tok.attrGet('title') || null,
    }),
  },
  code_inline: { mark: 'code', noCloseToken: true },
});

const defaultNode = (name: string) => {
  const fn = defaultMarkdownSerializer.nodes[name];
  if (!fn) throw new Error(`prosemirror-markdown is missing serializer for node "${name}".`);
  return fn;
};

const defaultMark = (name: string) => {
  const spec = defaultMarkdownSerializer.marks[name];
  if (!spec) throw new Error(`prosemirror-markdown is missing serializer for mark "${name}".`);
  return spec;
};

/**
 * Math spans and literal backslashes cannot survive a ProseMirror <-> Markdown round trip on
 * their own: markdown-it decodes `\,` to `,` while parsing, and prosemirror-markdown's text
 * serializer escapes every backslash (`\int` -> `\\int`). Both directions therefore lift those
 * runs out of the text into opaque tokens and put the original bytes back afterwards.
 */
const LITERAL_OPEN = '\uE000';
const LITERAL_CLOSE = '\uE001';
const LITERAL_TOKEN = /\uE000([0-9a-z]+)\uE001/g;
/** ASCII punctuation, the only characters a CommonMark backslash escape consumes. */
const MARKDOWN_PUNCTUATION = /[!-/:-@[-`{-~]/;
/** The GFM alert marker that must keep a line of its own inside a blockquote (M26). */
const CALLOUT_MARKER_LINE = /^\s*>\s*\[!(?:NOTE|TIP|WARNING|IMPORTANT|CAUTION|DANGER)\]\s*$/i;
/**
 * Regions whose `$` is literal text rather than a math delimiter: fenced blocks, inline code
 * spans, and link/image destinations (a URL is not prose, and markdown-it percent-encodes
 * non-ASCII bytes in it, which would mangle a token). An unclosed fence runs to the end.
 */
const LITERAL_REGION =
  /(^[ \t]*(?:```|~~~)[^\n]*\n[\s\S]*?(?:(?:^[ \t]*(?:```|~~~)[ \t]*$)|(?![\s\S])))|(`+[\s\S]*?`+)|(\]\([^)\n]*\))/gm;

/** Opaque-token table: `shield` stores a literal and returns a token, `restore` puts it back. */
class LiteralShield {
  private readonly literals: string[] = [];

  shield(literal: string): string {
    this.literals.push(literal);
    return `${LITERAL_OPEN}${(this.literals.length - 1).toString(36)}${LITERAL_CLOSE}`;
  }

  restore(text: string): string {
    if (!text.includes(LITERAL_OPEN)) return text;
    return text.replace(LITERAL_TOKEN, (token, index: string) => this.literals[parseInt(index, 36)] ?? token);
  }

  /** True when nothing was shielded, so callers can skip rebuilding an untouched tree. */
  get isEmpty(): boolean {
    return this.literals.length === 0;
  }
}

/** Read one `$$...$$` or `$...$` span starting at `start`, or null when it is not math. */
function readMathSpan(text: string, start: number): string | null {
  if (text.startsWith('$$', start)) {
    const close = text.indexOf('$$', start + 2);
    return close > start + 2 ? text.slice(start, close + 2) : null;
  }
  const close = text.indexOf('$', start + 1);
  if (close < 0) return null;
  const inner = text.slice(start + 1, close);
  // `$5 and $10` is currency, not math: TeX delimiters never hug whitespace.
  if (inner.length === 0 || inner.includes('\n') || /^\s|\s$/.test(inner)) return null;
  return text.slice(start, close + 1);
}

/** Shield math spans in plain Markdown prose (literal regions stay untouched). */
function shieldMathSpans(markdown: string, shield: LiteralShield): string {
  const out: string[] = [];
  let index = 0;
  while (index < markdown.length) {
    const span = markdown[index] === '$' ? readMathSpan(markdown, index) : null;
    if (span !== null) {
      out.push(shield.shield(span));
      index += span.length;
      continue;
    }
    out.push(markdown[index]!);
    index += 1;
  }
  return out.join('');
}

/** Shield every math span outside fenced blocks, inline code spans, and link destinations. */
function shieldMathOutsideLiteralRegions(markdown: string): { text: string; shield: LiteralShield } {
  const shield = new LiteralShield();
  let out = '';
  let last = 0;
  for (const match of markdown.matchAll(LITERAL_REGION)) {
    const start = match.index ?? 0;
    out += shieldMathSpans(markdown.slice(last, start), shield) + match[0];
    last = start + match[0].length;
  }
  out += shieldMathSpans(markdown.slice(last), shield);
  return { text: out, shield };
}

/**
 * Shield the runs a ProseMirror text node cannot round-trip verbatim: math spans, and
 * backslashes that prosemirror-markdown's `esc` would double (a literal `\` only needs
 * escaping when the next character is punctuation, where re-parsing would consume it).
 */
function shieldTextNode(text: string, shield: LiteralShield): string {
  const out: string[] = [];
  let index = 0;
  while (index < text.length) {
    const char = text[index];
    if (char === '$') {
      const span = readMathSpan(text, index);
      if (span !== null) {
        out.push(shield.shield(span));
        index += span.length;
        continue;
      }
    }
    if (char === '\\') {
      const next = text[index + 1];
      out.push(shield.shield(next === undefined || MARKDOWN_PUNCTUATION.test(next) ? '\\\\' : '\\'));
      index += 1;
      continue;
    }
    out.push(char ?? '');
    index += 1;
  }
  return out.join('');
}

/** String attributes keep their shielded tokens too, so a `$...$` in a URL is never lost. */
function restoreAttrs(attrs: Attrs, restore: (text: string) => string): Attrs | null {
  let changed = false;
  const next: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(attrs)) {
    next[key] = typeof value === 'string' ? restore(value) : value;
    if (next[key] !== value) changed = true;
  }
  return changed ? (next as Attrs) : null;
}

/** `MarkdownSerializerState.inAutolink` is `@internal`, so the published types omit it. */
function insideAutolink(state: unknown): boolean {
  return typeof state === 'object' && state !== null && (state as { inAutolink?: unknown }).inAutolink === true;
}

/** Put every shielded token back into the parsed document's text and string attributes. */
function restoreLiteralsInDocument(doc: ProseMirrorNode, restore: (text: string) => string): ProseMirrorNode {
  const restoreMarks = (marks: readonly import('prosemirror-model').Mark[]) =>
    marks.map((mark) => {
      const attrs = restoreAttrs(mark.attrs, restore);
      return attrs ? mark.type.create(attrs) : mark;
    });
  const walk = (node: ProseMirrorNode): ProseMirrorNode => {
    if (node.isText) return markdownSchema.text(restore(node.text ?? ''), restoreMarks(node.marks));
    if (node.childCount === 0) return node.type.create(restoreAttrs(node.attrs, restore) ?? node.attrs, null, node.marks);
    const children: ProseMirrorNode[] = [];
    node.forEach((child) => children.push(walk(child)));
    return node.copy(Fragment.fromArray(children));
  };
  return walk(doc);
}

/** A serializer whose text nodes shield math and literal backslashes into `shield`. */
function createSerializer(shield: LiteralShield): MarkdownSerializer {
  return new MarkdownSerializer(
    {
      blockquote: defaultNode('blockquote'),
      paragraph: defaultNode('paragraph'),
      heading: defaultNode('heading'),
      text(state, node) {
        state.text(shieldTextNode(node.text ?? '', shield), !insideAutolink(state));
      },
      bulletList(state, node) {
        state.renderList(node, '  ', () => '- ');
      },
      orderedList(state, node) {
        const start = typeof node.attrs.start === 'number' ? node.attrs.start : 1;
        const maxW = String(start + node.childCount - 1).length;
        const space = state.repeat(' ', maxW + 2);
        state.renderList(node, space, (i) => {
          const nStr = String(start + i);
          return `${state.repeat(' ', maxW - nStr.length)}${nStr}. `;
        });
      },
      listItem: defaultNode('list_item'),
      codeBlock(state, node) {
        const backticks = node.textContent.match(/`{3,}/gm);
        const longest = backticks ? [...backticks].sort((a, b) => a.length - b.length).slice(-1)[0] : undefined;
        const fence = longest ? `${longest}\`` : '```';
        const language = typeof node.attrs.language === 'string' ? node.attrs.language : '';
        state.write(`${fence}${language}\n`);
        state.text(node.textContent, false);
        state.write('\n');
        state.write(fence);
        state.closeBlock(node);
      },
      horizontalRule(state, node) {
        state.write('---');
        state.closeBlock(node);
      },
      hardBreak: defaultNode('hard_break'),
      image(state, node) {
        const src = typeof node.attrs.src === 'string' ? node.attrs.src : '';
        const alt = typeof node.attrs.alt === 'string' ? node.attrs.alt : '';
        const title = typeof node.attrs.title === 'string' ? node.attrs.title : '';
        state.write(
          `![${state.esc(alt)}](${src.replace(/[()]/g, '\\$&')}${title ? ` "${title.replace(/"/g, '\\"')}"` : ''})`,
        );
      },
    },
    {
      bold: { open: '**', close: '**', mixable: true, expelEnclosingWhitespace: true },
      italic: { open: '_', close: '_', mixable: true, expelEnclosingWhitespace: true },
      strike: { open: '~~', close: '~~', mixable: true, expelEnclosingWhitespace: true },
      underline: { open: '', close: '', mixable: true, expelEnclosingWhitespace: true },
      link: defaultMark('link'),
      code: defaultMark('code'),
    },
  );
}

/**
 * Keep GFM table rows on separate paragraphs when seeding ProseMirror (which has no
 * native table node), so each row is editable instead of collapsing onto a single line.
 */
function separateTableRowsForParsing(markdown: string): string {
  const lines = markdown.split('\n');
  const out: string[] = [];
  let inFence = false;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (/^\s*```/.test(line)) inFence = !inFence;
    out.push(line);
    if (!inFence && /^\s*\|.+\|\s*$/.test(line) && i + 1 < lines.length && /^\s*\|.+\|\s*$/.test(lines[i + 1]!)) {
      out.push('');
    }
  }
  return out.join('\n');
}

/** Rejoin consecutive `| ... |` paragraphs back into a tight GFM table on serialization. */
function tightenTableRows(markdown: string): string {
  const lines = markdown.split('\n');
  const out: string[] = [];
  let inFence = false;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (/^\s*```/.test(line)) inFence = !inFence;
    if (
      !inFence &&
      line.trim() === '' &&
      out.length > 0 &&
      /^\s*\|.+\|\s*$/.test(out[out.length - 1]!) &&
      i + 1 < lines.length &&
      /^\s*\|.+\|\s*$/.test(lines[i + 1]!)
    ) {
      continue;
    }
    out.push(line);
  }
  return out.join('\n');
}

/**
 * A GFM alert marker (`> [!NOTE]`) is only an alert while it owns its line: markdown-it turns
 * the soft break after it into a space, which collapses `> [!NOTE]` + `> body` into one
 * paragraph and stops the viewer from recognizing the callout. Give the marker its own block
 * so the line break survives the round trip, exactly once (an empty quote line means it
 * already has one).
 */
function separateCalloutMarkersForParsing(markdown: string): string {
  const lines = markdown.split('\n');
  const out: string[] = [];
  let inFence = false;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (/^\s*```/.test(line)) inFence = !inFence;
    out.push(line);
    const next = lines[i + 1];
    if (
      !inFence &&
      CALLOUT_MARKER_LINE.test(line) &&
      next !== undefined &&
      /^\s*>/.test(next) &&
      !/^\s*>\s*$/.test(next)
    ) {
      out.push('>');
    }
  }
  return out.join('\n');
}

/** Parse Markdown into a ProseMirror document with the shared schema. */
export function markdownToProseMirrorDocument(markdown: string): ProseMirrorNode {
  const prepared = separateCalloutMarkersForParsing(separateTableRowsForParsing(markdown));
  // Math is opaque to markdown-it: `\int` would come out doubled and `\,` would lose its
  // backslash, so spans are lifted into tokens and put back after the parse.
  const { text, shield } = shieldMathOutsideLiteralRegions(prepared);
  const parsed =
    parser.parse(text) ?? markdownSchema.node('doc', null, [markdownSchema.node('paragraph')]);
  // Nothing was shielded (no math, no literal backslash): keep the parsed tree as-is.
  if (shield.isEmpty) return parsed;
  return restoreLiteralsInDocument(parsed, (value) => shield.restore(value));
}

/** Serialize a ProseMirror document back to Markdown, preserving GFM syntax. */
export function proseMirrorDocumentToMarkdown(doc: ProseMirrorNode): string {
  const shield = new LiteralShield();
  const raw = createSerializer(shield).serialize(doc, { tightLists: true });
  return shield.restore(
    tightenTableRows(
      raw
        // Unescape GFM task list items inside bullet lists (`- \[ \] ` -> `- [ ] `)
        .replace(/^(\s*[-*]\s+)\\\[([ xX])\\\](\s|$)/gm, '$1[$2]$3')
        // Unescape standalone task list paragraphs (`\- \[ \] ` -> `- [ ] `)
        .replace(/^\\([-*])\s+\\\[([ xX])\\\](\s|$)/gm, '$1 [$2]$3')
        // Unescape GFM callout markers inside blockquotes (`> \[!NOTE\]` -> `> [!NOTE]`)
        .replace(/^(\s*>\s+)\\\[!(NOTE|TIP|WARNING|IMPORTANT|CAUTION)\\\]/gm, '$1[!$2]'),
    ),
  );
}

/** Seed or replace a Y.XmlFragment from Markdown text. */
export function seedFragmentFromMarkdown(fragment: Y.XmlFragment, markdown: string): void {
  const doc = markdownToProseMirrorDocument(markdown);
  fragment.doc?.transact(() => {
    if (fragment.length > 0) fragment.delete(0, fragment.length);
    prosemirrorJSONToYXmlFragment(markdownSchema, doc.toJSON(), fragment);
  }, 'server:seed');
}

/** Serialize a collaborative Markdown fragment back to Markdown for a version snapshot. */
export function fragmentToMarkdown(fragment: Y.XmlFragment): string {
  if (fragment.length === 0) return '';
  try {
    const json = yXmlFragmentToProsemirrorJSON(fragment);
    const doc = markdownSchema.nodeFromJSON(json);
    return proseMirrorDocumentToMarkdown(doc);
  } catch {
    return '';
  }
}

/** Replace a fragment's content with freshly parsed Markdown (agent interop). */
export function replaceFragmentFromMarkdown(fragment: Y.XmlFragment, markdown: string): void {
  const doc = markdownToProseMirrorDocument(markdown);
  const json = doc.toJSON();
  fragment.doc?.transact(() => {
    if (fragment.length > 0) fragment.delete(0, fragment.length);
    prosemirrorJSONToYXmlFragment(markdownSchema, json, fragment);
  }, { agent: true });
}
