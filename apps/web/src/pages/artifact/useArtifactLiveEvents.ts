import { useEffect, useRef, useState } from 'react';
import { api, ApiError, type AgentProgressPhase } from '../../lib/api';
import type { RefreshStatusEvent } from '../../lib/refresh';
import {
  agentProgressKey,
  applyAgentProgressFrame,
  isTerminalAgentPhase,
  removeAgentRun,
  type AgentProgress,
} from './agentProgress';
import type { ViewerRefs } from './viewerRefs';

export interface ArtifactLiveEventsInput {
  slug: string;
  enabled: boolean;
  /** Only the normal, signed-in latest viewer can follow unpublished room edits. */
  previewVersion: number | null;
  refs: ViewerRefs;
  setLiveVersion: (value: number | null) => void;
  refreshComments: (slug: string) => void;
  onRefreshStatus: (event: RefreshStatusEvent) => void;
  onProposalsChanged: () => void;
  onAccessRevoked: () => void;
  onArtifactDeleted: () => void;
  /** The browser re-established the stream: re-read authorized state once. */
  onReconnected: () => void;
  announce: (message: string) => void;
}

export interface ArtifactLiveEvents {
  agentProgress: AgentProgress;
  preview: string | null;
}

/**
 * One live SSE subscription per artifact, owned by one effect.
 *
 * Handlers live in a ref, so a render that changes a callback (comments refresh, proposal badge,
 * reconnect reload) never tears down and re-adds the listeners — a reconnect can therefore not
 * double-subscribe. The browser retries a dropped stream on the same EventSource; the second
 * `open` is treated as a reconnect and asks the page to refresh authorized state, while the
 * normal dirty-draft and pinned-version guards decide whether that refresh may paint.
 */
export function useArtifactLiveEvents(input: ArtifactLiveEventsInput): ArtifactLiveEvents {
  const handlersRef = useRef(input);
  handlersRef.current = input;
  const { slug, enabled } = input;
  const [agentProgress, setAgentProgress] = useState<AgentProgress>({});
  const timersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const openedRef = useRef(false);
  const { previewVersion } = input;
  const [scene, setScene] = useState<{ slug: string; version: number; content: string | null } | null>(null);
  const refreshPreview = useRef<() => void>(() => {});

  useEffect(() => {
    setScene(null);
    if (!enabled || previewVersion === null) return;
    const controller = new AbortController();
    let reading = false;
    let queued = false;
    let retry: number | undefined;
    let failures = 0;
    // Coalesce bursts without cancelling a slow read on every keystroke. Never put
    // an autosave into the editor draft, version cache or published source baseline.
    const refresh = async () => {
      if (reading) { queued = true; return; }
      window.clearTimeout(retry);
      reading = true;
      try {
        const signal = typeof AbortSignal.any === 'function' && typeof AbortSignal.timeout === 'function'
          ? AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)])
          : controller.signal;
        const result = await api.livePreview(slug, signal);
        if (controller.signal.aborted) return;
        failures = 0;
        if (result.version === previewVersion) setScene({ slug, ...result });
        else if (result.version > previewVersion) handlersRef.current.setLiveVersion(result.version);
      } catch (error) {
        if (controller.signal.aborted) return;
        if (error instanceof ApiError && (error.status === 401 || error.status === 403)) {
          setScene(null);
          handlersRef.current.onReconnected();
        } else if (!(error instanceof ApiError) || error.status >= 500) {
          // A transient failure on the last edit may never be followed by another event.
          if (++failures <= 3) retry = window.setTimeout(refresh, 500 * 2 ** (failures - 1));
        }
      } finally {
        reading = false;
        if (queued && !controller.signal.aborted) { queued = false; void refresh(); }
      }
    };
    refreshPreview.current = refresh;
    void refresh();
    window.addEventListener('focus', refresh);
    return () => {
      controller.abort();
      window.clearTimeout(retry);
      refreshPreview.current = () => {};
      window.removeEventListener('focus', refresh);
    };
  }, [slug, enabled, previewVersion]);

  useEffect(() => {
    if (!slug || !enabled) return;
    openedRef.current = false;
    const handlers = (): ArtifactLiveEventsInput => handlersRef.current;
    const source = new EventSource(`/api/artifacts/${encodeURIComponent(slug)}/events`);

    source.addEventListener('open', () => {
      // The first open establishes the stream; every later one is a browser retry after a drop.
      if (openedRef.current) handlers().onReconnected();
      openedRef.current = true;
    });

    source.addEventListener('ready', () => refreshPreview.current());
    source.addEventListener('collab_updated', () => refreshPreview.current());

    // The server dropped live frames while the client was away; refetch authorized state instead
    // of applying a partial backlog.
    source.addEventListener('resync', () => {
      refreshPreview.current();
      handlers().onReconnected();
    });

    source.addEventListener('version_updated', (event) => {
      try {
        const data = JSON.parse((event as MessageEvent<string>).data) as {
          version: number;
          author_via?: string;
        };
        const current = handlers();
        if (current.refs.isBoardRef.current && data.version <= current.refs.boardVersionRef.current) {
          if (data.author_via === 'agent') {
            current.refreshComments(slug);
          }
          return;
        }
        current.setLiveVersion(data.version);
        // UI-UX U5: polite screen-reader announcement for live version arrivals.
        current.announce(`Updated to version ${data.version}`);
      } catch {
        /* ignore malformed frames */
      }
    });

    // M28: push storage updates into the live sandbox without reloading the iframe.
    source.addEventListener('storage_updated', (event) => {
      try {
        const data = JSON.parse((event as MessageEvent<string>).data) as {
          namespace?: string;
          key?: string;
          updated_at?: number;
        };
        if (typeof data.key === 'string' && data.key.length > 0) {
          window.dispatchEvent(
            new CustomEvent('curio:storage-updated', {
              detail: {
                slug,
                key: data.key,
                updated_at: typeof data.updated_at === 'number' ? data.updated_at : Date.now(),
              },
            }),
          );
        }
      } catch {
        /* ignore malformed frames */
      }
    });

    source.addEventListener('refresh_status', (event) => {
      try {
        const data = JSON.parse((event as MessageEvent<string>).data) as RefreshStatusEvent;
        // M28: the frame describes the latest attempt only; the remembered last success is kept
        // across failures so the viewer can always say how old the good data is.
        handlers().onRefreshStatus(data);
      } catch {
        /* ignore malformed frames */
      }
    });

    // M24: a new or resolved proposal refreshes the toolbar badge without a reload.
    source.addEventListener('proposal_created', () => {
      handlers().onProposalsChanged();
    });
    source.addEventListener('proposal_resolved', () => {
      handlers().onProposalsChanged();
    });

    // Reactions (👀/✅/❌ from agents, or anyone else) arrive as comment_activity; without this
    // listener they only showed up after a manual reload.
    source.addEventListener('comment_activity', (event) => {
      try {
        const data = JSON.parse((event as MessageEvent<string>).data) as { comment_id?: unknown };
        if (typeof data.comment_id !== 'string') return;
        handlers().refreshComments(slug);
      } catch {
        /* ignore malformed frames */
      }
    });

    source.addEventListener('agent_progress', (event) => {
      try {
        const data = JSON.parse((event as MessageEvent<string>).data) as {
          comment_id?: string;
          handle?: string;
          phase?: AgentProgressPhase;
          detail?: string | null;
          ts?: number;
        };
        if (
          typeof data.comment_id !== 'string' ||
          typeof data.handle !== 'string' ||
          typeof data.phase !== 'string'
        ) {
          return;
        }
        const frame = {
          comment_id: data.comment_id,
          handle: data.handle,
          phase: data.phase,
          detail: data.detail,
          ts: data.ts,
        };
        const key = agentProgressKey(frame);
        const existingTimer = timersRef.current.get(key);
        if (existingTimer) {
          clearTimeout(existingTimer);
          timersRef.current.delete(key);
        }
        if (isTerminalAgentPhase(frame.phase)) {
          // The live feed is over; the persisted run summary takes over on the next comment refresh.
          setAgentProgress((current) => removeAgentRun(current, key));
          handlers().refreshComments(slug);
          return;
        }
        setAgentProgress((current) => applyAgentProgressFrame(current, frame));
        const timer = setTimeout(() => {
          timersRef.current.delete(key);
          setAgentProgress((current) => removeAgentRun(current, key));
        }, 120_000);
        timersRef.current.set(key, timer);
      } catch {
        /* ignore malformed frames */
      }
    });

    source.addEventListener('error', () => {
      // A terminal failure (401/403/404 or a non-SSE response) closes the EventSource for good;
      // an explicit close releases its listeners. Transient drops stay CONNECTING so the browser
      // keeps its normal reconnect behavior.
      if (source.readyState === EventSource.CLOSED) source.close();
    });
    source.addEventListener('access_revoked', () => {
      source.close();
      handlers().onAccessRevoked();
    });
    source.addEventListener('artifact_deleted', () => {
      source.close();
      handlers().onArtifactDeleted();
    });

    return () => {
      source.close();
      for (const timer of timersRef.current.values()) clearTimeout(timer);
      timersRef.current.clear();
      setAgentProgress({});
    };
  }, [slug, enabled]);

  const preview = scene?.slug === slug && scene.version === previewVersion ? scene.content : null;
  return { agentProgress, preview };
}
