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
