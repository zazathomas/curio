import { useEffect, useMemo, useState } from 'react';

export interface DiffViewProps {
  unified: string;
  view?: 'unified' | 'side-by-side';
  file?: string;
  /** `table` (default) is the dense inline diff; `patch` renders the coloured review patch lines. */
  variant?: 'table' | 'patch';
}

interface DiffRow {
  kind: 'context' | 'add' | 'remove' | 'header';
  text: string;
  oldLine: number | null;
  newLine: number | null;
}

function parseUnifiedPatch(patch: string): DiffRow[] {
  const rows: DiffRow[] = [];
  let oldLine = 0;
  let newLine = 0;
  for (const line of patch.split('\n')) {
    if (line.startsWith('@@')) {
      const match = line.match(/@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
      if (match) {
        oldLine = Number(match[1]);
        newLine = Number(match[2]);
      }
      rows.push({ kind: 'header', text: line, oldLine: null, newLine: null });
      continue;
    }
    if (line.startsWith('---') || line.startsWith('+++') || line.startsWith('Index:')) {
      rows.push({ kind: 'header', text: line, oldLine: null, newLine: null });
      continue;
    }
    if (line.startsWith('+')) {
      rows.push({ kind: 'add', text: line.slice(1), oldLine: null, newLine });
      newLine += 1;
      continue;
    }
    if (line.startsWith('-')) {
      rows.push({ kind: 'remove', text: line.slice(1), oldLine, newLine: null });
      oldLine += 1;
      continue;
    }
    rows.push({ kind: 'context', text: line.startsWith(' ') ? line.slice(1) : line, oldLine, newLine });
    oldLine += 1;
    newLine += 1;
  }
  return rows;
}

/** Unified and side-by-side diff renderer (VS-4). */
export function DiffView({ unified, view = 'unified', file, variant = 'table' }: DiffViewProps) {
  const [mode, setMode] = useState<'unified' | 'side-by-side'>(view);
  const rows = useMemo(() => parseUnifiedPatch(unified), [unified]);

  const pairs = useMemo(() => {
    const out: { left: DiffRow | null; right: DiffRow | null }[] = [];
    let index = 0;
    while (index < rows.length) {
      const row = rows[index];
      if (!row) break;
      if (row.kind === 'context' || row.kind === 'header') {
        out.push({ left: row, right: row });
        index += 1;
        continue;
      }
      const removals: DiffRow[] = [];
      while (index < rows.length && rows[index]?.kind === 'remove') {
        removals.push(rows[index] as DiffRow);
        index += 1;
      }
      const additions: DiffRow[] = [];
      while (index < rows.length && rows[index]?.kind === 'add') {
        additions.push(rows[index] as DiffRow);
        index += 1;
      }
      const total = Math.max(removals.length, additions.length);
      for (let i = 0; i < total; i++) {
        out.push({ left: removals[i] ?? null, right: additions[i] ?? null });
      }
    }
    return out;
  }, [rows]);

  if (variant === 'patch') {
    if (unified.trim().length === 0) {
      return <p className="review-patch__empty">No textual changes.</p>;
    }
    return (
      <div className="review-patch__lines">
        {rows.map((row, index) =>
          row.kind === 'header' ? (
            <p key={index} className="review-patch__hunk">
              {row.text}
            </p>
          ) : (
            <pre key={index} className="review-patch__line" data-kind={row.kind}>
              <span aria-hidden="true" className="review-patch__sign">
                {row.kind === 'add' ? '+' : row.kind === 'remove' ? '-' : ' '}
              </span>
              {row.text || ' '}
            </pre>
          ),
        )}
      </div>
    );
  }

  if (unified.trim().length === 0) {
    return <p className="border border-[var(--color-line)] bg-[var(--color-surface)] p-4 text-sm text-[var(--color-muted)]">No textual changes.</p>;
  }

  return (
    <div className="border border-[var(--color-line)] bg-[var(--color-surface)]">
      <div className="flex flex-wrap items-center gap-2 border-b border-[var(--color-line)] p-2 text-sm">
        {file ? <code className="font-mono text-xs text-[var(--color-muted)]">{file}</code> : null}
        <div className="ml-auto flex gap-1" role="group" aria-label="Diff view mode">
          <button
            type="button"
            onClick={() => setMode('unified')}
            aria-pressed={mode === 'unified'}
            className={`px-2 py-1 font-mono text-xs ${mode === 'unified' ? 'border border-[var(--color-ink)] bg-[var(--color-ink)] font-medium text-[var(--color-ink-inverted)]' : 'border border-[var(--color-line)] hover:bg-[var(--color-surface-hover)]'}`}
          >
            Unified
          </button>
          <button
            type="button"
            onClick={() => setMode('side-by-side')}
            aria-pressed={mode === 'side-by-side'}
            className={`px-2 py-1 font-mono text-xs ${
              mode === 'side-by-side'
                ? 'border border-[var(--color-ink)] bg-[var(--color-ink)] font-medium text-[var(--color-ink-inverted)]'
                : 'border border-[var(--color-line)] hover:bg-[var(--color-surface-hover)]'
            }`}
          >
            Side by side
          </button>
        </div>
      </div>

      {mode === 'unified' ? (
        <table className="w-full border-collapse font-mono text-xs">
          <tbody>
            {rows.map((row, index) => (
              <tr
                key={index}
                className={
                  row.kind === 'add'
                    ? 'bg-[var(--color-success-soft)]'
                    : row.kind === 'remove'
                      ? 'bg-[var(--color-danger-soft)]'
                      : row.kind === 'header'
                        ? 'bg-[var(--color-surface-weak)] font-mono text-[var(--color-muted)]'
                        : ''
                }
              >
                <td className="w-12 select-none border-r border-[var(--color-line)] px-2 py-0.5 text-right text-[var(--color-muted)]">
                  {row.oldLine ?? ''}
                </td>
                <td className="w-12 select-none border-r border-[var(--color-line)] px-2 py-0.5 text-right text-[var(--color-muted)]">
                  {row.newLine ?? ''}
                </td>
                <td className="whitespace-pre-wrap px-2 py-0.5">
                  <span aria-hidden="true" className="mr-1 select-none text-[var(--color-muted)]">
                    {row.kind === 'add' ? '+' : row.kind === 'remove' ? '-' : ' '}
                  </span>
                  {row.text}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        <table className="w-full table-fixed border-collapse font-mono text-xs">
          <tbody>
            {pairs.map((pair, index) => (
              <tr key={index}>
                <td
                  className={`w-1/2 border-r border-[var(--color-line)] align-top ${
                    pair.left?.kind === 'remove' ? 'bg-[var(--color-danger-soft)]' : pair.left?.kind === 'header' ? 'bg-[var(--color-surface-weak)] text-[var(--color-muted)]' : ''
                  }`}
                >
                  <pre className="whitespace-pre-wrap px-2 py-0.5">{pair.left?.text ?? ''}</pre>
                </td>
                <td
                  className={`w-1/2 align-top ${
                    pair.right?.kind === 'add' ? 'bg-[var(--color-success-soft)]' : pair.right?.kind === 'header' ? 'bg-[var(--color-surface-weak)] text-[var(--color-muted)]' : ''
                  }`}
                >
                  <pre className="whitespace-pre-wrap px-2 py-0.5">{pair.right?.text ?? ''}</pre>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}

export function useDiffLoader(slug: string, from: number, to: number | null) {
  const [state, setState] = useState<{ unified: string; files: { file: string; patch: string; status: string }[]; error: string | null }>({
    unified: '',
    files: [],
    error: null,
  });
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const { api } = await import('../lib/api');
        const result = await api.diff(slug, from, to ?? undefined);
        if (!cancelled) setState({ unified: result.unified, files: result.files, error: null });
      } catch (err) {
        if (!cancelled) setState({ unified: '', files: [], error: (err as Error).message });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [slug, from, to]);
  return state;
}
