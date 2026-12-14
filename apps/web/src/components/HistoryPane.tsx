import { useEffect, useRef, useState } from 'react';
import { Check, Copy, History } from 'lucide-react';
import { Link } from 'react-router-dom';
import type { VersionView } from '../lib/api';
import { copyToClipboard } from '../lib/handoff';

/** How long the button reads "Copied" before returning to its resting label. */
const COPIED_RESET_MS = 2_000;
/** Newest versions shown before the full-history link takes over. */
const VISIBLE_VERSIONS = 6;

export interface HistoryPaneProps {
  slug: string;
  versions: readonly VersionView[];
  /** Version currently on screen; its row is marked and the others link to the snapshot. */
  currentVersion: number;
  /** The "Continue with an agent" handoff text (`continueInAgentPrompt`). */
  handoffPrompt: string;
}

/** Who produced a version, as far as the immutable row records it. */
function updatedBy(version: VersionView): string {
  const client = version.client?.trim();
  return client.length > 0 ? client : 'unknown client';
}

/**
 * Reader context pane's History tab (viewer task).
 *
 * Version history is the reader's second-most-used surface after the comments, so it shares the
 * same right pane: the newest versions link to their exact snapshot, the full history page keeps
 * the diff view, and the agent handoff prompt is offered inline instead of behind a menu. It is
 * presentational: `ArtifactPage` owns the version list and the prompt text, so this pane never
 * fetches anything on its own.
 */
export function HistoryPane({ slug, versions, currentVersion, handoffPrompt }: HistoryPaneProps) {
  const [copied, setCopied] = useState(false);
  const resetTimerRef = useRef<number | null>(null);
  const aliveRef = useRef(true);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      if (resetTimerRef.current !== null) window.clearTimeout(resetTimerRef.current);
    };
  }, []);

  // The pane is keyed by artifact, but a version list change may reorder it; a stale "Copied"
  // must not survive into a different artifact's prompt.
  useEffect(() => {
    setCopied(false);
    if (resetTimerRef.current !== null) window.clearTimeout(resetTimerRef.current);
    resetTimerRef.current = null;
  }, [slug]);

  const copyHandoff = async (): Promise<void> => {
    const ok = await copyToClipboard(handoffPrompt);
    if (!aliveRef.current || !ok) return;
    setCopied(true);
    if (resetTimerRef.current !== null) window.clearTimeout(resetTimerRef.current);
    resetTimerRef.current = window.setTimeout(() => {
      if (aliveRef.current) setCopied(false);
    }, COPIED_RESET_MS);
  };

  const visible = versions.slice(0, VISIBLE_VERSIONS);

  return (
    <div className="workspace-pane__body" data-testid="history-pane">
      <h3 className="workspace-pane__heading">
        <History aria-hidden="true" />
        Version history
      </h3>
      {visible.length > 0 ? (
        <ul className="workspace-pane__list">
          {visible.map((entry) => {
            const current = entry.version === currentVersion;
            return (
              <li key={entry.version}>
                <Link
                  to={current ? `/a/${slug}` : `/a/${slug}/v/${entry.version}`}
                  aria-current={current ? 'page' : undefined}
                  title={new Date(entry.created_at).toLocaleString()}
                  data-testid={`history-row-${entry.version}`}
                  className="workspace-pane__row"
                >
                  <span className="workspace-pane__row-version">v{entry.version}</span>
                  <span className="workspace-pane__row-meta">· Updated by {updatedBy(entry)}</span>
                  {current ? <span className="workspace-pane__row-current">current</span> : null}
                </Link>
              </li>
            );
          })}
        </ul>
      ) : (
        <p className="workspace-pane__empty">No versions are visible to you.</p>
      )}
      <Link to={`/a/${slug}/history`} className="workspace-pane__link" data-testid="history-open-full">
        Open full history
      </Link>

      <h3 className="workspace-pane__heading">
        <Copy aria-hidden="true" />
        Continue with an agent
      </h3>
      <pre className="workspace-pane__prompt">{handoffPrompt}</pre>
      <button
        type="button"
        onClick={() => void copyHandoff()}
        data-testid="history-copy-handoff"
        data-state={copied ? 'copied' : 'idle'}
        className="btn btn-soft workspace-pane__copy"
      >
        {copied ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
        {copied ? 'Copied' : 'Copy'}
      </button>
    </div>
  );
}
