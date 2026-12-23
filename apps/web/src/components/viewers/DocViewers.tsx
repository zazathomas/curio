import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useSearchParams } from 'react-router-dom';
import { formatLineRange, parseLineRange, readJsonMode, replaceSearchParams, withParam } from '../../lib/deepLinks';
import { copyToClipboard } from '../../lib/handoff';
import './doc-viewers.css';

/**
 * Snippet-style Cool Atelier viewers: Code, Plain text, and JSON ("Inspector": Raw | Table |
 * Tree, Raw by default).
 *
 * All three share one line table so `#L<n>` permalinks, the active-line highlight, wrap,
 * and chunked highlight.js work the same everywhere. Content is only ever rendered as text
 * nodes (or highlight.js output of that text), never as markup.
 */

/** Yield to the main thread during heavy highlighting so interactions stay snappy (INP). */
async function yieldToMain(): Promise<void> {
  const sched = (globalThis as { scheduler?: { yield?: () => Promise<void> } }).scheduler;
  if (typeof sched?.yield === 'function') {
    await sched.yield();
    return;
  }
  await new Promise<void>((resolve) => window.setTimeout(resolve, 0));
}

export function formatBytesShort(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}


export const EXT_BY_LANGUAGE: Record<string, string> = {
  typescript: 'ts',
  javascript: 'js',
  tsx: 'tsx',
  jsx: 'jsx',
  python: 'py',
  go: 'go',
  rust: 'rs',
  java: 'java',
  kotlin: 'kt',
  swift: 'swift',
  ruby: 'rb',
  php: 'php',
  c: 'c',
  cpp: 'cpp',
  csharp: 'cs',
  sql: 'sql',
  bash: 'sh',
  yaml: 'yaml',
  toml: 'toml',
  xml: 'xml',
  html: 'html',
  css: 'css',
  diff: 'diff',
  json: 'json',
  text: 'txt',
};

export const ICON_BY_LANGUAGE: Record<string, string> = {
  typescript: 'TS',
  javascript: 'JS',
  python: 'PY',
  csharp: 'C#',
  cpp: 'C++',
  bash: 'SH',
  kotlin: 'KT',
  rust: 'RS',
};

/** Download-friendly filename from the artifact title (summary data, never the body). */
export function snippetFileName(title: string | undefined, ext: string): string {
  const base = (title ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return `${base || 'snippet'}.${ext}`;
}

/** Save text as a file. Always `text/plain` + `download`, so nothing renders on BASE_URL. */
function downloadText(content: string, fileName: string): void {
  const url = URL.createObjectURL(new Blob([content], { type: 'text/plain;charset=utf-8' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = fileName;
  link.rel = 'noopener';
  document.body.append(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 0);
}

function useCopy(content: string): { copied: boolean; copy: () => void } {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | null>(null);
  useEffect(
    () => () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    },
    [],
  );
  const copy = useCallback(() => {
    void navigator.clipboard
      ?.writeText(content)
      .then(() => {
        if (timerRef.current !== null) window.clearTimeout(timerRef.current);
        setCopied(true);
        timerRef.current = window.setTimeout(() => {
          timerRef.current = null;
          setCopied(false);
        }, 1500);
      })
      .catch(() => {
        /* Clipboard API unavailable in restricted contexts. */
      });
  }, [content]);
  return { copied, copy };
}

/** `#L<n>` permalink state shared by every line table on the page. */
type LineRange = { start: number; end: number };

/**
 * `#L<n>` / `#L<a>-L<b>` permalink state shared by every line table on the page. Clicking a
 * line number selects it; Shift+click extends the selection into a range (lib/deepLinks).
 */
function useActiveLines(): [LineRange | null, (line: number, extend: boolean) => void] {
  const [range, setRange] = useState<LineRange | null>(() => parseLineRange(window.location.hash));
  const rangeRef = useRef(range);
  rangeRef.current = range;
  useEffect(() => {
    const onHash = () => setRange(parseLineRange(window.location.hash));
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);
  const first = range?.start ?? null;
  useEffect(() => {
    if (!first) return;
    document.getElementById(`L${first}`)?.scrollIntoView({ block: 'center' });
  }, [first]);
  const select = useCallback((line: number, extend: boolean) => {
    const current = rangeRef.current;
    const next = extend && current ? { start: Math.min(current.start, line), end: Math.max(current.start, line) } : { start: line, end: line };
    setRange(next);
    window.history.replaceState(window.history.state, '', formatLineRange(next.start, next.end));
  }, []);
  return [range, select];
}

const SnippetLineRow = memo(function SnippetLineRow({
  lineNum,
  lineText,
  selected,
  onSelectLine,
}: {
  lineNum: number;
  lineText: string;
  selected: boolean;
  onSelectLine: (line: number, extend: boolean) => void;
}) {
  return (
    <tr id={`L${lineNum}`} data-line={lineNum} data-selected={selected ? 'true' : undefined}>
      <td className="snippet-lines__num">
        <a
          href={`#L${lineNum}`}
          onClick={(event) => {
            event.preventDefault();
            onSelectLine(lineNum, event.shiftKey);
          }}
          data-testid={`snippet-line-link-${lineNum}`}
        >
          {lineNum}
        </a>
      </td>
      <td className="snippet-lines__code">
        <code data-snippet-code>{lineText || '\u00A0'}</code>
      </td>
    </tr>
  );
});

/** Line-numbered table with clickable `#L<n>` gutter links and optional highlighting. */
function SnippetLines({
  lines,
  lineNumbers,
  language,
  highlight,
  wrap,
}: {
  lines: readonly string[];
  lineNumbers?: readonly number[];
  language: string | null;
  highlight: boolean;
  wrap: boolean;
}) {
  const [activeRange, selectLine] = useActiveLines();
  const tableRef = useRef<HTMLTableElement | null>(null);

  useEffect(() => {
    if (!highlight || !tableRef.current) return;
    let cancelled = false;
    void (async () => {
      const hljs = (await import('highlight.js/lib/common')).default;
      if (cancelled || !tableRef.current) return;
      const lineNodes = tableRef.current.querySelectorAll<HTMLElement>('[data-snippet-code]');
      const lang = language && hljs.getLanguage(language) ? language : null;
      const CHUNK_SIZE = 60;
      for (let idx = 0; idx < lineNodes.length; idx += 1) {
        if (cancelled) return;
        const node = lineNodes[idx];
        const lineText = lines[idx] ?? '';
        if (!node || !lineText) continue;
        node.removeAttribute('data-highlighted');
        node.className = lang ? `language-${lang}` : '';
        node.textContent = lineText;
        hljs.highlightElement(node);
        if ((idx + 1) % CHUNK_SIZE === 0 && idx + 1 < lineNodes.length) await yieldToMain();
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [lines, language, highlight]);

  return (
    <table ref={tableRef} className={`snippet-lines ${wrap ? 'is-wrapped' : ''}`}>
      <tbody>
        {lines.map((lineText, idx) => {
          const lineNum = lineNumbers?.[idx] ?? idx + 1;
          const selected = activeRange !== null && lineNum >= activeRange.start && lineNum <= activeRange.end;
          return (
            <SnippetLineRow
              key={lineNum}
              lineNum={lineNum}
              lineText={lineText}
              selected={selected}
              onSelectLine={selectLine}
            />
          );
        })}
      </tbody>
    </table>
  );
}

function splitLines(content: string): string[] {
  return content.replace(/\r\n/g, '\n').split('\n');
}

function useByteSize(content: string): number {
  return useMemo(() => new TextEncoder().encode(content).byteLength, [content]);
}

function WrapButton({ wrap, onToggle }: { wrap: boolean; onToggle: () => void }) {
  return (
    <button type="button" className="snippet-btn" aria-pressed={wrap} onClick={onToggle} data-testid="snippet-wrap-toggle">
      {wrap ? 'Wrap: on' : 'Wrap: off'}
    </button>
  );
}

function CopyButton({ content }: { content: string }) {
  const { copied, copy } = useCopy(content);
  return (
    <button type="button" className="snippet-btn" onClick={copy} data-testid="snippet-copy-button">
      {copied ? 'Copied' : 'Copy'}
    </button>
  );
}

function DownloadButton({ content, fileName }: { content: string; fileName: string }) {
  return (
    <button type="button" className="snippet-btn" onClick={() => downloadText(content, fileName)} data-testid="snippet-download-button">
      Download
    </button>
  );
}

/* -------------------------------------------------------------------------- */
/* Code: Gist card                                                            */
/* -------------------------------------------------------------------------- */

function GistCard({
  className = '',
  icon,
  name,
  language,
  meta,
  actions,
  children,
  footer,
  testId,
  notice,
}: {
  className?: string;
  icon: string;
  name: string;
  language: string;
  meta: string;
  actions: ReactNode;
  children: ReactNode;
  footer: ReactNode;
  testId: string;
  notice?: ReactNode;
}) {
  return (
    <div className="gist-stage print-surface" data-testid={testId}>
      <section className={`gist-card ${className}`}>
        <header className="gist-card__head" data-testid="snippet-toolbar" data-print-hide>
          <span className="gist-card__icon" aria-hidden="true">
            {icon}
          </span>
          <div className="gist-card__title">
            <div className="gist-card__name" title={name}>
              {name}
            </div>
            <div className="gist-card__sub">
              <span className="gist-card__lang" data-testid="snippet-language-badge">
                {language}
              </span>
              <span>{meta}</span>
            </div>
          </div>
          <div className="gist-card__actions">{actions}</div>
        </header>
        {notice}
        {children}
        <footer className="gist-card__foot" data-print-hide>
          {footer}
        </footer>
      </section>
    </div>
  );
}

export function CodeViewer({ content, language, title }: { content: string; language: string | null; title?: string }) {
  const [wrap, setWrap] = useState(false);
  const [filter, setFilter] = useState('');
  const lines = useMemo(() => splitLines(content), [content]);
  const bytes = useByteSize(content);
  const lang = language ?? 'text';
  const fileName = snippetFileName(title, EXT_BY_LANGUAGE[lang] ?? 'txt');
  const needle = filter.trim().toLowerCase();
  const filtered = useMemo(() => {
    if (!needle) return { lines, lineNumbers: undefined as number[] | undefined };
    const matchedLines: string[] = [];
    const matchedNumbers: number[] = [];
    for (let idx = 0; idx < lines.length; idx += 1) {
      const line = lines[idx] ?? '';
      if (line.toLowerCase().includes(needle)) {
        matchedLines.push(line);
        matchedNumbers.push(idx + 1);
      }
    }
    return { lines: matchedLines, lineNumbers: matchedNumbers };
  }, [lines, needle]);
  const lineSummary = needle
    ? `${filtered.lines.length} of ${lines.length} ${lines.length === 1 ? 'line' : 'lines'}`
    : `${lines.length} ${lines.length === 1 ? 'line' : 'lines'}`;
  const meta = `${lineSummary} · ${formatBytesShort(bytes)}`;
  return (
    <GistCard
      testId="snippet-viewer"
      icon={ICON_BY_LANGUAGE[lang] ?? (EXT_BY_LANGUAGE[lang] ?? lang).slice(0, 3)}
      name={fileName}
      language={language ?? 'plain text'}
      meta={meta}
      actions={
        <>
          <input
            type="search"
            className="gist-card__search"
            placeholder="Find lines…"
            aria-label="Filter code lines"
            data-testid="code-line-filter"
            value={filter}
            onChange={(event) => setFilter(event.target.value)}
          />
          <WrapButton wrap={wrap} onToggle={() => setWrap((value) => !value)} />
          <CopyButton content={content} />
          <DownloadButton content={content} fileName={fileName} />
        </>
      }
      footer={
        <>
          <span>{language ?? 'plain text'}</span>
          <span>UTF-8</span>
          <span>{meta}</span>
        </>
      }
    >
      <div className="gist-card__body">
        {needle && filtered.lines.length === 0 ? (
          <div className="gist-card__empty">No lines match “{filter.trim()}”.</div>
        ) : (
          <SnippetLines
            lines={filtered.lines}
            lineNumbers={filtered.lineNumbers}
            language={language}
            highlight
            wrap={wrap}
          />
        )}
      </div>
    </GistCard>
  );
}

/* -------------------------------------------------------------------------- */
/* Plain text: Cool Atelier sheet                                             */
/* -------------------------------------------------------------------------- */

export function PlainViewer({ content, title }: { content: string; title?: string }) {
  const [wrap, setWrap] = useState(true);
  const [filter, setFilter] = useState('');
  const lines = useMemo(() => splitLines(content), [content]);
  const bytes = useByteSize(content);
  const fileName = snippetFileName(title, 'txt');
  const wordCount = useMemo(() => {
    const trimmed = content.trim();
    return trimmed ? trimmed.split(/\s+/).length : 0;
  }, [content]);
  const needle = filter.trim().toLowerCase();
  const filtered = useMemo(() => {
    if (!needle) return { lines, lineNumbers: undefined as number[] | undefined };
    const matchedLines: string[] = [];
    const matchedNumbers: number[] = [];
    for (let idx = 0; idx < lines.length; idx += 1) {
      const line = lines[idx] ?? '';
      if (line.toLowerCase().includes(needle)) {
        matchedLines.push(line);
        matchedNumbers.push(idx + 1);
      }
    }
    return { lines: matchedLines, lineNumbers: matchedNumbers };
  }, [lines, needle]);

  return (
    <div className="notepad-stage print-surface" data-testid="snippet-viewer">
      <div className="notepad">
        <div className="notepad__head" data-testid="snippet-toolbar" data-print-hide>
          <span className="notepad__name">{fileName}</span>
          <span className="notepad__badge" data-testid="snippet-language-badge">
            plain text
          </span>
          <span>
            {needle
              ? `${filtered.lines.length} of ${lines.length} ${lines.length === 1 ? 'line' : 'lines'}`
              : `${lines.length} ${lines.length === 1 ? 'line' : 'lines'}`}{' '}
            · {formatBytesShort(bytes)}
          </span>
          <span className="notepad__actions">
            <input
              type="search"
              className="notepad__search"
              placeholder="Find lines…"
              aria-label="Filter lines"
              data-testid="plain-text-filter"
              value={filter}
              onChange={(event) => setFilter(event.target.value)}
            />
            <WrapButton wrap={wrap} onToggle={() => setWrap((value) => !value)} />
            <CopyButton content={content} />
            <DownloadButton content={content} fileName={fileName} />
          </span>
        </div>
        <div className="notepad__sheet curio-scrollbar">
          {needle && filtered.lines.length === 0 ? (
            <div className="notepad__empty">No lines match “{filter.trim()}”.</div>
          ) : (
            <SnippetLines
              lines={filtered.lines}
              lineNumbers={filtered.lineNumbers}
              language={null}
              highlight={false}
              wrap={wrap}
            />
          )}
        </div>
        <div className="notepad__foot" data-print-hide>
          <span>UTF-8</span>
          <span>
            {lines.length} {lines.length === 1 ? 'line' : 'lines'} · {wordCount.toLocaleString()}{' '}
            {wordCount === 1 ? 'word' : 'words'} · {formatBytesShort(bytes)}
          </span>
        </div>
      </div>
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/* JSON: Inspector (Raw | Table | Tree)                                       */
/* -------------------------------------------------------------------------- */

type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };
type JsonType = 'string' | 'number' | 'boolean' | 'null' | 'object' | 'array';
type JsonMode = 'raw' | 'table' | 'tree';

export function jsonTypeOf(value: JsonValue): JsonType {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value as 'string' | 'number' | 'boolean' | 'object';
}

const IDENT_RE = /^[A-Za-z_$][\w$]*$/;

/** JSONPath-style child path: `$.key`, `$["odd key"]`, `$[3]`. */
export function childPath(parent: string, key: string | number): string {
  if (typeof key === 'number') return `${parent}[${key}]`;
  return IDENT_RE.test(key) ? `${parent}.${key}` : `${parent}[${JSON.stringify(key)}]`;
}

export interface JsonLeaf {
  path: string;
  type: JsonType;
  value: JsonValue;
}

/** Flatten scalars (and empty containers) to path rows, stopping at `limit` rows. */
export function flattenJson(root: JsonValue, limit: number): { leaves: JsonLeaf[]; total: number; maxDepth: number } {
  const leaves: JsonLeaf[] = [];
  let total = 0;
  let maxDepth = 0;
  const walk = (value: JsonValue, path: string, depth: number): void => {
    maxDepth = Math.max(maxDepth, depth);
    const type = jsonTypeOf(value);
    const entries: [string | number, JsonValue][] =
      type === 'array'
        ? (value as JsonValue[]).map((child, index) => [index, child])
        : type === 'object'
          ? Object.entries(value as Record<string, JsonValue>)
          : [];
    if ((type === 'array' || type === 'object') && entries.length > 0) {
      for (const [key, child] of entries) walk(child, childPath(path, key), depth + 1);
      return;
    }
    total += 1;
    if (leaves.length < limit) leaves.push({ path, type, value });
  };
  walk(root, '$', 0);
  return { leaves, total, maxDepth };
}

/**
 * Offset of the first JSON syntax error, or null when `text` is valid JSON.
 * Recent V8 builds drop the position from `JSON.parse` errors, so locate it ourselves.
 */
export function findJsonErrorOffset(text: string): number | null {
  let i = 0;
  const fail = (): never => {
    throw i;
  };
  const ws = (): void => {
    while (i < text.length && ' \t\n\r'.includes(text[i] as string)) i += 1;
  };
  const literal = (word: string): void => {
    for (const ch of word) {
      if (text[i] !== ch) fail();
      i += 1;
    }
  };
  const string = (): void => {
    i += 1; // opening quote
    while (i < text.length) {
      const ch = text[i] as string;
      if (ch === '"') {
        i += 1;
        return;
      }
      if (ch < ' ') fail();
      if (ch === '\\') {
        i += 1;
        const esc = text[i];
        if (esc === 'u') {
          for (let k = 1; k <= 4; k += 1) {
            if (!/[0-9a-fA-F]/.test(text[i + k] ?? '')) {
              i += k;
              fail();
            }
          }
          i += 5;
          continue;
        }
        if (esc === undefined || !'"\\/bfnrt'.includes(esc)) fail();
      }
      i += 1;
    }
    fail();
  };
  const number = (): void => {
    const match = /^-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?/.exec(text.slice(i));
    if (!match || match[0] === '-' || match[0].length === 0) fail();
    i += (match as RegExpExecArray)[0].length;
  };
  const value = (): void => {
    ws();
    const ch = text[i];
    if (ch === '{') {
      i += 1;
      ws();
      if (text[i] === '}') {
        i += 1;
        return;
      }
      for (;;) {
        ws();
        if (text[i] !== '"') fail();
        string();
        ws();
        if (text[i] !== ':') fail();
        i += 1;
        value();
        ws();
        if (text[i] === ',') {
          i += 1;
          continue;
        }
        if (text[i] === '}') {
          i += 1;
          return;
        }
        fail();
      }
    }
    if (ch === '[') {
      i += 1;
      ws();
      if (text[i] === ']') {
        i += 1;
        return;
      }
      for (;;) {
        value();
        ws();
        if (text[i] === ',') {
          i += 1;
          continue;
        }
        if (text[i] === ']') {
          i += 1;
          return;
        }
        fail();
      }
    }
    if (ch === '"') return string();
    if (ch === 't') return literal('true');
    if (ch === 'f') return literal('false');
    if (ch === 'n') return literal('null');
    if (ch === '-' || (ch !== undefined && ch >= '0' && ch <= '9')) return number();
    fail();
  };
  try {
    if (text.charCodeAt(0) === 0xfeff) i = 1;
    value();
    ws();
    if (i < text.length) fail();
    return null;
  } catch (offset) {
    return typeof offset === 'number' ? Math.min(offset, text.length) : null;
  }
}

function offsetToLineColumn(content: string, offset: number): { line: number; column: number } {
  const before = content.slice(0, offset).split('\n');
  return { line: before.length, column: (before[before.length - 1]?.length ?? 0) + 1 };
}

/** `line`/`column` for a JSON.parse failure (AI-7): message hints first, then our own scan. */
export function jsonErrorLocation(content: string, message: string): { line: number; column: number } | null {
  const lineCol = /line (\d+) column (\d+)/i.exec(message);
  if (lineCol) return { line: Number(lineCol[1]), column: Number(lineCol[2]) };
  const position = /position (\d+)/i.exec(message);
  if (position) return offsetToLineColumn(content, Math.min(Number(position[1]), content.length));
  const offset = findJsonErrorOffset(content);
  return offset === null ? null : offsetToLineColumn(content, offset);
}

export interface JsonDraftError {
  line: number;
  column: number;
  message: string;
}

/** Live validation for the JSON editor: null when the draft parses (AI-7: line + column). */
export function jsonDraftError(content: string): JsonDraftError | null {
  try {
    JSON.parse(content);
    return null;
  } catch (err) {
    const message = (err as Error).message;
    const location = jsonErrorLocation(content, message) ?? { line: 1, column: 1 };
    // Engine messages can echo a slice of the input; keep only the short reason.
    const reason = message.split(/,\s*"|\s+in JSON at| \(line/)[0]?.trim() || 'Invalid JSON';
    return { ...location, message: reason };
  }
}

function scalarText(value: JsonValue): string {
  const type = jsonTypeOf(value);
  if (type === 'string') return JSON.stringify(value);
  if (type === 'array') return '[]';
  if (type === 'object') return '{}';
  return String(value);
}

const TABLE_ROW_LIMIT = 1000;

function JsonTable({ root, bytes }: { root: JsonValue; bytes: number }) {
  const [filter, setFilter] = useState('');
  const [copiedPath, setCopiedPath] = useState<string | null>(null);
  const timerRef = useRef<number | null>(null);
  const { leaves, total, maxDepth } = useMemo(() => flattenJson(root, TABLE_ROW_LIMIT), [root]);
  const needle = filter.trim().toLowerCase();
  const shown = useMemo(
    () =>
      !needle
        ? leaves
        : leaves.filter(
            (leaf) => leaf.path.toLowerCase().includes(needle) || scalarText(leaf.value).toLowerCase().includes(needle),
          ),
    [leaves, needle],
  );

  useEffect(
    () => () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    },
    [],
  );

  const copyPath = (path: string): void => {
    void copyToClipboard(path).then((ok) => {
      if (!ok) return;
      setCopiedPath(path);
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
      timerRef.current = window.setTimeout(() => {
        setCopiedPath(null);
        timerRef.current = null;
      }, 1400);
    });
  };

  return (
    <div className="json-table-wrap curio-scrollbar" data-testid="json-table-view">
      <div className="json-table-bar" data-print-hide>
        <div className="json-inline-stats">
          <span>
            <strong>{shown.length.toLocaleString()}</strong>
            {shown.length === total ? '' : ` of ${total.toLocaleString()}`} {total === 1 ? 'leaf' : 'leaves'}
          </span>
          <span aria-hidden="true">·</span>
          <span>
            depth <strong>{maxDepth}</strong>
          </span>
          <span aria-hidden="true">·</span>
          <span>{formatBytesShort(bytes)}</span>
        </div>
        <input
          type="search"
          className="json-tree-filter"
          placeholder="Filter paths or values…"
          aria-label="Filter JSON table"
          data-testid="json-table-filter"
          value={filter}
          onChange={(event) => setFilter(event.target.value)}
        />
      </div>
      <table className="json-table">
        <thead>
          <tr>
            <th scope="col">Path</th>
            <th scope="col">Type</th>
            <th scope="col">Value</th>
          </tr>
        </thead>
        <tbody>
          {shown.length === 0 ? (
            <tr>
              <td colSpan={3} className="json-v--null">
                No paths or values match “{filter.trim()}”.
              </td>
            </tr>
          ) : (
            shown.map((leaf) => {
              const cut = Math.max(leaf.path.lastIndexOf('.'), leaf.path.lastIndexOf('['));
              const parent = cut > 0 ? leaf.path.slice(0, cut) : '';
              const own = cut > 0 ? leaf.path.slice(cut) : leaf.path;
              return (
                <tr key={leaf.path} data-path={leaf.path} onClick={() => copyPath(leaf.path)}>
                  <td className="json-table__path">
                    <span>{parent}</span>
                    {own}
                    {copiedPath === leaf.path ? <em className="json-table__copied">copied</em> : null}
                  </td>
                  <td>
                    <span className={`json-pill json-pill--${leaf.type}`}>{leaf.type}</span>
                  </td>
                  <td className={`json-table__value json-v--${leaf.type}`}>{scalarText(leaf.value)}</td>
                </tr>
              );
            })
          )}
        </tbody>
      </table>
      {total > leaves.length ? (
        <p className="json-truncated">
          Showing the first {leaves.length.toLocaleString()} of {total.toLocaleString()} values. Use Raw or Tree for the rest.
        </p>
      ) : null}
    </div>
  );
}

const TREE_CHILD_PAGE = 200;

function matchesFilter(key: string | number | null, value: JsonValue, filter: string): boolean {
  if (!filter) return true;
  if (key !== null && String(key).toLowerCase().includes(filter)) return true;
  const type = jsonTypeOf(value);
  if (type === 'object' || type === 'array') {
    const entries = type === 'array' ? (value as JsonValue[]).map((child, index) => [index, child] as const) : Object.entries(value as Record<string, JsonValue>);
    return entries.some(([childKey, child]) => matchesFilter(childKey, child, filter));
  }
  return String(value).toLowerCase().includes(filter);
}

function JsonTreeNode({
  name,
  value,
  path,
  depth,
  openDepth,
  filter,
  onHoverPath,
}: {
  name: string | number | null;
  value: JsonValue;
  path: string;
  depth: number;
  openDepth: number;
  filter: string;
  onHoverPath: (nextPath: string) => void;
}) {
  const type = jsonTypeOf(value);
  const container = type === 'object' || type === 'array';
  const [open, setOpen] = useState(depth < openDepth);
  const [visible, setVisible] = useState(TREE_CHILD_PAGE);
  const { copied, copy } = useCopy(path);
  const label =
    name === null ? null : (
      <>
        <span className="json-tree__key">{typeof name === 'number' ? name : JSON.stringify(name)}</span>
        <span aria-hidden="true">:</span>
      </>
    );

  if (!container) {
    return (
      <li>
        <div className="json-tree__row" data-path={path} onMouseEnter={() => onHoverPath(path)}>
          <span className="json-tree__spacer" />
          {label}
          <span className={`json-tree__val json-v--${type}`}>{scalarText(value)}</span>
          <span className="json-tree__type">{type}</span>
          <button type="button" className="json-tree__copy" onClick={copy} aria-label={`Copy path ${path}`}>
            {copied ? 'Copied' : path}
          </button>
        </div>
      </li>
    );
  }

  const entries: [string | number, JsonValue][] =
    type === 'array' ? (value as JsonValue[]).map((child, index) => [index, child]) : Object.entries(value as Record<string, JsonValue>);
  const shown = filter ? entries.filter(([key, child]) => matchesFilter(key, child, filter)) : entries;
  const expanded = open || filter.length > 0;
  return (
    <li>
      <div className="json-tree__row" data-path={path} onMouseEnter={() => onHoverPath(path)}>
        <button
          type="button"
          className="json-tree__twisty"
          aria-expanded={expanded}
          aria-label={`${expanded ? 'Collapse' : 'Expand'} ${name === null ? 'root' : String(name)}`}
          onClick={() => setOpen((value) => !value)}
          disabled={filter.length > 0}
        >
          ▾
        </button>
        {label}
        <span className="json-tree__type">{type}</span>
        <span className="json-tree__count">
          {entries.length} {type === 'array' ? (entries.length === 1 ? 'item' : 'items') : entries.length === 1 ? 'key' : 'keys'}
        </span>
        <button type="button" className="json-tree__copy" onClick={copy} aria-label={`Copy path ${path}`}>
          {copied ? 'Copied' : path}
        </button>
      </div>
      {expanded && shown.length > 0 ? (
        <ul>
          {shown.slice(0, visible).map(([key, child]) => (
            <JsonTreeNode
              key={String(key)}
              name={key}
              value={child}
              path={childPath(path, key)}
              depth={depth + 1}
              openDepth={openDepth}
              filter={filter}
              onHoverPath={onHoverPath}
            />
          ))}
          {shown.length > visible ? (
            <li>
              <button type="button" className="snippet-btn" onClick={() => setVisible((count) => count + TREE_CHILD_PAGE)}>
                Show {Math.min(TREE_CHILD_PAGE, shown.length - visible)} more of {shown.length - visible}
              </button>
            </li>
          ) : null}
        </ul>
      ) : null}
    </li>
  );
}

function JsonTree({ root, onHoverPath }: { root: JsonValue; onHoverPath: (nextPath: string) => void }) {
  const [filter, setFilter] = useState('');
  // Expand/collapse all remounts the tree with a new default depth.
  const [layout, setLayout] = useState<{ epoch: number; openDepth: number }>({ epoch: 0, openDepth: 2 });
  const needle = filter.trim().toLowerCase();
  return (
    <div data-testid="json-tree-view">
      <div className="json-tree-bar" data-print-hide>
        <input
          type="search"
          className="json-tree-filter"
          placeholder="Filter keys and values…"
          aria-label="Filter keys and values"
          value={filter}
          onChange={(event) => setFilter(event.target.value)}
        />
        <button type="button" className="snippet-btn" onClick={() => setLayout(({ epoch }) => ({ epoch: epoch + 1, openDepth: Number.POSITIVE_INFINITY }))}>
          Expand all
        </button>
        <button type="button" className="snippet-btn" onClick={() => setLayout(({ epoch }) => ({ epoch: epoch + 1, openDepth: 1 }))}>
          Collapse all
        </button>
      </div>
      <div className="json-tree curio-scrollbar">
        <ul key={layout.epoch}>
          {needle && !matchesFilter(null, root, needle) ? (
            <li className="json-v--null">No keys or values match “{filter.trim()}”.</li>
          ) : (
            <JsonTreeNode
              name={null}
              value={root}
              path="$"
              depth={0}
              openDepth={layout.openDepth}
              filter={needle}
              onHoverPath={onHoverPath}
            />
          )}
        </ul>
      </div>
    </div>
  );
}

export function JsonViewer({ content, title }: { content: string; title?: string }) {
  // Deep link: `?json=table|tree` (Raw is the default and leaves no key).
  const [searchParams, setSearchParams] = useSearchParams();
  const mode: JsonMode = readJsonMode(searchParams);
  const setMode = (next: JsonMode): void => {
    replaceSearchParams(setSearchParams, (prev) => withParam(prev, 'json', next, 'raw'));
  };
  const [wrap, setWrap] = useState(false);
  const [hoverPath, setHoverPath] = useState('$');
  const parsed = useMemo((): { ok: true; value: JsonValue; formatted: string } | { ok: false; message: string } => {
    try {
      const value = JSON.parse(content) as JsonValue;
      return { ok: true, value, formatted: JSON.stringify(value, null, 2) };
    } catch (err) {
      return { ok: false, message: (err as Error).message };
    }
  }, [content]);
  const raw = parsed.ok ? parsed.formatted : content;
  const lines = useMemo(() => splitLines(raw), [raw]);
  const bytes = useByteSize(content);
  const fileName = snippetFileName(title, 'json');
  const effectiveMode: JsonMode = parsed.ok ? mode : 'raw';
  const summary = parsed.ok
    ? (() => {
        const type = jsonTypeOf(parsed.value);
        if (type === 'object') return `${Object.keys(parsed.value as object).length} keys · valid`;
        if (type === 'array') return `${(parsed.value as JsonValue[]).length} items · valid`;
        return `${type} · valid`;
      })()
    : 'invalid JSON';
  const location = parsed.ok ? null : jsonErrorLocation(content, parsed.message);

  return (
    <GistCard
      className="json-inspector"
      testId="json-viewer"
      icon="{ }"
      name={fileName}
      language="json"
      meta={`${summary} · ${formatBytesShort(bytes)}`}
      actions={
        <>
          <div className="json-modes" role="group" aria-label="JSON view">
            {(['raw', 'table', 'tree'] as const).map((value) => (
              <button
                key={value}
                type="button"
                aria-pressed={effectiveMode === value}
                disabled={!parsed.ok && value !== 'raw'}
                onClick={() => setMode(value)}
                data-testid={`json-mode-${value}`}
              >
                {value === 'raw' ? 'Raw' : value === 'table' ? 'Table' : 'Tree'}
              </button>
            ))}
          </div>
          {effectiveMode === 'raw' ? <WrapButton wrap={wrap} onToggle={() => setWrap((value) => !value)} /> : null}
          <CopyButton content={raw} />
          <DownloadButton content={raw} fileName={fileName} />
        </>
      }
      notice={
        parsed.ok ? null : (
          <div className="json-error" role="status" data-testid="json-parse-error">
            <strong>Invalid JSON</strong>
            <span>
              {location ? `line ${location.line}, column ${location.column}: ` : ''}
              {parsed.message}
            </span>
          </div>
        )
      }
      footer={
        <>
          <span>json</span>
          {effectiveMode === 'tree' && parsed.ok ? (
            <span className="gist-card__breadcrumb">Path: {hoverPath}</span>
          ) : (
            <span>{lines.length} lines</span>
          )}
          <span>{formatBytesShort(bytes)}</span>
        </>
      }
    >
      {effectiveMode === 'raw' || !parsed.ok ? (
        <div className="gist-card__body" data-testid="json-raw-view">
          <SnippetLines lines={lines} language="json" highlight={parsed.ok} wrap={wrap} />
        </div>
      ) : effectiveMode === 'table' ? (
        <JsonTable root={parsed.value} bytes={bytes} />
      ) : (
        <JsonTree root={parsed.value} onHoverPath={setHoverPath} />
      )}
    </GistCard>
  );
}
