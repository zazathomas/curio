import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { prosemirrorJSONToYXmlFragment, yXmlFragmentToProsemirrorJSON } from 'y-prosemirror';
import {
  fragmentToMarkdown,
  markdownSchema,
  markdownToProseMirrorDocument,
  seedFragmentFromMarkdown,
} from '../src/services/markdown-collab.js';

describe('markdown-collab schema & round-trip', () => {
  it('uses TipTap StarterKit camelCase node and mark names', () => {
    const nodeNames = Object.keys(markdownSchema.nodes);
    expect(nodeNames).toEqual(
      expect.arrayContaining([
        'doc',
        'paragraph',
        'blockquote',
        'heading',
        'text',
        'bulletList',
        'orderedList',
        'listItem',
        'codeBlock',
        'horizontalRule',
        'hardBreak',
        'image',
      ]),
    );
    for (const legacy of ['bullet_list', 'ordered_list', 'list_item', 'code_block', 'horizontal_rule', 'hard_break']) {
      expect(nodeNames).not.toContain(legacy);
    }

    const markNames = Object.keys(markdownSchema.marks);
    expect(markNames).toEqual(expect.arrayContaining(['bold', 'italic', 'code', 'link', 'strike', 'underline']));
    expect(markNames).not.toContain('strong');
    expect(markNames).not.toContain('em');
  });

  it('seeds Y.XmlFragment with TipTap-compatible bulletList, orderedList, codeBlock, horizontalRule, and strike', () => {
    const source = [
      '# Plan',
      '',
      '- Alpha item',
      '- Beta item',
      '  - Nested item',
      '',
      '3. Third step',
      '4. Fourth step',
      '',
      '```ts',
      'const x = 1;',
      '```',
      '',
      '---',
      '',
      'A **bold**, _italic_, ~~struck~~, and [linked](https://example.com) paragraph.',
    ].join('\n');

    const ydoc = new Y.Doc();
    const fragment = ydoc.getXmlFragment('default');
    seedFragmentFromMarkdown(fragment, source);

    const json = yXmlFragmentToProsemirrorJSON(fragment) as {
      type: string;
      content: Array<{ type: string; attrs?: Record<string, unknown>; content?: unknown[] }>;
    };
    const topTypes = json.content.map((node) => node.type);
    expect(topTypes).toEqual([
      'heading',
      'bulletList',
      'orderedList',
      'codeBlock',
      'horizontalRule',
      'paragraph',
    ]);

    const ordered = json.content.find((node) => node.type === 'orderedList');
    expect(ordered?.attrs?.start).toBe(3);

    const codeBlock = json.content.find((node) => node.type === 'codeBlock');
    expect(codeBlock?.attrs?.language).toBe('ts');

    const roundTripped = fragmentToMarkdown(fragment);
    expect(roundTripped).toContain('- Alpha item');
    expect(roundTripped).toContain('- Nested item');
    expect(roundTripped).toContain('3. Third step');
    expect(roundTripped).toContain('4. Fourth step');
    expect(roundTripped).toContain('```ts\nconst x = 1;\n```');
    expect(roundTripped).toContain('---');
    expect(roundTripped).toContain('**bold**');
    expect(roundTripped).toContain('_italic_');
    expect(roundTripped).toContain('~~struck~~');
    expect(roundTripped).toContain('[linked](https://example.com)');
  });

  it('serializes TipTap-authored link attrs and underline marks without dropping the document', () => {
    const ydoc = new Y.Doc();
    const fragment = ydoc.getXmlFragment('default');
    const tiptapJson = {
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [
            {
              type: 'text',
              text: 'underlined',
              marks: [{ type: 'underline' }],
            },
            { type: 'text', text: ' and ' },
            {
              type: 'text',
              text: 'example',
              marks: [
                {
                  type: 'link',
                  attrs: {
                    href: 'https://example.com',
                    target: '_blank',
                    rel: 'noopener noreferrer nofollow',
                    class: null,
                    title: null,
                  },
                },
              ],
            },
          ],
        },
      ],
    };

    ydoc.transact(() => {
      prosemirrorJSONToYXmlFragment(markdownSchema, tiptapJson, fragment);
    });

    const markdown = fragmentToMarkdown(fragment);
    expect(markdown).toBe('underlined and [example](https://example.com)');
  });

  it('preserves hard breaks inside paragraphs', () => {
    const doc = markdownToProseMirrorDocument('Line one\\\nLine two');
    const para = doc.firstChild;
    expect(para?.type.name).toBe('paragraph');
    const childTypes: string[] = [];
    para?.forEach((child) => childTypes.push(child.type.name));
    expect(childTypes).toEqual(['text', 'hardBreak', 'text']);
  });
});

/**
 * QA P1 #1: a collaborative Markdown room must round-trip LaTeX and literal backslashes
 * byte-for-byte. markdown-it decodes `\,` to `,` while parsing and prosemirror-markdown doubles
 * every backslash while serializing, so both directions shield math spans and literal
 * backslashes before touching the text.
 */
function roundtrip(markdown: string): string {
  const ydoc = new Y.Doc();
  const fragment = ydoc.getXmlFragment('default');
  seedFragmentFromMarkdown(fragment, markdown);
  return fragmentToMarkdown(fragment);
}

describe('markdown-collab LaTeX and literal backslash round-trip', () => {
  it('keeps display math byte-for-byte, including \\, and \\frac', () => {
    const source = '$$\\int_0^1 x^2 \\, dx = \\frac{1}{3}$$';
    expect(roundtrip(source)).toBe(source);
    // ...and the parsed text node still carries the original bytes, not doubled backslashes.
    const doc = markdownToProseMirrorDocument(source);
    expect(doc.textContent).toBe(source);
  });

  it('keeps inline math inside a sentence', () => {
    const source = 'The variance is $\\sigma^2 = \\sum_i (x_i - \\mu)^2 / n$ for a sample.';
    expect(roundtrip(source)).toBe(source);
  });

  it('keeps multi-line display math blocks', () => {
    const source = '$$\n\\sum_{i=0}^{n} i = \\frac{n(n+1)}{2}\n$$';
    expect(roundtrip(source)).toBe(source);
  });

  it('keeps math inside bold, headings, and list items', () => {
    const source = [
      '# Energy $E = mc^2$',
      '',
      'A **bold $\\frac{1}{2}$ fraction** and `inline $code$` span.',
      '',
      '- item with $\\alpha$',
    ].join('\n');
    expect(roundtrip(source)).toBe(source);
  });

  it('never doubles a literal backslash in prose', () => {
    expect(roundtrip('Path C:\\Users\\zaza and \\int stays.')).toBe('Path C:\\Users\\zaza and \\int stays.');
    // `\\` is a CommonMark escape for one backslash; it decodes once and then stays put.
    const escaped = roundtrip('A \\\\ double backslash.');
    expect(escaped).toBe('A \\ double backslash.');
    expect(roundtrip(escaped)).toBe(escaped);
  });

  it('leaves currency, code fences, and link destinations alone', () => {
    for (const source of [
      'Cost is $5 and $10 today.',
      '```js\nconst amount = "$total$";\n```',
      '[price]($amount$)',
    ]) {
      expect(roundtrip(source)).toBe(source);
      expect(roundtrip(source)).not.toMatch(/[\uE000\uE001]/);
    }
  });

  it('is idempotent: a second round trip never drifts', () => {
    const source = [
      '$$\\int_0^1 x^2 \\, dx$$',
      '',
      '> [!NOTE]',
      '> Body with $\\beta$ math.',
      '',
      '| key | value |',
      '| --- | --- |',
      '| a | 1 |',
      '',
      '- [ ] pending item',
      '- [x] done item',
    ].join('\n');
    const once = roundtrip(source);
    expect(roundtrip(once)).toBe(once);
  });

  it('never leaks an opaque shield token into Markdown output', () => {
    const source = '$$x$$\n\nA \\int and `$y$` and $\\gamma$.';
    expect(roundtrip(source)).not.toMatch(/[\uE000\uE001]/);
  });
});

describe('markdown-collab GFM structure round-trip', () => {
  it('keeps a callout marker on its own line so the alert survives', () => {
    const source = '> [!NOTE]\n> Callout body.';
    const markdown = roundtrip(source);
    expect(markdown).toBe('> [!NOTE]\n>\n> Callout body.');
    // The blockquote holds two paragraphs: the marker line and the body.
    const doc = markdownToProseMirrorDocument(source);
    const quote = doc.firstChild;
    expect(quote?.type.name).toBe('blockquote');
    expect(quote?.childCount).toBe(2);
    expect(quote?.child(0).textContent).toBe('[!NOTE]');
    expect(quote?.child(1).textContent).toBe('Callout body.');
    // Re-seeding the serializer output adds nothing (no duplicated blank quote line).
    expect(roundtrip(markdown)).toBe(markdown);
  });

  it('keeps GFM tables and task lists intact', () => {
    const source = '| a | b |\n| --- | --- |\n| 1 | 2 |\n\n- [ ] todo\n- [x] done';
    expect(roundtrip(source)).toBe(source);
  });

  it('keeps bold, italic, links, and inline code intact next to math', () => {
    const source = 'A **bold**, _italic_, ~~struck~~, [link](https://example.com), `code`, and $x$.';
    expect(roundtrip(source)).toBe(source);
  });
});
