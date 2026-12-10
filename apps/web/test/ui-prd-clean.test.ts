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
 * The scan looks only at what a browser can show: JSX text, JSX attribute values, and the
 * string literals inside JSX attributes and JSX child expressions. Comments are skipped, and
 * so are the standards that legitimately pair an upper-case prefix with a number (`SHA-256`,
 * `UTF-8`, `ISO-8601`); `SCIM 2.0` and `OAuth 2.1` are written with a space and never match.
 *
 * JSX is read by a small tolerant recursive-descent scanner rather than a full parser, so the
 * check stays a zero-dependency source test like `opencode-design.test.ts`. The scanner is
 * exercised on inline fixtures first, so a scanner bug cannot turn this into a vacuous pass.
 */

const webRoot = fileURLToPath(new URL('..', import.meta.url));

/** A requirement code: upper-case prefix, a hyphen, a number (`AC-7`, `AUTH-7`, `M23`). */
const PRD_TAG = /(?<![\w$-])([A-Z][A-Z0-9]*)-(\d+)(?![\w-])/g;

/** Upper-case prefixes that name published standards, not requirement IDs. */
const STANDARD_PREFIXES = new Set(['SHA', 'UTF', 'ISO', 'AES', 'TLS', 'RFC', 'IEC', 'ECMA']);

/**
 * JSX attributes whose string values never reach the eye (or ear) of the user: styling hooks,
 * DOM wiring, SVG geometry, form mechanics. Everything else (`placeholder`, `title`, `alt`,
 * `aria-label`, `label`, `description`, …) counts as copy.
 */
const NON_COPY_ATTRIBUTES = new Set([
  'className', 'class', 'style', 'key', 'id', 'htmlFor', 'name', 'type', 'value', 'defaultValue',
  'inputMode', 'autoComplete', 'spellCheck', 'tabIndex', 'href', 'to', 'src', 'srcSet', 'target',
  'rel', 'method', 'action', 'form', 'list', 'maxLength', 'minLength', 'min', 'max', 'step',
  'pattern', 'required', 'readOnly', 'disabled', 'multiple', 'loop', 'controls', 'poster',
  'download', 'crossOrigin', 'integrity', 'nonce', 'httpEquiv', 'colSpan', 'rowSpan', 'width',
  'height', 'x', 'y', 'x1', 'x2', 'y1', 'y2', 'cx', 'cy', 'r', 'rx', 'ry', 'd', 'points',
  'viewBox', 'preserveAspectRatio', 'xmlns', 'fill', 'fillRule', 'fillOpacity', 'stroke',
  'strokeWidth', 'strokeLinecap', 'strokeLinejoin', 'strokeDasharray', 'strokeDashoffset',
  'transform', 'clipPath', 'clipRule', 'role', 'dangerouslySetInnerHTML',
]);

/** Keywords after which a `<` opens JSX (or a `/` starts a regex) rather than an operator. */
const EXPRESSION_KEYWORDS = new Set(['return', 'else', 'do', 'yield', 'await', 'case', 'typeof', 'void', 'in', 'of']);

const isCopyAttribute = (attribute: string): boolean => !NON_COPY_ATTRIBUTES.has(attribute) && !attribute.startsWith('data-');

export interface VisibleString {
  value: string;
  kind: 'jsx-text' | 'attribute' | 'expression';
  attribute: string | null;
  line: number;
}

const isQuote = (char: string): boolean => char === '"' || char === "'" || char === '`';
const isSpace = (char: string): boolean => /\s/.test(char);

/** Which strings of the code being scanned count as user-visible copy. */
type CopyScope = 'expression' | null;

/**
 * Collect the user-visible strings of a TS/TSX source: JSX text nodes, JSX attribute values,
 * and the literals inside JSX attributes and child expressions.
 */
export function extractVisibleStrings(source: string): VisibleString[] {
  const text = source;
  const found: VisibleString[] = [];
  let pos = 0;

  const record = (scope: CopyScope | 'jsx-text' | 'attribute', value: string, attribute: string | null, at: number): void => {
    if (scope === null || value.trim().length === 0) return;
    if (attribute !== null && !isCopyAttribute(attribute)) return;
    found.push({ kind: scope, value, attribute, line: text.slice(0, at).split('\n').length });
  };

  /** Index of the previous non-space character before `at` (-1 at the start of the file). */
  const previousIndex = (at: number): number => {
    let look = at - 1;
    while (look >= 0 && isSpace(text[look]!)) look -= 1;
    return look;
  };

  /** True when an expression (not an operand) precedes `at`, so `<` opens JSX and `/` a regex. */
  const inExpressionPosition = (at: number): boolean => {
    const look = previousIndex(at);
    if (look < 0) return true;
    const previous = text[look]!;
    if (previous === '>') return look >= 1 && text[look - 1] === '='; // `=>` arrow
    // After an identifier, `)`, `]`, a digit, or a literal the `<` compares and the `/` divides.
    if (/[A-Za-z0-9_$)\]'"`]/.test(previous)) {
      const word = text.slice(0, look + 1).match(/[A-Za-z_$][\w$]*$/)?.[0] ?? '';
      return EXPRESSION_KEYWORDS.has(word);
    }
    return true;
  };

  /** A `<` here opens a JSX element rather than a comparison or a type argument. */
  const isJsxStart = (inChildren: boolean): boolean => {
    const first = text[pos + 1];
    if (first === undefined || !/[A-Za-z_$>]/.test(first)) return false;
    if (inChildren) return true;
    if (!inExpressionPosition(pos)) return false;
    // Guard against `a < b` in an expression position: a real tag name is followed by `>`,
    // `/>`, or whitespace and an attribute — never by another operator or a closing bracket.
    const name = text.slice(pos + 1).match(/^[A-Za-z_$][\w$.-]*/)?.[0] ?? '';
    if (name === '') return first === '>';
    const after = pos + 1 + name.length;
    const char = text[after];
    if (char === '>' || char === '/') return true;
    if (char === undefined || !isSpace(char)) return false;
    let cursor = after + 1;
    while (cursor < text.length && isSpace(text[cursor]!)) cursor += 1;
    return /[A-Za-z@{">]/.test(text[cursor] ?? '');
  };

  /** Skip a line or block comment starting at `pos`. */
  const skipComment = (): void => {
    if (text[pos + 1] === '/') {
      const end = text.slice(pos).search(/[\r\n]/);
      pos = end < 0 ? text.length : pos + end;
      return;
    }
    const end = text.indexOf('*/', pos + 2);
    pos = end < 0 ? text.length : end + 2;
  };

  /** Skip a regex literal starting at `pos` (a quote inside it must not open a string). */
  const skipRegex = (): void => {
    let inClass = false;
    pos += 1;
    while (pos < text.length) {
      const char = text[pos]!;
      if (char === '\\') {
        pos += 2;
        continue;
      }
      if (char === '\n') return; // not a regex after all; stop at the line end
      if (char === '[') inClass = true;
      else if (char === ']') inClass = false;
      else if (char === '/' && !inClass) {
        pos += 1;
        while (/[a-z]/.test(text[pos] ?? '')) pos += 1;
        return;
      }
      pos += 1;
    }
  };

  /** Consume the string or template literal at `pos`. */
  const readLiteral = (scope: CopyScope, attribute: string | null): void => {
    const quote = text[pos]!;
    const start = pos;
    const kind: CopyScope | 'attribute' = attribute === null ? scope : 'attribute';
    let value = '';
    pos += 1;
    while (pos < text.length) {
      const char = text[pos]!;
      if (char === '\\') {
        if (!(char === '\\' && text[pos + 1] === '\n')) value += text[pos + 1] ?? '';
        pos += 2;
        continue;
      }
      if ((char === quote && quote !== '`') || (quote === '`' && char === '`')) {
        pos += 1;
        break;
      }
      if (quote === '`' && char === '$' && text[pos + 1] === '{') {
        pos += 2;
        parseCode(true, scope); // literals inside `${…}` are reported on their own
        if (text[pos] === '}') pos += 1;
        continue;
      }
      value += char;
      pos += 1;
    }
    record(kind, value, attribute, start);
  };

  /** Consume `<Tag attr="…">`, `</Tag>`, or `<>` at `pos`. */
  const readTag = (): { name: string; closing: boolean; selfClosing: boolean } => {
    const tagStart = pos;
    let cursor = pos + 1;
    const closing = text[cursor] === '/';
    if (closing) cursor += 1;
    const name = text.slice(cursor).match(/^[A-Za-z_$][\w$.-]*/)?.[0] ?? '';
    pos = cursor + name.length;
    let selfClosing = false;
    let attribute: string | null = null;
    while (pos < text.length) {
      const char = text[pos]!;
      if (char === '>') {
        selfClosing = text[pos - 1] === '/';
        pos += 1;
        break;
      }
      if (isQuote(char)) {
        readLiteral(null, attribute);
        attribute = null;
        continue;
      }
      if (char === '{') {
        pos += 1;
        const scope: CopyScope = attribute === null || isCopyAttribute(attribute) ? 'expression' : null;
        parseCode(true, scope);
        if (text[pos] === '}') pos += 1;
        attribute = null;
        continue;
      }
      if (/[A-Za-z@$]/.test(char) && (pos === tagStart + 1 || isSpace(text[pos - 1]!))) {
        const nameStart = pos;
        while (pos < text.length && /[^\s=/>]/.test(text[pos]!)) pos += 1;
        // A name followed by `=` takes a value; a bare attribute (`disabled`) takes none.
        let look = pos;
        while (look < text.length && isSpace(text[look]!)) look += 1;
        attribute = text[look] === '=' ? text.slice(nameStart, pos) : null;
        continue;
      }
      pos += 1;
    }
    return { name, closing, selfClosing };
  };

  /** Consume an element starting at `<`. */
  const parseElement = (): void => {
    const tag = readTag();
    if (tag.closing || tag.selfClosing) return;
    parseChildren(tag.name);
  };

  /** Consume the children of `name` up to and including its closing tag. */
  function parseChildren(name: string): void {
    while (pos < text.length) {
      const char = text[pos]!;
      if (char === '<') {
        if (text[pos + 1] === '/') {
          if (readTag().name === name) return;
        } else if (isJsxStart(true)) {
          parseElement();
        } else {
          pos += 1;
        }
      } else if (char === '{') {
        pos += 1;
        parseCode(true, 'expression');
        if (text[pos] === '}') pos += 1;
      } else {
        const next = text.slice(pos).search(/[<{]/);
        const stop = next < 0 ? text.length : pos + next;
        record('jsx-text', text.slice(pos, stop), null, pos);
        pos = stop;
      }
    }
  }

  /**
   * Consume code until the end of the source, or — when entered after an opening `{` — until
   * the matching `}`, which is left for the caller to consume. Only literals inside `scope`
   * (a JSX expression) are reported.
   */
  function parseCode(nested: boolean, scope: CopyScope): void {
    for (let guard = 0; pos < text.length; guard += 1) {
      if (guard > text.length * 4) throw new Error('ui-prd-clean scanner did not make progress');
      const char = text[pos]!;
      if (char === '}' && nested) {
        return;
      } else if (char === '}') {
        pos += 1; // unbalanced at the top level: keep going
      } else if (char === '\'' || char === '"' || char === '`') {
        readLiteral(scope, null);
      } else if (char === '/' && (text[pos + 1] === '/' || text[pos + 1] === '*')) {
        skipComment();
      } else if (char === '/' && inExpressionPosition(pos)) {
        skipRegex();
      } else if (char === '<' && isJsxStart(false)) {
        parseElement();
      } else if (char === '{') {
        pos += 1;
        parseCode(true, scope);
        if (text[pos] === '}') pos += 1;
      } else {
        pos += 1;
      }
    }
  }

  parseCode(false, null);
  return found;
}

/** Requirement codes found in one string (standards excluded). */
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

describe('scanner fixtures', () => {
  it('finds a requirement code in JSX text and in user-visible props', () => {
    expect(findPrdTagsInSource('export const A = () => <h2>Groups & SCIM 2.0 (AC-7)</h2>;')).toEqual(['AC-7']);
    expect(findPrdTagsInSource('const b = <input placeholder="Retention (CM-8)" aria-label="RT-7 takedown" />;')).toEqual([
      'CM-8',
      'RT-7',
    ]);
    expect(findPrdTagsInSource('const c = <p title={`Legal hold ${held ? "HL-2" : ""}`}>x</p>;')).toEqual(['HL-2']);
    expect(findPrdTagsInSource("const d = <p>{failed ? 'Refused (AUTH-6)' : 'ok'}</p>;")).toEqual(['AUTH-6']);
    // Ranges (`AD-1..AD-4`) and JSX nested inside a child expression are caught too.
    expect(findPrdTagsInSource('const e = <ul>{rows.map((r) => <li key={r}>AD-1..AD-4</li>)}</ul>;')).toEqual([
      'AD-1',
      'AD-4',
    ]);
    // An apostrophe in JSX text is text, not the start of a string literal.
    expect(findPrdTagsInSource("const f = <p>Don't panic (CM-8)</p>;")).toEqual(['CM-8']);
  });

  it('ignores comments, standards, and strings that never reach the user', () => {
    const fixture = [
      '{/* AC-7 groups */}',
      '// RT-7 connectors',
      'const unrelated = "https://example.com/#AI-3"; // a slash inside the URL is not a comment',
      "const stripped = html.replace(/['\"]/g, ''); // RD-2 comment after a tricky regex",
      'const c = <h2>SHA-256 · UTF-8 · ISO-8601 · SCIM 2.0 · OAuth 2.1</h2>;',
      'const d = <div data-testid="CM-8" className="HL-2" id="AUTH-7" role="AI-3" style={{ width: "RD-2" }} />;',
      'const e = <option value="RT-7">ok</option>;',
      "const g = <p title={cond ? 'ok' : 'still ok'}>Don't panic</p>;",
      'const f = useState<string[]>([]);',
      'const h = rows.length < 10 && items.filter((item) => item.id < id);',
    ].join('\n');
    expect(findPrdTagsInSource(fixture)).toEqual([]);
  });
});

describe('user-visible copy is free of PRD requirement tags', () => {
  const files = ['src/pages/**/*.{ts,tsx}', 'src/components/**/*.{ts,tsx}']
    .flatMap((pattern) => globSync(pattern, { cwd: webRoot }))
    .sort();

  it('scans the page and component sources', () => {
    expect(files).toContain('src/pages/AdminPage.tsx');
    expect(files).toContain('src/components/GroupsManager.tsx');
  });

  it.each(files)('%s', (relativePath) => {
    const source = readFileSync(`${webRoot}${relativePath}`, 'utf8');
    const hits = extractVisibleStrings(source).flatMap((entry) =>
      findPrdTags(entry.value).map(
        (tag) => `${relativePath}:${entry.line} ${tag} in ${entry.kind}: ${entry.value.trim().slice(0, 80)}`,
      ),
    );
    expect(hits).toEqual([]);
  });
});
