import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  filterCodeClasses,
  HTML_FORBID_ATTR,
  HTML_FORBID_TAGS,
  isAllowedTaskCheckbox,
  type ElementLike,
} from '../src/lib/safeDom';

/**
 * UI-1 / SEC-8: Markdown HTML sanitization is centralized in `safeDom.ts`. The policy
 * constants and per-element predicates are pure so they can be pinned here without a DOM
 * (Vitest runs in `node`); the viewer wiring is asserted at source level like the other
 * web regression suites.
 */

const webRoot = fileURLToPath(new URL('..', import.meta.url));

function read(relativePath: string): string {
  return readFileSync(`${webRoot}/${relativePath}`, 'utf8');
}

/** Plain-object stand-in for a sanitized element; mirrors the `ElementLike` surface. */
function element(
  tagName: string,
  attributes: Record<string, string> = {},
  parentElement: ElementLike | null = null,
): ElementLike {
  return {
    tagName,
    parentElement,
    getAttribute: (name: string) => (Object.hasOwn(attributes, name) ? attributes[name] : null),
  };
}

function taskCheckbox(parent: ElementLike, extra: Record<string, string> = {}): ElementLike {
  return element('INPUT', { type: 'checkbox', disabled: '', ...extra }, parent);
}

function listItem(): ElementLike {
  return element('LI');
}

describe('HTML_FORBID_TAGS / HTML_FORBID_ATTR', () => {
  it('forbids style, embed and form-control tags that could redress the app', () => {
    for (const tag of [
      'style',
      'iframe',
      'object',
      'embed',
      'form',
      'base',
      'link',
      'meta',
      'button',
      'textarea',
      'select',
      'option',
      'optgroup',
      'fieldset',
      'legend',
      'label',
      'datalist',
      'output',
      'dialog',
      'template',
    ]) {
      expect(HTML_FORBID_TAGS, tag).toContain(tag);
    }
  });

  it('forbids inline styles, ids, srcset and form-hijacking attributes', () => {
    for (const attribute of ['style', 'id', 'srcset', 'formaction', 'action', 'autofocus', 'form']) {
      expect(HTML_FORBID_ATTR, attribute).toContain(attribute);
    }
  });

  it('never lists structural Markdown attributes (align/colspan/rowspan/start/open) as forbidden', () => {
    for (const attribute of ['align', 'colspan', 'rowspan', 'start', 'open', 'checked', 'disabled', 'type']) {
      expect(HTML_FORBID_ATTR, attribute).not.toContain(attribute);
    }
    for (const tag of ['input', 'details', 'summary', 'table', 'code', 'a']) {
      expect(HTML_FORBID_TAGS, tag).not.toContain(tag);
    }
  });
});

describe('filterCodeClasses', () => {
  it('keeps only language-* tokens and drops highlight/utility classes', () => {
    expect(filterCodeClasses('language-ts hljs fixed inset-0')).toBe('language-ts');
    expect(filterCodeClasses('  language-typescript   language-c  ')).toBe('language-typescript language-c');
    expect(filterCodeClasses('LANGUAGE-Mermaid')).toBe('LANGUAGE-Mermaid');
    expect(filterCodeClasses('mermaid-figure z-50 bg-white')).toBe('');
    expect(filterCodeClasses('language-c++')).toBe('');
    expect(filterCodeClasses('')).toBe('');
    expect(filterCodeClasses(null)).toBe('');
    expect(filterCodeClasses(undefined)).toBe('');
  });
});

describe('isAllowedTaskCheckbox', () => {
  it('accepts disabled checkboxes directly inside a list item', () => {
    expect(isAllowedTaskCheckbox(taskCheckbox(listItem(), { checked: '' }))).toBe(true);
    expect(isAllowedTaskCheckbox(taskCheckbox(listItem()))).toBe(true);
  });

  it('accepts the loose-list shape marked emits: <li><p><input disabled type=checkbox>', () => {
    const paragraph = element('P', {}, listItem());
    expect(isAllowedTaskCheckbox(taskCheckbox(paragraph))).toBe(true);
  });

  it('accepts type spelling case-insensitively and attribute order independently', () => {
    expect(isAllowedTaskCheckbox(element('INPUT', { checked: '', disabled: '', type: 'CHECKBOX' }, listItem()))).toBe(true);
  });

  it('rejects enabled checkboxes, non-checkbox inputs, and inputs without a type', () => {
    expect(isAllowedTaskCheckbox(element('INPUT', { type: 'checkbox' }, listItem()))).toBe(false);
    expect(isAllowedTaskCheckbox(taskCheckbox(listItem(), { type: 'text' }))).toBe(false);
    expect(isAllowedTaskCheckbox(taskCheckbox(listItem(), { type: 'password', placeholder: 'password' }))).toBe(false);
    expect(isAllowedTaskCheckbox(element('INPUT', { disabled: '' }, listItem()))).toBe(false);
  });

  it('rejects checkboxes outside a list item', () => {
    expect(isAllowedTaskCheckbox(taskCheckbox(null))).toBe(false);
    expect(isAllowedTaskCheckbox(taskCheckbox(element('DIV')))).toBe(false);
    expect(isAllowedTaskCheckbox(taskCheckbox(element('P')))).toBe(false);
    expect(isAllowedTaskCheckbox(taskCheckbox(element('P', {}, element('DIV'))))).toBe(false);
    expect(isAllowedTaskCheckbox(taskCheckbox(element('BLOCKQUOTE', {}, listItem())))).toBe(false);
  });

  it('rejects non-input elements and lowercase foreign-namespace input', () => {
    expect(isAllowedTaskCheckbox(element('BUTTON', { type: 'checkbox', disabled: '' }, listItem()))).toBe(false);
    expect(isAllowedTaskCheckbox(taskCheckbox(listItem()))).toBe(true);
    expect(isAllowedTaskCheckbox(element('input', { type: 'checkbox', disabled: '' }, listItem()))).toBe(false);
  });
});

describe('MarkdownViewer sanitization wiring', () => {
  const safeDom = read('src/lib/safeDom.ts');
  const viewer = read('src/components/viewers/index.tsx');

  it('routes DOMPurify through safeDom.ts with the forbid lists and no id/class passthrough', () => {
    expect(safeDom).toContain('FORBID_TAGS: [...HTML_FORBID_TAGS]');
    expect(safeDom).toContain('FORBID_ATTR: [...HTML_FORBID_ATTR]');
    expect(safeDom).not.toMatch(/ADD_ATTR:[^\n]*\b(id|class)\b/);
    expect(safeDom).toContain("data-math', 'data-mermaid'");
  });

  it('removes the weaker duplicate DOMPurify pass from MarkdownViewer', () => {
    expect(viewer).not.toContain("from 'dompurify'");
    expect(viewer).not.toContain('DOMPurify.sanitize');
    expect(viewer).toContain('renderSanitizedInto(node, html, resolveImage)');
  });

  it('wraps sanitized Markdown in a stacking-isolated, contained box', () => {
    const proseClassName = /ref=\{ref\}\s+className="([^"]*)"/.exec(viewer)?.[1] ?? '';
    expect(proseClassName).toContain('prose');
    for (const utility of ['relative', 'z-0', 'isolate', '[contain:layout_style]']) {
      expect(proseClassName.split(' ').filter(Boolean), utility).toContain(utility);
    }
  });
});
