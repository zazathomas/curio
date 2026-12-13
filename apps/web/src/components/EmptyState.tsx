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
 * Empty state with icon, title, explanation, optional CTA, and an optional
 * collapsible quick-copy snippet (UI-UX U1).
 */
export function EmptyState({ icon, title, description, action, snippet, secondary }: EmptyStateProps) {
  const [copied, setCopied] = useState(false);

  return (
    <div className="curio-card border border-[var(--color-line)] bg-[var(--color-surface)] p-10 text-center" data-testid="empty-state">
      {icon ? (
        <div
          aria-hidden="true"
          className="mx-auto grid h-12 w-12 place-items-center border border-[var(--color-line)] bg-[var(--color-surface-weak)] font-mono text-xl text-[var(--color-ink)]"
        >
          {icon}
        </div>
      ) : null}
      <h2 className="mt-4 font-mono text-base text-[var(--color-ink)]">{title}</h2>
      <p className="mx-auto mt-2 max-w-md text-sm text-[var(--color-muted)]">{description}</p>
      {action ? (
        <button
          type="button"
          onClick={action.onClick}
          className="mt-5 border border-[var(--color-ink)] bg-[var(--color-ink)] px-4 py-2 text-sm font-medium text-[var(--color-ink-inverted)] hover:bg-[var(--color-ink-soft)]"
        >
          {action.label}
        </button>
      ) : null}
      {secondary ? <div className="mt-3 text-sm">{secondary}</div> : null}
      {snippet ? (
        <details className="mx-auto mt-6 max-w-lg border border-[var(--color-line)] bg-[var(--color-surface-weak)] p-3 text-left">
          <summary className="cursor-pointer font-mono text-sm text-[var(--color-ink)]">{snippet.summary}</summary>
          <div className="mt-2 flex items-start gap-2">
            <code className="min-w-0 flex-1 overflow-x-auto bg-[var(--color-code-bg)] px-2 py-1.5 font-mono text-xs text-[var(--color-code-ink)]">
              {snippet.code}
            </code>
            <button
              type="button"
              className="shrink-0 border border-[var(--color-line)] px-2 py-1 text-xs text-[var(--color-ink)] hover:bg-[var(--color-surface-hover)]"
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
