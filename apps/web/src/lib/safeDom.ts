/**
 * Sanitized DOM insertion helpers.
 *
 * Markdown, Mermaid and artifact HTML all reach the DOM only through these functions:
 * DOMPurify strips scripts/handlers/`javascript:` URLs first, the result is parsed into an
 * inert document and tightened against UI redressing (UI-1, SEC-8), then imported
 * node-by-node. No `innerHTML` / `dangerouslySetInnerHTML` sink is used anywhere in the
 * app, so even a sanitizer bypass cannot execute script.
 */

import DOMPurify, { type Config } from 'dompurify';

/**
 * Tags that never survive sanitization on top of DOMPurify's HTML profile. `<style>`,
 * `<link>`, `<meta>` and `<base>` can restyle or redirect the app shell; form controls let
 * authored content impersonate app UI. DOMPurify drops the forbidden element and keeps only
 * its text content (and nothing at all for `<style>`).
 */
export const HTML_FORBID_TAGS = [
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
] as const;

/**
 * Attributes stripped from every element. Inline styles and `id`s redress or hijack app
 * chrome; `srcset` smuggles extra image URLs; `action`/`formaction`/`form` retarget form
 * submission and `autofocus` steals focus on render.
 */
export const HTML_FORBID_ATTR = ['style', 'id', 'srcset', 'formaction', 'action', 'autofocus', 'form'] as const;

/** Attributes DOMPurify keeps on top of its HTML profile for the app's own viewers. */
const HTML_ADD_ATTR = ['target', 'open', 'data-math', 'data-mermaid'] as const;

/** The complete attribute set a surviving GFM task checkbox may carry. */
const TASK_CHECKBOX_ATTRS: ReadonlySet<string> = new Set(['type', 'disabled', 'checked']);

const LANGUAGE_CLASS = /^language-[a-z0-9_-]+$/i;

/**
 * Structural view of a sanitized element. A DOM `Element` satisfies it, and unit tests
 * (which run without a DOM) can pass plain objects.
 */
export interface ElementLike {
  readonly tagName: string;
  getAttribute(name: string): string | null;
  readonly parentElement: ElementLike | null;
}

/**
 * Keep only `language-*` tokens, the convention `marked` and highlight.js use to name a
 * grammar. Every other class on a `<code>` element is dropped so Tailwind utilities such as
 * `fixed inset-0 z-50` cannot redress artifact content.
 */
export function filterCodeClasses(value: string | null | undefined): string {
  if (!value) return '';
  return value
    .split(/\s+/)
    .filter((token) => LANGUAGE_CLASS.test(token))
    .join(' ');
}

/**
 * A read-only GFM task checkbox: `<input type="checkbox" disabled>` whose parent is an
 * `<li>`, or a `<p>` inside an `<li>` (the shape `marked` emits for `- [ ] task` items).
 * Every other `<input>` — enabled checkboxes, text fields, password prompts — is removed.
 *
 * Tag names are compared case-sensitively: HTML elements in an HTML document always report
 * an uppercase `tagName`, while a foreign-namespace `<input>` keeps its lowercase spelling
 * and is rejected.
 */
export function isAllowedTaskCheckbox(element: ElementLike): boolean {
  if (element.tagName !== 'INPUT') return false;
  if (element.getAttribute('type')?.toLowerCase() !== 'checkbox') return false;
  if (element.getAttribute('disabled') === null) return false;
  const parent = element.parentElement;
  if (!parent) return false;
  if (parent.tagName === 'LI') return true;
  return parent.tagName === 'P' && parent.parentElement?.tagName === 'LI';
}

/** DOMPurify options for HTML produced by the app's own Markdown/HTML viewers. */
function markdownHtmlPolicy(): Config {
  return {
    USE_PROFILES: { html: true },
    FORBID_TAGS: [...HTML_FORBID_TAGS],
    FORBID_ATTR: [...HTML_FORBID_ATTR],
    // `open` keeps authored <details> expanded. `target`/`rel` are narrowed to <a> and
    // `data-math`/`data-mermaid` are the KaTeX/Mermaid placeholders the viewers replace.
    ADD_ATTR: [...HTML_ADD_ATTR],
  };
}

/**
 * Apply the rules DOMPurify's configuration cannot express per element: classes survive
 * only as `language-*` on `<code>`, `target`/`rel` survive only on `<a>`, and `<input>`
 * survives only as a read-only task checkbox reduced to `type`/`disabled`/`checked`.
 * Runs on the inert `DOMParser` document before anything is imported into the page.
 */
function tightenMarkdownHtml(root: Element): void {
  for (const element of Array.from(root.querySelectorAll('[class]'))) {
    const kept = element.tagName === 'CODE' ? filterCodeClasses(element.getAttribute('class')) : '';
    if (kept) element.setAttribute('class', kept);
    else element.removeAttribute('class');
  }
  for (const element of Array.from(root.querySelectorAll('[target], [rel]'))) {
    if (element.tagName === 'A') continue;
    element.removeAttribute('target');
    element.removeAttribute('rel');
  }
  for (const input of Array.from(root.querySelectorAll('input'))) {
    if (!isAllowedTaskCheckbox(input)) {
      input.remove();
      continue;
    }
    const wasChecked = input.getAttribute('checked') !== null;
    for (const attribute of Array.from(input.attributes)) {
      if (!TASK_CHECKBOX_ATTRS.has(attribute.name)) input.removeAttribute(attribute.name);
    }
    // Normalize the survivors to the exact shape `marked` emits: `checked` only when authored.
    input.setAttribute('type', 'checkbox');
    input.setAttribute('disabled', '');
    if (wasChecked) input.setAttribute('checked', '');
  }
}

export function sanitizedNodes(html: string, resolveImage?: (src: string) => string): Node[] {
  const clean = DOMPurify.sanitize(html, markdownHtmlPolicy());
  const parsed = new DOMParser().parseFromString(clean, 'text/html');
  tightenMarkdownHtml(parsed.body);
  if (resolveImage) {
    for (const image of parsed.body.querySelectorAll('img[src]')) {
      const src = image.getAttribute('src');
      if (src) image.setAttribute('src', resolveImage(src));
    }
  }
  return Array.from(parsed.body.childNodes).map((node) => document.importNode(node, true));
}

/** Replace a container's children with sanitized nodes. */
export function renderSanitizedInto(container: Element, html: string, resolveImage?: (src: string) => string): void {
  container.replaceChildren(...sanitizedNodes(html, resolveImage));
}

/**
 * Mermaid output is SVG; parse it as `image/svg+xml` after DOMPurify's SVG profile and
 * import the resulting node.
 */
export function sanitizedSvgNode(svg: string): SVGElement | null {
  const clean = DOMPurify.sanitize(svg, {
    USE_PROFILES: { svg: true, svgFilters: true },
    FORBID_TAGS: ['script', 'foreignObject'],
  });
  const parsed = new DOMParser().parseFromString(clean, 'image/svg+xml');
  const root = parsed.documentElement;
  if (!root || root.nodeName === 'parsererror') return null;
  // SAFETY: DOMParser in `image/svg+xml` mode always yields an Element whose nodeName is the
  // root SVG tag here; `document.importNode` preserves that node type.
  return document.importNode(root, true) as unknown as SVGElement;
}
