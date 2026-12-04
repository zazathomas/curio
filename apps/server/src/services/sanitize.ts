/**
 * Server-side SVG sanitizer (RD-1, AGENTS.md "SVG Sanitization Gaps").
 *
 * Strips `<script>`, `<foreignObject>`, iframes/objects/embeds, event attributes,
 * `javascript:`/`data:` script URLs, external `href`/`xlink:href` (only `#fragment`
 * references survive), and external `url(...)` references in presentation attributes.
 *
 * The sanitizer works on a token stream rather than naive string replacement so nested
 * elements and attribute variants cannot slip through.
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
const EXTERNAL_URL = /^\s*(?:[a-z][a-z0-9+.-]*:|\/\/)/i;

function decodeEntities(input: string): string {
  return input
    .replace(/&#x([0-9a-f]+);?/gi, (_, hex: string) => {
      const cp = Number.parseInt(hex, 16);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    })
    .replace(/&#([0-9]+);?/g, (_, dec: string) => {
      const cp = Number.parseInt(dec, 10);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    })
    .replace(/&colon;/gi, ':')
    .replace(/&tab;/gi, '\t')
    .replace(/&newline;/gi, '\n')
    .replace(/&lpar;/gi, '(')
    .replace(/&rpar;/gi, ')');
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
    if (lower.startsWith('<!', lt) || lower.startsWith('<?', lt)) {
      const end = svg.indexOf('>', lt);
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

function hasUnsafeUrlCall(rawValue: string): boolean {
  const decoded = decodeCssEscapes(decodeEntities(rawValue));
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
  // Any attribute (style, fill, filter, clip-path, ...) may carry a url(...) reference;
  // only internal `#fragment` references are allowed.
  if (hasUnsafeUrlCall(value)) return true;
  if (name === 'style') {
    const css = decodeCssEscapes(decodeEntities(value));
    return /expression\s*\(|@import|behavior\s*:|-moz-binding/i.test(css);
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

/** Sanitize an SVG document, returning the cleaned markup and a list of removals. */
export function sanitizeSvg(input: string): SanitizeResult {
  const tokens = tokenize(input);
  const removed: string[] = [];
  const output: string[] = [];
  let skipDepth = 0;
  let skipName: string | null = null;

  for (const token of tokens) {
    if (token.kind === 'removed') {
      removed.push(token.label);
      continue;
    }
    if (token.kind === 'text') {
      if (skipDepth === 0) output.push(token.raw);
      continue;
    }
    const tag = token;
    if (skipDepth > 0) {
      if (tag.name === skipName && !tag.closing && !tag.selfClosing) skipDepth += 1;
      if (tag.name === skipName && tag.closing) skipDepth -= 1;
      if (skipDepth === 0) skipName = null;
      continue;
    }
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
  }

  let svg = output.join('');
  // Defensive: remove any script blocks that survived malformed input.
  svg = svg.replace(/<\s*script[\s\S]*?<\s*\/\s*script\s*>/gi, '');
  if (/<\s*script/i.test(svg)) {
    removed.push('<script>');
    svg = svg.replace(/<\s*script[^>]*>/gi, '');
  }
  if (EXTERNAL_URL.test(svg) && /xlink:href\s*=\s*["'](?:https?:|\/\/)/i.test(input)) {
    removed.push('external-href');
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
    if (lower.startsWith('<!', lt) || lower.startsWith('<?', lt)) {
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
