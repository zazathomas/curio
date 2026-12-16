export interface RawSourceEditorProps {
  content: string;
  readOnly: boolean;
  onChange: (next: string) => void;
  language?: string | null;
  rows?: number;
}

/** Raw source tab for editors with live preview after save (ED-1). */
export function RawSourceEditor({ content, readOnly, onChange, language, rows = 20 }: RawSourceEditorProps) {
  return (
    <div className="border border-[var(--color-line)] bg-[var(--color-surface)]">
      <div className="flex items-center gap-2 border-b border-[var(--color-line)] px-3 py-2 text-xs text-[var(--color-muted)]">
        <span>Raw source {readOnly ? '(read-only)' : '(editing updates the preview on save)'}</span>
        {language ? <code className="bg-[var(--color-canvas)] px-1.5 py-0.5">{language}</code> : null}
      </div>
      <textarea
        aria-label="Artifact source"
        data-testid="raw-source-textarea"
        value={content}
        readOnly={readOnly}
        onChange={(event) => onChange(event.target.value)}
        rows={rows}
        spellCheck={false}
        className="w-full resize-y  bg-[var(--color-code-bg)] px-3 py-2 font-mono text-xs text-[var(--color-code-ink)] outline-none"
      />
    </div>
  );
}
