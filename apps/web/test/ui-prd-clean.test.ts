import { globSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * Guards the rendered UI copy against PRD requirement tags (web-admin-panel).
 *
 * Requirement codes such as `AC-7`, `CM-8`, `RT-7`, `HL-2`, `AUTH-7`, `RD-2` or `AI-3` are
 * traceability anchors for the engineering side — comments, commit messages, tests. They are
 * noise to the person reading the screen, so no heading, label, hint, placeholder, alert or
 * toast may carry one.
 *
 * The scan looks only at what a browser can show: JSX text and the strings that reach the
 * DOM through JSX attributes or the expressions inside them. Comments are ignored, and so
 * are the standards that legitimately pair an upper-case prefix with a number (`SHA-256`,
 * `UTF-8`, `ISO-8601`); `SCIM 2.0` and `OAuth 2.1` are written with a space and never match.
 *
 * JSX is parsed with a small tolerant scanner rather than a full parser, so the test stays a
 * zero-dependency source check like `opencode-design.test.ts`. The scanner is exercised on
 * inline fixtures first, so a silent scanner bug cannot turn this into a vacuous pass.
 */

const webRoot = fileURLToPath(new URL('..', import.meta.url));

/** A requirement code: two or more capitals, a hyphen, a number (`AC-7`, `AUTH-7`, `M23`). */
const PRD_TAG = /(?<![\w$-])([A-Z][A-Z0-9]*)-(\d+)(?![\w-])/g;

/** Upper-case prefixes that name published standards, not requirement IDs. */
const STANDARD_PREFIXES = new Set(['SHA', 'UTF', 'ISO', 'AES', 'TLS', 'RFC', 'IEC', 'ECMA']);

/**
 * JSX attributes whose string values never reach the eye (or ear) of the user: styling hooks,
 * DOM wiring, SVG geometry, form mechanics. Everything else (`placeholder`, `title`, `alt`,
 * `aria-label`, `label`, `description`, …) counts as copy.
 */
const NON_COPY_ATTRIBUTES = new Set([
  'className',
  'class',
  'style',
  'key',
  'id',
  'htmlFor',
  'name',
  'type',
  'value',
  'defaultValue',
  'inputMode',
  'autoComplete',
  'spellCheck',
  'tabIndex',
  'href',
  'to',
  'src',
  'srcSet',
  'target',
  'rel',
  'method',
  'enctype',
  'encoding',
  'accept',
  'acceptCharset',
  'action',
  'form',
  'list',
  'maxLength',
  'minLength',
  'min',
  'max',
  'step',
  'pattern',
  'required',
  'readOnly',
  'disabled',
  'multiple',
  'loop',
  'controls',
  'poster',
  'download',
  'crossOrigin',
  'integrity',
  'nonce',
  'httpEquiv',
  'colSpan',
  'rowSpan',
  'width',
  'height',
  'x',
  'y',
  'x1',
  'x2',
  'y1',
  'y2',
  'cx',
  'cy',
  'r',
  'rx',
  'ry',
  'd',
  'points',
  'pathLength',
  'gradientUnits',
  'offset',
  'stopColor',
  'stopOpacity',
  'xmlns',
  'viewBox',
  'preserveAspectRatio',
  'fill',
  'fillOpacity',
  'fillRule',
  'stroke',
  'strokeWidth',
  'strokeOpacity',
  'strokeLinecap',
  'strokeLinejoin',
  'strokeDasharray',
  'strokeDashoffset',
  'strokeMiterlimit',
  'clipPath',
  'clipRule',
  'transform',
  'role',
  'dangerouslySetInnerHTML',
]);

interface VisibleString {
  value: string;
  kind: 'jsx-text' | 'attribute' | 'expression';
  /** Attribute name for `attribute` strings; null marks a non-copy attribute (skipped). */
  attribute: string | null;
}

const CODE_LINE_END = /[\r\n]/;

/**
 * Blank out `//`, `/*…*​/` and JSX `{/*…*​/}` comments while leaving string and template
 * literals untouched (a `//` inside `'https://…'` is not a comment).
 */
export function stripComments(source: string): string {
  const out: string[] = [];
  let index = 0;
  const push = (text: string): void => out.push(text);
  const blank = (text: string): void => {
    // Keep line breaks so offsets and line numbers stay meaningful.
    push(text.replace(/[^\r\n]/g, ' '));
  };
  while (index < source.length) {
    const char = source[index]!;
    const next = source[index + 1];
    if (char === '/' && next === '/') {
      const end = source.slice(index).search(CODE_LINE_END);
      const stop = end < 0 ? source.length : index + end;
      blank(source.slice(index, stop));
      index = stop;
    } else if (char === '/' && next === '*') {
      const end = source.indexOf('*/', index + 2);
      const stop = end < 0 ? source.length : end + 2;
      blank(source.slice(index, stop));
      index = stop;
    } else if (char === '\'' || char === '"' || char === '`') {
      index = skipLiteral(source, index, push);
    } else {
      push(char);
      index += 1;
    }
  }
  return out.join('');
}

/**
 * Copy a string or template literal starting at `start` through to its end (inclusive) and
 * return the index just past it. Escaped quotes and `${…}` interpolations are respected.
 */
function skipLiteral(source: string, start: number, emit: (text: string) => void): number {
  const quote = source[start]!;
  let index = start + 1;
  emit(quote);
  while (index < source.length) {
    const char = source[index]!;
    if (char === '\\') {
      emit(source.slice(index, index + 2));
      index += 2;
      continue;
    }
    if (char === quote && quote !== '`') {
      emit(char);
      return index + 1;
    }
    if (quote === '`' && char === '$' && source[index + 1] === '{') {
      // Interpolation: copy it verbatim; nested literals inside are copied as-is too.
      let depth = 0;
      let cursor = index + 1;
      for (; cursor < source.length; cursor += 1) {
        const inner = source[cursor]!;
        if (inner === '{') depth += 1;
        else if (inner === '}') {
          depth -= 1;
          if (depth === 0) break;
        } else if (inner === '\'' || inner === '"' || inner === '`') {
          // Skip a nested literal so a brace inside it does not close the interpolation.
          const literalEnd = endOfLiteral(source, cursor);
          cursor = literalEnd;
        }
      }
      emit(source.slice(index, Math.min(source.length, cursor + 1)));
      index = Math.min(source.length, cursor + 1);
      continue;
    }
    emit(char);
    index += 1;
  }
  return index;
}

/** Index just past the literal that starts at `start` (used for literals nested in `${…}`). */
function endOfLiteral(source: string, start: number): number {
  const quote = source[start]!;
  let index = start + 1;
  while (index < source.length) {
    const char = source[index]!;
    if (char === '\\') {
      index += 2;
      continue;
    }
    if (char === quote && quote !== '`') return index;
    index += 1;
  }
  return index;
}

/** Characters after which a `<` opens a JSX tag rather than a comparison or a type argument. */
const JSX_OPENERS = new Set(['=', '(', ',', '{', '[', '?', ':', '&', '|', ';', '\n', '\r', '\t', ' ']);
const JSX_KEYWORDS = ['return', 'else', 'do', 'yield', 'await', 'case', 'typeof', 'void', 'in', 'of'];

/** True when the `<` at `index` starts a JSX element in this position. */
function opensJsxTag(stripped: string, index: number): boolean {
  const next = stripped[index + 1];
  if (!next || !/[A-Za-z_$>\/]/.test(next)) return false;
  let look = index - 1;
  while (look >= 0 && /\s/.test(stripped[look]!)) look -= 1;
  if (look < 0) return true;
  const previous = stripped[look]!;
  if (previous === '>') return stripped[look - 1] === '='; // `=>` arrow
  if (JSX_OPENERS.has(previous)) return true;
  if (/[A-Za-z$_]/.test(previous)) {
    const word = stripped.slice(0, look + 1).match(/[A-Za-z_$][\w$]*$/)?.[0] ?? '';
    return JSX_KEYWORDS.includes(word);
  }
  return false;
}

/**
 * Collect the user-visible strings of a TSX/TS source: JSX text nodes, JSX attribute values,
 * and the string literals inside JSX attributes and JSX child expressions. Returns the
 * positions so reports can name the line.
 */
export function extractVisibleStrings(source: string): Array<VisibleString & { line: number }> {
  const stripped = stripComments(source);
  const found: Array<VisibleString & { line: number }> = [];
  const lineAt = (index: number): number => stripped.slice(0, index).split('\n').length;
  const push = (kind: VisibleString['kind'], value: string, attribute: string | null, at: number): void => {
    if (value.trim().length === 0) return;
    found.push({ kind, value, attribute, line: lineAt(at) });
  };

  type Frame = { mode: 'code' } | { mode: 'jsx-text'; tag: string } | { mode: 'jsx-tag'; closing: boolean };
  const stack: Frame[] = [{ mode: 'code' }];
  let index = 0;

  /** Read a literal at `index`; record it when `record` says it is copy. */
  const takeLiteral = (attribute: string | null, kind: VisibleString['kind']): void => {
    const start = index;
    const end = endOfLiteral(stripped, start) + 1;
    const raw = stripped.slice(start, end);
    const value = unquote(raw);
    if (attribute === null) push(kind, value, null, start);
    else if (!NON_COPY_ATTRIBUTES.has(attribute)) push(kind, value, attribute, start);
    index = end;
  };

  while (index < stripped.length && stack.length > 0) {
    const frame = stack[stack.length - 1]!;
    const char = stripped[index]!;

    if (frame.mode === 'code') {
      if (char === '\'' || char === '"' || char === '`') {
        takeLiteral(null, 'expression');
      } else if (char === '<' && opensJsxTag(stripped, index)) {
        const closing = stripped[index + 1] === '/';
        // A fragment `<>` has no name; treat it as a tag frame too.
        stack.push({ mode: 'jsx-tag', closing });
        index = stripped.indexOf('>', index) + 1; // fragments: `<>` or `</>`
        if (stripped[index - 1] !== '>') index = stripped.length;
        if (stripped[index - 2] === '/') stack.pop(); // `/>` never opens children
        continue;
      } else if (char === '{' || char === '(' || char === '[') {
        stack.push({ mode: 'code' });
        index += 1;
      } else if (char === '}' || char === ')' || char === ']') {
        stack.pop();
        index += 1;
      } else {
        index += 1;
      }
      continue;
    }

    if (frame.mode === 'jsx-tag') {
      // Inside `<Tag attr="x" …>`: capture attribute names and their string values.
      if (frame.closing) {
        index = stripped.indexOf('>', index) + 1;
        if (index === 0) index = stripped.length;
        stack.pop();
        // `</Tag>` closes the element whose children we were in.
        const parent = stack.pop();
        if (parent && parent.mode !== 'jsx-text') stack.push(parent); // malformed; keep going
        continue;
      }
      // Read the tag name.
      let cursor = index;
      while (cursor < stripped.length && /[^\s/>]/.test(stripped[cursor]!)) cursor += 1;
      const tagName = stripped.slice(index, cursor);
      let selfClosing = false;
      let attributeName: string | null = null;
      while (cursor < stripped.length) {
        const at = cursor;
        const c = stripped[cursor]!;
        if (c === '"' || c === '\'') {
          index = cursor;
          takeLiteral(attributeName, 'attribute');
          cursor = index;
          attributeName = null;
          continue;
        }
        if (c === '>') {
          cursor += 1;
          selfClosing = stripped[at - 1] === '/';
          break;
        }
        if (c === '{') {
          // Attribute expression: scan it as code, keeping the strings it produces.
          index = cursor + 1;
          const before = found.length;
          scanExpression(stripped, index, (next) => {
            index = next;
          }, takeLiteral, attributeName ?? '', stack);
          cursor = index;
          attributeName = null;
          void before;
          continue;
        }
        if (c === '=' ) {
          cursor += 1;
          continue;
        }
        if (/[A-Za-z@:_]/.test(c) && (cursor === 0 || /[\s]/.test(stripped[cursor - 1]!))) {
          const nameStart = cursor;
          while (cursor < stripped.length && /[^\s=/>]/.test(stripped[cursor]!)) cursor += 1;
          attributeName = stripped.slice(nameStart, cursor);
          continue;
        }
        cursor += 1;
      }
      index = cursor;
      if (selfClosing) stack.pop();
      else stack.push({ mode: 'jsx-text', tag: tagName });
      continue;
    }

    // jsx-text
    if (char === '<') {
      const next = stripped[index + 1];
      if (next === '/') {
        // Closing tag: find its name to decide which frame it closes.
        const end = stripped.indexOf('>', index);
        const name = stripped.slice(index + 2, end).trim();
        const depth = stack.map((entry, at) => (entry.mode === 'jsx-text' && entry.tag === name ? at : -1));
        const target = depth.filter((at) => at >= 0).pop() ?? -1;
        stack.push({ mode: 'jsx-tag', closing: true });
        stack[target] = { mode: 'jsx-text', tag: name }; // keep the frame until the tag frame pops
        index += 1;
        void target;
        continue;
      }
      stack.push({ mode: 'jsx-tag', closing: false });
      index += 1;
      continue;
    }
    if (char === '{') {
      index += 1;
      scanExpression(stripped, index, (next) => {
        index = next;
      }, takeLiteral, null, stack);
      continue;
    }
    const textEnd = stripped.indexOf('<', index) === -1 ? stripped.length : Math.min(stripped.indexOf('<', index), braceOrEnd(stripped, index));
    push('jsx-text', stripped.slice(index, textEnd), null, index);
    index = textEnd;
  }
  return found;
}

function braceOrEnd(stripped: string, from: number): number {
  const brace = stripped.indexOf('{', from);
  return brace === -1 ? stripped.length : brace;
}

/** Run `takeLiteral` for each literal inside a balanced `{ … }` expression starting just after its `{`. */
function scanExpression(
  stripped: string,
  from: number,
  setIndex: (next: number) => void,
  takeLiteral: (attribute: string | null, kind: VisibleString['kind']) => void,
  attribute: string | null,
  stack: Frame[],
): void {
  let depth = 1;
  let cursor = from;
  while (cursor < stripped.length && depth > 0) {
    const c = stripped[cursor]!;
    if (c === '\'' || c === '"' || c === '`') {
      const start = cursor;
      setIndex(start);
      takeLiteral(attribute, attribute === null ? 'expression' : 'attribute');
      cursor = from === start ? start + 1 : cursor; // placeholder, replaced below
      cursor = literalLength(stripped, start);
      continue;
    }
    if (c === '<' && opensJsxTag(stripped, cursor)) {
      // Nested JSX inside the expression: let the main loop handle it by returning.
      setIndex(cursor);
      stack.push({ mode: 'code' });
      return;
    }
    if (c === '{' || c === '(' || c === '[') depth += 1;
    else if (c === '}' || c === ')' || c === ']') depth -= 1;
    cursor += 1;
  }
  setIndex(cursor);
}

function literalLength(source: string, start: number): number {
  return endOfLiteral(source, start) + 1 - start;
}

/** Strip the quotes from a string literal and resolve the simple escapes that matter for matching. */
function unquote(raw: string): string {
  if (raw.length < 2) return raw;
  const inner = raw.slice(1, -1);
  return inner
    .replace(/\\`/g, '`')
    .replace(/\\'/g, '\'')
    .replace(/\\"/g, '"')
    .replace(/\\n/g, '\n')
    .replace(/\\\$\\{/g, '${');
}

/** Requirement codes found in one extracted string. */
export function findPrdTags(value: string): string[] {
  const tags: string[] = [];
  for (const match of value.matchAll(PRD_TAG)) {
    if (STANDARD_PREFIXES.has(match[1]!)) continue;
    tags.push(`${match[1]}-${match[2]}`);
  }
  return tags;
}

/** Requirement codes in the user-visible strings of one source file. */
export function findPrdTagsInSource(source: string): string[] {
  const tags = new Set<string>();
  for (const entry of extractVisibleStrings(source)) {
    for (const tag of findPrdTags(entry.value)) tags.add(tag);
  }
  return [...tags];
}

const SOURCE_GLOBS = ['src/pages/**/*.{ts,tsx}', 'src/components/**/*.{ts,tsx}'];

function sourceFiles(): string[] {
  return SOURCE_GLOBS.flatMap((pattern) => globSync(pattern, { cwd: webRoot })).sort();
}

describe('scanner fixtures', () => {
  it('finds a requirement code in JSX text and in a user-visible string prop', () => {
    expect(findPrdTagsInSource('export const A = () => <h2>Groups & SCIM 2.0 (AC-7)</h2>;')).toEqual(['AC-7']);
    expect(findPrdTagsInSource('const b = <input placeholder="Retention (CM-8)" aria-label="RT-7 takedown" />;')).toEqual([
      'CM-8',
      'RT-7',
    ]);
    expect(findPrdTagsInSource("const c = <p title={`Legal hold ${held ? 'HL-2' : ''}`}>x</p>;")).toEqual(['HL-2']);
    expect(findPrdTagsInSource("const d = <p>{failed ? 'Refused (AUTH-6)' : 'ok'}</p>;")).toEqual(['AUTH-6']);
    // Ranges (`AD-1..AD-4`) and codes outside JSX are caught too, since toast copy is a plain string.
    expect(findPrdTagsInSource("const e = 'covered by AD-1..AD-4';")).toEqual(['AD-1', 'AD-4']);
  });

  it('ignores comments, standards, and strings that never reach the user', () => {
    expect(
      findPrdTagsInSource(
        [
          '{/* AC-7 groups */}',
          '// RT-7 connectors',
          'const url = "https://example.com/AC-7"; // not a comment inside the string',
          'const c = <h2>SHA-256 · UTF-8 · ISO-8601 · SCIM 2.0 · OAuth 2.1</h2>;',
          'const d = <div data-testid="CM-8" className="HL-2" id="AUTH-7" role="AI-3" />;',
          'const e = <option value="RT-7">ok</option>;',
        ].join('\n'),
      ),
    ).toEqual([]);
  });
});

describe('user-visible copy is free of PRD requirement tags', () => {
  const files = sourceFiles();

  it('scans the page and component sources', () => {
    expect(files).toContain('src/pages/AdminPage.tsx');
    expect(files).toContain('src/components/GroupsManager.tsx');
  });

  it.each(files)('%s', (relativePath) => {
    const source = readFileSync(`${webRoot}${relativePath}`, 'utf8');
    const hits = extractVisibleStrings(source).flatMap((entry) =>
      findPrdTags(entry.value).map((tag) => `${relativePath}:${entry.line} ${tag} in ${entry.kind}: ${entry.value.trim().slice(0, 80)}`),
    );
    expect(hits).toEqual([]);
  });
});
