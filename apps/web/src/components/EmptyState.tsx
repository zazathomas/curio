import { useState, type ReactNode } from 'react';
import { copyToClipboard } from '../lib/handoff';

export interface EmptyStateAction {
  label: string;
  onClick: () => void;
}

export interface EmptyStateSnippet {
  /** Collapsible summary, e.g. "Connect an MCP agent". */
  summary: string;
  /** Quick-copy snippet (e.g. an npx command). */
  code: string;
}

export interface EmptyStateProps {
  icon?: ReactNode;
  title: string;
  description: ReactNode;
  action?: EmptyStateAction;
  snippet?: EmptyStateSnippet;
  /** Extra links/controls under the primary CTA (e.g. "Clear filters"). */
  secondary?: ReactNode;
}

/**
 * Refined empty state: a centered quiet icon, a bold short title, one line of
 * explanation, an optional primary CTA, and an optional collapsible quick-copy
 * snippet (UI-UX U1). Secondary controls (Clear filters, View owned) sit directly
 * under the CTA as soft buttons.
 */
export function EmptyState({ icon, title, description, action, snippet, secondary }: EmptyStateProps) {
  const [copied, setCopied] = useState(false);

  return (
    <div className="mx-auto max-w-md px-4 py-10 text-center" data-testid="empty-state">
      {icon ? (
        <div aria-hidden="true" className="mx-auto mb-4 grid h-11 w-11 place-items-center text-[var(--color-muted)]">
          {icon}
        </div>
      ) : null}
      <h2 className="text-base font-semibold tracking-[-0.02em] text-[var(--color-ink)]">{title}</h2>
      <p className="mx-auto mt-2 max-w-sm text-sm leading-relaxed text-[var(--color-muted)]">{description}</p>
      {action ? (
        <button type="button" onClick={action.onClick} className="btn btn-primary mt-5">
          {action.label}
        </button>
      ) : null}
      {secondary ? <div className="mt-3 flex flex-wrap justify-center gap-2 text-sm">{secondary}</div> : null}
      {snippet ? (
        <details className="mx-auto mt-6 max-w-md border border-[var(--color-line)] bg-[var(--color-surface-weak)] p-3 text-left">
          <summary className="cursor-pointer font-mono text-sm text-[var(--color-ink)]">{snippet.summary}</summary>
          <div className="mt-2 flex items-start gap-2">
            <code className="min-w-0 flex-1 overflow-x-auto bg-[var(--color-code-bg)] px-2 py-1.5 font-mono text-xs text-[var(--color-code-ink)]">
              {snippet.code}
            </code>
            <button
              type="button"
              className="btn btn-soft shrink-0"
              onClick={() => {
                void copyToClipboard(snippet.code).then((ok) => setCopied(ok));
              }}
            >
              {copied ? 'Copied' : 'Copy'}
            </button>
          </div>
        </details>
      ) : null}
    </div>
  );
}
