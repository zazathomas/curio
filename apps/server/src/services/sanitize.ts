/**
 * Server-side SVG sanitizer (RD-1, AGENTS.md "SVG Sanitization Gaps").
 *
 * Strips `<script>`, `<foreignObject>`, iframes/objects/embeds, event attributes,
 * `javascript:`/`data:` script URLs, external `href`/`xlink:href` (only `#fragment`
 * references survive), `<?xml-stylesheet?>` processing instructions, and unsafe CSS:
 * external `url(...)` references in presentation attributes, plus `@import`, non-fragment
 * `url(...)`, `expression()`, `behavior:`/`-moz-binding:` and script-bearing URL schemes
 * inside `<style>` elements.
 *
 * The sanitizer works on a token stream rather than naive string replacement so nested
 * elements and attribute variants cannot slip through. Every removal is reported in
 * `SanitizeResult.removed`; nothing is reported that was not actually stripped.
 */

export interface SanitizeResult {
  svg: string;
  removed: string[];
}

const DROPPED_ELEMENTS = new Set([
  'script',
  'foreignobject',
  'iframe',
  'object',
  'embed',
  'base',
  'link',
  'meta',
  'handler',
  'listener',
  'annotation-xml',
  'set',
  'animate',
]);

const URL_ATTRIBUTES = new Set([
  'href',
  'xlink:href',
  'src',
  'srcset',
  'xlink:show',
  'action',
  'formaction',
  'poster',
  'background',
  'data',
  'codebase',
]);

const DANGEROUS_URL = /^\s*(javascript|vbscript|data)\s*:/i;

/** At-rules that pull in an external resource; the whole rule is dropped. */
const DANGEROUS_AT_RULE = /^@(import|document)\b/i;
/** CSS functions that execute script (legacy IE) or fetch a URL argument. */
const DANGEROUS_CSS_FUNCTION = /(expression|image-set|-webkit-image-set)\s*\(/i;
/** Legacy properties that bind a script/XBL URL to an element; the declaration is dropped. */
const DANGEROUS_CSS_PROPERTY = /^(?:-ms-)?behavior$|^-moz-binding$/i;
/** Script-bearing URL schemes anywhere in a declaration value. */
const DANGEROUS_CSS_SCHEME = /(javascript|vbscript|data)\s*:/i;
const XML_STYLESHEET_PI = /^<\?xml-stylesheet(?=[\s?])/i;

function codePoint(cp: number): string {
  return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
}

const NAMED_ENTITIES: Record<string, string> = {
  colon: ':',
  tab: '\t',
  newline: '\n',
  lpar: '(',
  rpar: ')',
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
};

/**
 * Decode XML character references and named entities in a single pass. Each match is
 * replaced exactly once, so `&amp;#35;` becomes `&#35;` (a relative URL to a browser)
 * and never a second-pass `#`.
 */
function decodeEntities(input: string): string {
  return input.replace(
    /&#x([0-9a-f]+);?|&#([0-9]+);?|&(colon|tab|newline|lpar|rpar|amp|lt|gt|quot|apos);/gi,
    (_match, hex: string | undefined, dec: string | undefined, named: string | undefined): string => {
      if (hex) return codePoint(Number.parseInt(hex, 16));
      if (dec) return codePoint(Number.parseInt(dec, 10));
      return NAMED_ENTITIES[named!.toLowerCase()] ?? '';
    },
  );
}

function decodeCssEscapes(input: string): string {
  return input.replace(/\\([0-9a-fA-F]{1,6})\s?/g, (_, hex: string) => {
    const cp = Number.parseInt(hex, 16);
    return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
  });
}

interface TagToken {
  kind: 'tag';
  name: string;
  attributes: string;
  selfClosing: boolean;
  closing: boolean;
  raw: string;
}

interface TextToken {
  kind: 'text';
  raw: string;
}

interface RemovedToken {
  kind: 'removed';
  label: string;
}

type Token = TagToken | TextToken | RemovedToken;

function tokenize(svg: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  const lower = svg.toLowerCase();
  while (i < svg.length) {
    const lt = svg.indexOf('<', i);
    if (lt === -1) {
      tokens.push({ kind: 'text', raw: svg.slice(i) });
      break;
    }
    if (lt > i) tokens.push({ kind: 'text', raw: svg.slice(i, lt) });
    if (lower.startsWith('<!--', lt)) {
      const end = lower.indexOf('-->', lt + 4);
      i = end === -1 ? svg.length : end + 3;
      continue;
    }
    if (lower.startsWith('<![cdata[', lt)) {
      const end = lower.indexOf(']]>', lt + 9);
      tokens.push({ kind: 'removed', label: '<![cdata[' });
      i = end === -1 ? svg.length : end + 3;
      continue;
    }
    if (lower.startsWith('<?', lt)) {
      // A processing instruction ends at `?>`, never at a bare `>`. An unterminated one
      // swallows the rest of the document in an XML parser, so drop everything after it.
      if (XML_STYLESHEET_PI.test(lower.slice(lt, lt + 32))) {
        tokens.push({ kind: 'removed', label: '<?xml-stylesheet?>' });
      }
      const close = lower.indexOf('?>', lt + 2);
      if (close === -1) tokens.push({ kind: 'removed', label: 'unclosed-processing-instruction' });
      i = close === -1 ? svg.length : close + 2;
      continue;
    }
    if (lower.startsWith('<!', lt)) {
      const end = findTagEnd(svg, lt);
      i = end === -1 ? svg.length : end + 1;
      continue;
    }
    const end = findTagEnd(svg, lt);
    if (end === -1) {
      // Fail closed on unclosed tags/quotes rather than emitting raw markup.
      tokens.push({ kind: 'removed', label: 'unclosed-tag' });
      break;
    }
    const raw = svg.slice(lt, end + 1);
    const parsed = parseTag(raw);
    if (parsed) tokens.push(parsed);
    i = end + 1;
  }
  return tokens;
}

/** Find the closing `>` of a tag, skipping quoted attribute values. */
function findTagEnd(svg: string, start: number): number {
  let quote: string | null = null;
  for (let i = start + 1; i < svg.length; i++) {
    const ch = svg[i];
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '>') return i;
  }
  return -1;
}

function parseTag(raw: string): TagToken | null {
  const match = raw.match(/^<\s*(\/)?\s*([A-Za-z][A-Za-z0-9:._-]*)([\s\S]*?)(\/)?>$/);
  if (!match) return null;
  return {
    kind: 'tag',
    name: (match[2] ?? '').toLowerCase(),
    attributes: match[3] ?? '',
    selfClosing: Boolean(match[4]),
    closing: Boolean(match[1]),
    raw,
  };
}

interface Attribute {
  name: string;
  value: string;
  raw: string;
}

function parseAttributes(source: string): Attribute[] {
  const attributes: Attribute[] = [];
  const re = /([A-Za-z_:][-A-Za-z0-9_:.]*)\s*(?:=\s*("([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;
  let match: RegExpExecArray | null = re.exec(source);
  while (match) {
    const name = (match[1] ?? '').toLowerCase();
    const value = match[3] ?? match[4] ?? match[5] ?? '';
    attributes.push({ name, value, raw: match[0] });
    match = re.exec(source);
  }
  return attributes;
}

function stripAsciiControlAndSpace(input: string): string {
  let out = '';
  for (let i = 0; i < input.length; i++) {
    if (input.charCodeAt(i) > 0x20) out += input[i];
  }
  return out;
}

/** `decoded` must already have entities and CSS escapes expanded. */
function hasUnsafeUrlCall(decoded: string): boolean {
  if (!/url\s*\(/i.test(decoded)) return false;
  let matched = false;
  for (const match of decoded.matchAll(/url\s*\(([^)]*)\)/gi)) {
    matched = true;
    const inner = stripAsciiControlAndSpace(match[1] ?? '').replace(/^['"]|['"]$/g, '').trim();
    if (!inner.startsWith('#')) return true;
  }
  // Unclosed `url(` fails closed.
  if (!matched) return true;
  // Also ensure no trailing unclosed `url(` follows a valid `url(#id)`.
  const stripped = decoded.replace(/url\s*\([^)]*\)/gi, '');
  return /url\s*\(/i.test(stripped);
}

function isDangerousAttribute(attribute: Attribute): boolean {
  const { name, value } = attribute;
  if (name.startsWith('on')) return true;
  const decoded = decodeCssEscapes(decodeEntities(value));
  // Any attribute (style, fill, filter, clip-path, ...) may carry a url(...) reference;
  // only internal `#fragment` references are allowed.
  if (hasUnsafeUrlCall(decoded)) return true;
  if (name === 'style') {
    return /expression\s*\(|@import|behavior\s*:|-moz-binding/i.test(decoded);
  }
  if (URL_ATTRIBUTES.has(name)) {
    const cleaned = stripAsciiControlAndSpace(decodeEntities(value)).trim();
    if (DANGEROUS_URL.test(cleaned)) return true;
    // Only internal fragment references are allowed.
    return !cleaned.startsWith('#');
  }
  if (name === 'target') return value === '_top' || value === '_parent';
  return false;
}

interface CssSegment {
  /** Verbatim text, comments included. */
  raw: string;
  /** The same text with comments replaced by a space, which is how a CSS tokenizer sees them. */
  test: string;
}

/**
 * Split CSS into `;`/`{`/`}`-delimited segments. Strings, comments, and parentheses are
 * tracked so a `;` inside `url(a;b)` or `content:";"` never splits a declaration.
 */
function splitCssSegments(css: string): CssSegment[] {
  const segments: CssSegment[] = [];
  let raw = '';
  let test = '';
  let parens = 0;
  const flush = (): void => {
    segments.push({ raw, test });
    raw = '';
    test = '';
  };
  let i = 0;
  while (i < css.length) {
    const ch = css.charAt(i);
    if (ch === '/' && css.charAt(i + 1) === '*') {
      const end = css.indexOf('*/', i + 2);
      const stop = end === -1 ? css.length : end + 2;
      raw += css.slice(i, stop);
      test += ' ';
      i = stop;
      continue;
    }
    if (ch === '"' || ch === "'") {
      let j = i + 1;
      while (j < css.length && css.charAt(j) !== ch) {
        if (css.charAt(j) === '\\') j += 1;
        j += 1;
      }
      if (j < css.length) j += 1;
      raw += css.slice(i, j);
      test += css.slice(i, j);
      i = j;
      continue;
    }
    if (ch === '(') parens += 1;
    else if (ch === ')') parens = Math.max(0, parens - 1);
    const isBoundary = ch === '{' || ch === '}' || (ch === ';' && parens === 0);
    if (!isBoundary) {
      raw += ch;
      test += ch;
      i += 1;
      continue;
    }
    if (ch === ';') {
      raw += ';';
      test += ';';
      flush();
    } else {
      flush();
      segments.push({ raw: ch, test: ch });
    }
    i += 1;
  }
  flush();
  return segments;
}

/** Why a CSS segment must be dropped, or null when it can stay. */
function cssSegmentDanger(segment: CssSegment): string | null {
  const trimmed = segment.test.trim();
  if (trimmed === '') return null;
  if (trimmed.startsWith('@')) {
    const atRule = DANGEROUS_AT_RULE.exec(trimmed);
    return atRule ? `style:@${atRule[1]!.toLowerCase()}` : null;
  }
  const colon = trimmed.indexOf(':');
  const property = (colon === -1 ? '' : trimmed.slice(0, colon)).trim();
  if (DANGEROUS_CSS_PROPERTY.test(property)) return `style:${property.toLowerCase()}`;
  // `url(...)` is checked both with comments intact (a comment inside the argument is part
  // of the URL a browser fetches) and with comments as separators (`url/**/(...)`).
  if (hasUnsafeUrlCall(segment.raw) || hasUnsafeUrlCall(segment.test)) return 'style:url()';
  const fn = DANGEROUS_CSS_FUNCTION.exec(segment.test);
  if (fn) return `style:${fn[1]!.toLowerCase()}()`;
  if (DANGEROUS_CSS_SCHEME.test(segment.test)) return 'style:unsafe-scheme';
  return null;
}

function encodeXmlText(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/]]>/g, ']]&gt;');
}

/**
 * Scrub the text content of a `<style>` element. Entities and CSS escapes are decoded
 * before matching because the browser expands both before its CSS parser runs. A block
 * with nothing unsafe is emitted byte-for-byte; otherwise the scrubbed text is emitted
 * with XML text re-escaped.
 */
function scrubStyleText(text: string): { css: string; removed: string[] } {
  const decoded = decodeCssEscapes(decodeEntities(text));
  const removed = new Set<string>();
  const kept: string[] = [];
  for (const segment of splitCssSegments(decoded)) {
    const danger = cssSegmentDanger(segment);
    if (danger) removed.add(danger);
    else kept.push(segment.raw);
  }
  if (removed.size === 0) return { css: text, removed: [] };
  return { css: encodeXmlText(kept.join('')), removed: [...removed] };
}

/** Sanitize an SVG document, returning the cleaned markup and a list of removals. */
export function sanitizeSvg(input: string): SanitizeResult {
  const tokens = tokenize(input);
  const removed: string[] = [];
  const output: string[] = [];
  let skipDepth = 0;
  let skipName: string | null = null;
  // A browser concatenates every descendant text node of <style> into one stylesheet, so
  // the text is buffered in full and scrubbed as a unit. Markup tokens inside it are
  // dropped: they are not CSS, and keeping them would let a construct such as
  // `@imp<b>ort` be split across text nodes to dodge per-token scrubbing.
  let styleDepth = 0;
  let styleText = '';
  const flushStyle = (): void => {
    if (styleText === '') return;
    const scrubbed = scrubStyleText(styleText);
    output.push(scrubbed.css);
    removed.push(...scrubbed.removed);
    styleText = '';
  };

  for (const token of tokens) {
    if (token.kind === 'removed') {
      removed.push(token.label);
      continue;
    }
    if (skipDepth > 0) {
      if (token.kind === 'tag') {
        if (token.name === skipName && !token.closing && !token.selfClosing) skipDepth += 1;
        if (token.name === skipName && token.closing) skipDepth -= 1;
        if (skipDepth === 0) skipName = null;
      }
      continue;
    }
    if (styleDepth > 0) {
      if (token.kind === 'text') {
        styleText += token.raw;
        continue;
      }
      if (token.name === 'style') {
        if (token.closing && styleDepth === 1) {
          flushStyle();
          output.push('</style>');
          styleDepth = 0;
        } else {
          styleDepth += token.closing ? -1 : token.selfClosing ? 0 : 1;
          removed.push(`style-embedded:${token.closing ? '</' : '<'}style>`);
        }
        continue;
      }
      if (DROPPED_ELEMENTS.has(token.name)) {
        removed.push(`<${token.name}>`);
        if (!token.closing && !token.selfClosing) {
          skipDepth = 1;
          skipName = token.name;
        }
        continue;
      }
      removed.push(`style-embedded:${token.closing ? '</' : '<'}${token.name}>`);
      continue;
    }
    if (token.kind === 'text') {
      output.push(token.raw);
      continue;
    }
    const tag = token;
    if (DROPPED_ELEMENTS.has(tag.name)) {
      removed.push(`<${tag.name}>`);
      if (!tag.closing && !tag.selfClosing) {
        skipDepth = 1;
        skipName = tag.name;
      }
      continue;
    }
    if (tag.closing) {
      output.push(`</${tag.name}>`);
      continue;
    }
    const attributes = parseAttributes(tag.attributes);
    const kept: Attribute[] = [];
    for (const attribute of attributes) {
      if (isDangerousAttribute(attribute)) {
        removed.push(`@${attribute.name}`);
        continue;
      }
      kept.push(attribute);
    }
    if (kept.length === attributes.length) {
      output.push(tag.raw);
    } else {
      const attrText = kept.length > 0 ? ` ${kept.map((attribute) => attribute.raw).join(' ')}` : '';
      output.push(`<${tag.name}${attrText}${tag.selfClosing ? ' /' : ''}>`);
    }
    if (tag.name === 'style' && !tag.selfClosing) styleDepth = 1;
  }
  // An unclosed <style> still has its buffered text scrubbed; the well-formedness check
  // reports the missing end tag separately.
  flushStyle();

  let svg = output.join('');
  // Defensive: remove any script blocks that survived malformed input.
  svg = svg.replace(/<\s*script[\s\S]*?<\s*\/\s*script\s*>/gi, '');
  if (/<\s*script/i.test(svg)) {
    removed.push('<script>');
    svg = svg.replace(/<\s*script[^>]*>/gi, '');
  }
  return { svg, removed: [...new Set(removed)] };
}

/** True when the sanitizer had to strip anything. */
export function isSvgDirty(input: string): boolean {
  return sanitizeSvg(input).removed.length > 0;
}

export type SvgWellFormedResult = { ok: true } | { ok: false; message: string };

/**
 * Lightweight XML tag-nesting and well-formedness check for SVG markup.
 * Self-closing tags (`<rect .../>`, `<path .../>`, `<circle .../>`) do not push onto
 * the nesting stack, while unclosed/mismatched tags or unclosed `<` syntax fail cleanly.
 */
export function validateSvgWellFormedness(svg: string, removed: readonly string[] = []): SvgWellFormedResult {
  if (removed.includes('unclosed-tag')) {
    return { ok: false, message: 'SVG contains an unclosed tag or attribute quote.' };
  }
  const stack: string[] = [];
  let sawSvg = false;
  let i = 0;
  const lower = svg.toLowerCase();

  while (i < svg.length) {
    const lt = svg.indexOf('<', i);
    if (lt === -1) break;
    if (lower.startsWith('<!--', lt)) {
      const end = lower.indexOf('-->', lt + 4);
      if (end === -1) return { ok: false, message: 'SVG contains an unclosed XML comment.' };
      i = end + 3;
      continue;
    }
    if (lower.startsWith('<![cdata[', lt)) {
      const end = lower.indexOf(']]>', lt + 9);
      if (end === -1) return { ok: false, message: 'SVG contains an unclosed CDATA section.' };
      i = end + 3;
      continue;
    }
    if (lower.startsWith('<?', lt)) {
      const end = lower.indexOf('?>', lt + 2);
      if (end === -1) return { ok: false, message: 'SVG contains an unclosed processing instruction.' };
      i = end + 2;
      continue;
    }
    if (lower.startsWith('<!', lt)) {
      const end = findTagEnd(svg, lt);
      if (end === -1) return { ok: false, message: 'SVG contains an unclosed XML declaration.' };
      i = end + 1;
      continue;
    }
    const end = findTagEnd(svg, lt);
    if (end === -1) {
      return { ok: false, message: 'SVG contains an unclosed tag or attribute quote.' };
    }
    const raw = svg.slice(lt, end + 1);
    const tag = parseTag(raw);
    if (!tag || (tag.closing && tag.selfClosing)) {
      return { ok: false, message: `SVG contains malformed tag syntax near "${raw.slice(0, 60)}".` };
    }
    if (tag.closing) {
      if (stack.length === 0) {
        return { ok: false, message: `Unexpected closing tag </${tag.name}> with no matching opening tag.` };
      }
      const top = stack.pop()!;
      if (top !== tag.name) {
        return { ok: false, message: `Mismatched closing tag </${tag.name}>; expected </${top}>.` };
      }
    } else {
      if (tag.name === 'svg') sawSvg = true;
      if (!tag.selfClosing) stack.push(tag.name);
    }
    i = end + 1;
  }

  if (stack.length > 0) {
    const unclosed = stack[stack.length - 1]!;
    return { ok: false, message: `Unclosed SVG tag <${unclosed}>.` };
  }
  if (!sawSvg) {
    return { ok: false, message: 'SVG content must contain a valid <svg> element.' };
  }
  return { ok: true };
}
