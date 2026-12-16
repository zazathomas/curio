import { memo, useCallback, useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent } from 'react';
import {
  formatBytesShort,
  jsonDraftError,
  snippetFileName,
  type JsonDraftError,
} from '../viewers/DocViewers';
import '../viewers/doc-viewers.css';
import './source-editor.css';

/**
 * In-place editor for Code, JSON and Plain text artifacts.
 *
 * It keeps the reader's look (Gist card for code/JSON, ruled notepad for text) and edits in a
 * transparent textarea laid exactly over a highlight.js rendering of the same text, so typing,
 * selection, IME and undo are the browser's own. Tab/Shift+Tab indent and outdent (Esc then Tab
 * moves focus on), Enter keeps the indent, ⌘/Ctrl+S saves. JSON is validated live with the
 * error's line and column; the page blocks saving until it parses. No new dependencies.
 */

type SourceEditorKind = 'code' | 'json' | 'text';

export interface SourceEditorProps {
  content: string;
  onChange: (next: string) => void;
  kind: SourceEditorKind;
  /** Highlight.js language for code artifacts (read-only here; it is set at publish time). */
  language?: string | null;
  title?: string;
  /** ⌘/Ctrl+S inside the editor. */
  onSave?: () => void;
}

const INDENT = '  ';
/** Above this size the overlay is plain text: highlighting would cost more than it helps. */
const HIGHLIGHT_LIMIT = 200_000;
const EXT: Record<string, string> = {
  typescript: 'ts', javascript: 'js', tsx: 'tsx', jsx: 'jsx', python: 'py', go: 'go', rust: 'rs', java: 'java',
  kotlin: 'kt', swift: 'swift', ruby: 'rb', php: 'php', c: 'c', cpp: 'cpp', csharp: 'cs', sql: 'sql', bash: 'sh',
  yaml: 'yaml', toml: 'toml', xml: 'xml', html: 'html', css: 'css', diff: 'diff', text: 'txt',
};

/**
 * Replace `[start, end)` with `text` through the editing pipeline so the browser keeps it on the
 * undo stack, falling back to `setRangeText` (which still fires `input`).
 */
function replaceRange(area: HTMLTextAreaElement, start: number, end: number, text: string, select?: [number, number]): void {
  area.focus();
  area.setSelectionRange(start, end);
  const inserted = typeof document.execCommand === 'function' && document.execCommand('insertText', false, text);
  if (!inserted) {
    area.setRangeText(text, start, end, 'end');
    area.dispatchEvent(new Event('input', { bubbles: true }));
  }
  if (select) area.setSelectionRange(select[0], select[1]);
}

/** Indent (or outdent) every line touched by the selection; returns false when nothing changed. */
export function indentLines(
  value: string,
  selStart: number,
  selEnd: number,
  outdent: boolean,
): { start: number; end: number; text: string; selStart: number; selEnd: number } | null {
  const lineStart = value.lastIndexOf('\n', selStart - 1) + 1;
  // A selection ending at the start of a line does not include that line.
  const effectiveEnd = selEnd > selStart && value[selEnd - 1] === '\n' ? selEnd - 1 : selEnd;
  const nextBreak = value.indexOf('\n', effectiveEnd);
  const lineEnd = nextBreak === -1 ? value.length : nextBreak;
  const lines = value.slice(lineStart, lineEnd).split('\n');
  let firstDelta = 0;
  let totalDelta = 0;
  const next = lines.map((line, index) => {
    if (!outdent) {
      if (index === 0) firstDelta = INDENT.length;
      totalDelta += INDENT.length;
      return INDENT + line;
    }
    const strip = line.startsWith(INDENT) ? INDENT.length : line.startsWith('\t') || line.startsWith(' ') ? 1 : 0;
    if (index === 0) firstDelta = -strip;
    totalDelta -= strip;
    return line.slice(strip);
  });
  if (totalDelta === 0) return null;
  return {
    start: lineStart,
    end: lineEnd,
    text: next.join('\n'),
    selStart: Math.max(lineStart, selStart + firstDelta),
    selEnd: Math.max(lineStart, selEnd + totalDelta),
  };
}

/** The text to insert for Enter: newline + the current line's indent (+1 level after an opener). */
export function newlineWithIndent(value: string, caret: number): string {
  const lineStart = value.lastIndexOf('\n', caret - 1) + 1;
  const line = value.slice(lineStart, caret);
  const indent = /^[\t ]*/.exec(line)?.[0] ?? '';
  const opener = /[[{(]\s*$/.test(line) || /:\s*$/.test(line);
  return `\n${indent}${opener ? INDENT : ''}`;
}

type Hljs = typeof import('highlight.js/lib/common').default;

/** Lazily load highlight.js once for the editor (shared with the reader's chunk). */
function useHljs(enabled: boolean): Hljs | null {
  const [hljs, setHljs] = useState<Hljs | null>(null);
  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    void import('highlight.js/lib/common').then(({ default: lib }) => {
      if (!cancelled) setHljs(() => lib);
    });
    return () => {
      cancelled = true;
    };
  }, [enabled]);
  return hljs;
}

/**
 * One editor line, highlighted exactly like the reader (`hljs.highlightElement` on the line's
 * text node). Rows are memoized, so a keystroke only re-highlights the line it changed.
 */
const SourceRow = memo(function SourceRow({
  number,
  text,
  language,
  hljs,
  error,
}: {
  number: number;
  text: string;
  language: string | null;
  hljs: Hljs | null;
  error: boolean;
}) {
  const codeRef = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    const code = codeRef.current;
    if (!code) return;
    code.removeAttribute('data-highlighted');
    code.className = 'source-row__code';
    // A zero-width space keeps empty lines one line tall, like the reader's non-breaking space.
    code.textContent = text || '\u200b';
    if (!text || !hljs || !language || !hljs.getLanguage(language)) return;
    code.classList.add(`language-${language}`);
    hljs.highlightElement(code);
  }, [text, language, hljs]);
  return (
    <div className={`source-row${error ? ' is-error' : ''}`} data-line={number}>
      <span className="source-row__num">{number}</span>
      <code ref={codeRef} className="source-row__code" />
    </div>
  );
});

/**
 * The reader's line table, rebuilt for editing: every line is a row (number + code) with the
 * reader's exact font, line height, gutter and padding, and a transparent textarea is laid over
 * the code column with the same metrics. Wrapped lines grow their row, so numbers stay on the
 * first visual line of each logical line in both wrap modes.
 */
function SourceArea({
  value,
  onChange,
  language,
  highlight,
  wrap,
  errorLine,
  onSave,
  label,
}: {
  value: string;
  onChange: (next: string) => void;
  language: string | null;
  highlight: boolean;
  wrap: boolean;
  errorLine: number | null;
  onSave?: (() => void) | undefined;
  label: string;
}) {
  const escapedRef = useRef(false);
  const lines = useMemo(() => value.split('\n'), [value]);
  const canHighlight = highlight && Boolean(language) && value.length <= HIGHLIGHT_LIMIT;
  const hljs = useHljs(canHighlight);
  const digits = String(lines.length).length;

  const onKeyDown = useCallback(
    (event: KeyboardEvent<HTMLTextAreaElement>) => {
      const area = event.currentTarget;
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's') {
        event.preventDefault();
        onSave?.();
        return;
      }
      if (event.key === 'Escape') {
        // Esc, then Tab, leaves the editor (keyboard trap escape hatch).
        escapedRef.current = true;
        return;
      }
      if (event.key === 'Tab' && !event.metaKey && !event.ctrlKey && !event.altKey) {
        if (escapedRef.current) {
          escapedRef.current = false;
          return;
        }
        event.preventDefault();
        const { selectionStart: start, selectionEnd: end } = area;
        const multiLine = value.slice(start, end).includes('\n');
        if (!event.shiftKey && !multiLine) {
          replaceRange(area, start, end, INDENT);
          return;
        }
        const change = indentLines(value, start, end, event.shiftKey);
        if (change) replaceRange(area, change.start, change.end, change.text, [change.selStart, change.selEnd]);
        return;
      }
      escapedRef.current = false;
      if (event.key === 'Enter' && !event.shiftKey && !event.metaKey && !event.ctrlKey && !event.altKey && !event.nativeEvent.isComposing) {
        event.preventDefault();
        replaceRange(area, area.selectionStart, area.selectionEnd, newlineWithIndent(value, area.selectionStart));
      }
    },
    [value, onSave],
  );

  return (
    <div
      className={`source-area ${wrap ? 'is-wrapped' : ''}`}
      style={{ '--src-digits': digits } as CSSProperties}
      data-testid="source-editor-area"
    >
      <div className="source-area__scroll curio-scrollbar">
        <div className="source-area__inner">
          <div className="source-area__rows" aria-hidden="true">
            {lines.map((_line, index) => (
              <SourceRow
                key={index}
                number={index + 1}
                text={lines[index] ?? ''}
                language={canHighlight ? language : null}
                hljs={canHighlight ? hljs : null}
                error={errorLine === index + 1}
              />
            ))}
          </div>
          <textarea
            aria-label={label}
            value={value}
            onChange={(event) => onChange(event.target.value)}
            onKeyDown={onKeyDown}
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
            autoComplete="off"
            wrap={wrap ? 'soft' : 'off'}
            data-testid="source-editor-input"
            className="source-area__input"
          />
        </div>
      </div>
    </div>
  );
}

function EditingPill() {
  return (
    <span className="source-editor__pill" data-testid="source-editor-pill">
      <i aria-hidden="true" />
      Editing
    </span>
  );
}

export function SourceEditor({ content, onChange, kind, language = null, title, onSave }: SourceEditorProps) {
  const [wrap, setWrap] = useState(kind === 'text');
  const lines = useMemo(() => content.split('\n').length, [content]);
  const bytes = useMemo(() => new TextEncoder().encode(content).byteLength, [content]);
  // JSON validation walks the whole draft; defer it so typing stays immediate on large files.
  const deferredContent = useDeferredValue(content);
  const jsonError: JsonDraftError | null = useMemo(
    () => (kind === 'json' ? jsonDraftError(deferredContent) : null),
    [kind, deferredContent],
  );

  const format = (): void => {
    if (kind !== 'json' || jsonError) return;
    try {
      const pretty = JSON.stringify(JSON.parse(content), null, 2) + (content.endsWith('\n') ? '\n' : '');
      if (pretty === content) return;
      const area = document.querySelector<HTMLTextAreaElement>('[data-testid="source-editor-input"]');
      if (area) replaceRange(area, 0, area.value.length, pretty);
      else onChange(pretty);
    } catch {
      /* jsonError already reports it */
    }
  };

  const meta = `${lines} ${lines === 1 ? 'line' : 'lines'} · ${formatBytesShort(bytes)}`;
  const hint = `Tab indents · Esc then Tab leaves · ${navigator.platform?.toLowerCase().includes('mac') ? '⌘' : 'Ctrl+'}S saves`;

  if (kind === 'text') {
    const fileName = snippetFileName(title, 'txt');
    return (
      <div className="notepad-stage print-surface source-editor" data-testid="source-editor" data-kind="text">
        <div className="notepad">
          <div className="notepad__head" data-print-hide>
            <span className="notepad__name">{fileName}</span>
            <EditingPill />
            <span>{meta}</span>
            <span className="notepad__actions">
              <button type="button" className="snippet-btn" aria-pressed={wrap} onClick={() => setWrap((value) => !value)}>
                {wrap ? 'Wrap: on' : 'Wrap: off'}
              </button>
            </span>
          </div>
          <div className="notepad__sheet source-editor__sheet">
            <SourceArea
              value={content}
              onChange={onChange}
              language={null}
              highlight={false}
              wrap={wrap}
              errorLine={null}
              onSave={onSave}
              label="Edit text"
            />
          </div>
          <p className="source-editor__hint">{hint}</p>
        </div>
      </div>
    );
  }

  const lang = kind === 'json' ? 'json' : language ?? 'text';
  const fileName = snippetFileName(title, kind === 'json' ? 'json' : EXT[lang] ?? 'txt');
  return (
    <div className="gist-stage print-surface source-editor" data-testid="source-editor" data-kind={kind}>
      <section className={`gist-card ${kind === 'json' ? 'json-inspector' : ''}`}>
        <header className="gist-card__head" data-print-hide>
          <span className="gist-card__icon" aria-hidden="true">
            {kind === 'json' ? '{ }' : (EXT[lang] ?? lang).slice(0, 3)}
          </span>
          <div className="gist-card__title">
            <div className="gist-card__name" title={fileName}>
              {fileName}
            </div>
            <div className="gist-card__sub">
              <span className="gist-card__lang" title="Set when the artifact was published">
                {kind === 'json' ? 'json' : language ?? 'plain text'}
              </span>
              <EditingPill />
              <span>{meta}</span>
            </div>
          </div>
          <div className="gist-card__actions">
            {kind === 'json' ? (
              <button
                type="button"
                className="snippet-btn"
                onClick={format}
                disabled={jsonError !== null}
                title={jsonError ? 'Fix the JSON error to format' : 'Pretty-print with 2-space indent'}
                data-testid="source-editor-format"
              >
                Format
              </button>
            ) : null}
            <button type="button" className="snippet-btn" aria-pressed={wrap} onClick={() => setWrap((value) => !value)}>
              {wrap ? 'Wrap: on' : 'Wrap: off'}
            </button>
          </div>
        </header>
        {jsonError ? (
          <div className="json-error" role="status" data-testid="source-editor-json-error">
            <strong>Invalid JSON</strong>
            <span>
              line {jsonError.line}, column {jsonError.column}: {jsonError.message}
            </span>
          </div>
        ) : kind === 'json' ? (
          <div className="source-editor__valid" role="status" data-testid="source-editor-json-valid">
            Valid JSON
          </div>
        ) : null}
        <div className="gist-card__body source-editor__body">
          <SourceArea
            value={content}
            onChange={onChange}
            language={lang === 'text' ? null : lang}
            highlight={lang !== 'text'}
            wrap={wrap}
            errorLine={jsonError?.line ?? null}
            onSave={onSave}
            label={kind === 'json' ? 'Edit JSON' : 'Edit code'}
          />
        </div>
        <footer className="gist-card__foot" data-print-hide>
          <span>{hint}</span>
        </footer>
      </section>
    </div>
  );
}
