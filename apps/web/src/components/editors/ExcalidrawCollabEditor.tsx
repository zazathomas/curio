import { useEffect, useMemo, useRef, useState, type ComponentType } from 'react';
import type * as Y from 'yjs';
import type { ExcalidrawImperativeAPI, ExcalidrawProps } from '@excalidraw/excalidraw/types';
import type { OrderedExcalidrawElement } from '@excalidraw/excalidraw/element/types';
import { CurioCollabProvider, type CollabStatus } from '../../lib/collab';
import { ANCHOR_EVENTS } from '../../lib/anchors';
import { useFollowPresenter } from '../../lib/follow';
import { CollaboratorChips, FollowBanner } from '../PresenceChips';
import { PresenceBadge, type CollabEditorProps } from './MarkdownCollabEditor';

/** Excalidraw scenes are serialized by the library itself; only `id` is relied on here. */
interface SceneElement extends Record<string, unknown> {
  id: string;
  isDeleted?: boolean;
}

declare global {
  interface Window {
    /** Keep Excalidraw's font/assets resolver local (no CDN egress). */
    EXCALIDRAW_ASSET_PATH?: string;
  }
}

/**
 * Excalidraw whiteboard with element-level Yjs sync (ED-2).
 *
 * Every element lives in the room's `Y.Map("elements")` (id → serialized element), so two
 * viewers editing different shapes merge cleanly. Non-editors get a read-only canvas.
 */
export function ExcalidrawCollabEditor({
  slug,
  editable,
  user,
  onReadOnly,
  onAccessRevoked,
  onSelectionChange,
}: CollabEditorProps) {
  const [status, setStatus] = useState<CollabStatus>('connecting');
  const [participants, setParticipants] = useState(1);
  const [readOnly, setReadOnly] = useState(!editable);
  const [Excalidraw, setExcalidraw] = useState<ComponentType<ExcalidrawProps> | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [elementCount, setElementCount] = useState(0);
  const apiRef = useRef<ExcalidrawImperativeAPI | null>(null);
  const applyingRemote = useRef(false);
  const sceneReadyRef = useRef(false);
  const resetTimerRef = useRef<number | null>(null);

  // Stable provider: callbacks live in a ref so the Y.Doc and socket are not recreated.
  const callbacks = useRef({ onReadOnly, onAccessRevoked });
  useEffect(() => {
    callbacks.current = { onReadOnly, onAccessRevoked };
  }, [onReadOnly, onAccessRevoked]);
  const provider = useMemo(
    () =>
      new CurioCollabProvider({
        slug,
        onStatus: setStatus,
        onReadOnly: (reason) => {
          setReadOnly(true);
          callbacks.current.onReadOnly?.(reason);
        },
        onAccessRevoked: () => callbacks.current.onAccessRevoked?.(),
      }),
    [slug],
  );
  const elementsMap = provider.doc.getMap<string>('elements');

  useEffect(() => {
    provider.connect();
    const interval = window.setInterval(() => setParticipants(provider.participantCount()), 1000);
    return () => {
      window.clearInterval(interval);
      provider.destroy();
    };
  }, [provider]);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        window.EXCALIDRAW_ASSET_PATH = '/vendor/excalidraw/';
        const [module] = await Promise.all([
          import('@excalidraw/excalidraw'),
          import('@excalidraw/excalidraw/index.css'),
        ]);
        // SAFETY: the package's `Excalidraw` is a React.memo wrapper whose props are exactly
        // ExcalidrawProps; the memo exotic type is not assignable to ComponentType directly.
        if (!cancelled) setExcalidraw(() => module.Excalidraw as ComponentType<ExcalidrawProps>);
      } catch (error) {
        if (!cancelled) setLoadError((error as Error).message);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const readScene = (): SceneElement[] => {
    const elements: SceneElement[] = [];
    elementsMap.forEach((value) => {
      try {
        // SAFETY: values are written from Excalidraw's own element objects (see onChange).
        elements.push(JSON.parse(value) as SceneElement);
      } catch {
        /* skip malformed element */
      }
    });
    return elements.filter((element) => element.isDeleted !== true);
  };

  useEffect(() => {
    const publishCount = (): void => setElementCount([...elementsMap.values()].length);
    publishCount();
    elementsMap.observe(publishCount);
    return () => elementsMap.unobserve(publishCount);
  }, [elementsMap]);

  useEffect(() => {
    sceneReadyRef.current = false;
    const applyRemote = (event?: Y.YMapEvent<string>): void => {
      if (event && event.transaction.local) return;
      const api = apiRef.current;
      if (!api) return;
      applyingRemote.current = true;
      if (resetTimerRef.current !== null) window.clearTimeout(resetTimerRef.current);
      // SAFETY: the serialized scene values are Excalidraw elements (written by onChange).
      api.updateScene({ elements: readScene() as unknown as OrderedExcalidrawElement[] });
      resetTimerRef.current = window.setTimeout(() => {
        resetTimerRef.current = null;
        applyingRemote.current = false;
        sceneReadyRef.current = true;
      }, 0);
    };
    applyRemote();
    elementsMap.observe(applyRemote);
    return () => {
      elementsMap.unobserve(applyRemote);
      if (resetTimerRef.current !== null) {
        window.clearTimeout(resetTimerRef.current);
        resetTimerRef.current = null;
      }
    };
  }, [elementsMap, Excalidraw]);

  // M26 follow mode: publish the board viewport, replay a followed peer's pan/zoom.
  const follow = useFollowPresenter(provider, {
    status,
    user,
    publish: () => {
      const state = apiRef.current?.getAppState();
      if (!state) return null;
      return {
        kind: 'excalidraw',
        scrollX: state.scrollX,
        scrollY: state.scrollY,
        zoom: state.zoom.value,
      };
    },
    apply: (view) => {
      if (view.kind !== 'excalidraw') return;
      const api = apiRef.current;
      if (!api) return;
      // SAFETY: updateScene accepts a partial AppState; these are the numeric viewport fields.
      api.updateScene({
        appState: { scrollX: view.scrollX, scrollY: view.scrollY, zoom: { value: view.zoom } },
      } as never);
    },
    stopOn: 'pointer',
  });

  // Anchor support (CO-2): expose the selected element ids and honour jump events.
  useEffect(() => {
    const onSelect = (event: Event): void => {
      const elementId = (event as CustomEvent<{ elementId?: string }>).detail?.elementId;
      const api = apiRef.current;
      if (!api || !elementId) return;
      // SAFETY: updateScene accepts a partial AppState; selectedElementIds is a plain map.
      api.updateScene({ appState: { selectedElementIds: { [elementId]: true } } as never });
      api.scrollToContent([{ id: elementId }] as never);
    };
    window.addEventListener(ANCHOR_EVENTS.selectElement, onSelect);
    return () => window.removeEventListener(ANCHOR_EVENTS.selectElement, onSelect);
  }, []);

  const lastSelection = useRef<string>('');
  const onChange = (
    elements: readonly OrderedExcalidrawElement[],
    selectedElementIds?: Record<string, boolean>,
  ): void => {
    // Only report real selection changes: Excalidraw calls onChange on every pointer move,
    // and re-rendering the parent with a fresh array each time would loop forever.
    const selected = Object.keys(selectedElementIds ?? {}).sort();
    const signature = selected.join(',');
    if (signature !== lastSelection.current) {
      lastSelection.current = signature;
      onSelectionChange?.(selected);
    }
    if (!sceneReadyRef.current || applyingRemote.current || readOnly) return;
    provider.doc.transact(() => {
      const seen = new Set<string>();
      for (const element of elements) {
        seen.add(element.id);
        const json = JSON.stringify(element);
        if (elementsMap.get(element.id) !== json) elementsMap.set(element.id, json);
      }
      for (const key of [...elementsMap.keys()]) {
        if (!seen.has(key)) elementsMap.delete(key);
      }
    }, 'local');
  };

  return (
    <div className="border border-[var(--color-line)] bg-[var(--color-surface)]">
      {follow.following ? <FollowBanner
          peerName={follow.following.name}
          onStop={follow.stop}
          view={(follow.following.view ?? null) as Record<string, unknown> | null}
        /> : null}
      <div className="flex flex-wrap items-center gap-2 border-b border-[var(--color-line)] p-2 text-xs" data-print-hide>
        <PresenceBadge status={status} participants={participants} readOnly={readOnly} />
        <CollaboratorChips peers={follow.peers} followingId={follow.following?.clientId ?? null} onFollow={follow.follow} />
        <span className="text-[var(--color-muted)]">
          {readOnly ? 'Read-only canvas.' : 'Draw freely — every element syncs live.'}
        </span>
        <span className="border border-[var(--color-line)] px-2 py-1" data-testid="excalidraw-count">
          {elementCount} element(s)
        </span>
      </div>
      {loadError ? (
        <p className="p-6 text-sm text-[var(--color-danger)]" role="alert">
          Could not load the whiteboard: {loadError}
        </p>
      ) : null}
      <div className="h-[70vh] min-h-[420px] w-full" data-testid="excalidraw-host">
        {Excalidraw ? (
          <Excalidraw
            initialData={{
              // SAFETY: the serialized scene values are Excalidraw elements (written by onChange).
              elements: readScene() as unknown as OrderedExcalidrawElement[],
              scrollToContent: true,
            }}
            excalidrawAPI={(api) => {
              apiRef.current = api;
              applyingRemote.current = true;
              if (resetTimerRef.current !== null) window.clearTimeout(resetTimerRef.current);
              // SAFETY: the serialized scene values are Excalidraw elements (written by onChange).
              api.updateScene({ elements: readScene() as unknown as OrderedExcalidrawElement[] });
              resetTimerRef.current = window.setTimeout(() => {
                resetTimerRef.current = null;
                applyingRemote.current = false;
                sceneReadyRef.current = true;
              }, 0);
            }}
            onChange={(elements, appState) => onChange(elements, appState.selectedElementIds)}
            viewModeEnabled={readOnly}
            UIOptions={{ canvasActions: { loadScene: false } }}
          />
        ) : (
          <div className="p-6 text-sm text-[var(--color-muted)]">Loading whiteboard…</div>
        )}
      </div>
    </div>
  );
}
