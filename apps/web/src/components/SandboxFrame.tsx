import { SRCDOC_HOST_PATH } from '../lib/sandboxMount';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import type { RenderDoc } from '../lib/api';
import {
  connectBridge,
  type AiConsentDecision,
  type BridgeErrorInfo,
  type BridgeHandle,
  type CspViolationInfo,
  type SandboxRegionRect,
  type SandboxSnapshot,
  type SandboxTrackedRegion,
} from '../lib/bridge';
import type { RegionAnchor } from '@curio/shared/schemas';
import { copyErrorPrompt, copyToClipboard } from '../lib/handoff';

/** Host handle to coordinate visual region annotations across the opaque-origin sandbox bridge. */
export interface SandboxRegionBridge {
  getIframe: () => HTMLIFrameElement | null;
  isConnected: () => boolean;
  resolveRegion: (rect: { x: number; y: number; width: number; height: number }) => Promise<RegionAnchor>;
  trackRegions: (regions: readonly SandboxTrackedRegion[]) => void;
  jumpToRegion: (region: Pick<SandboxTrackedRegion, 'x' | 'y' | 'width' | 'height' | 'target'>) => void;
  subscribeRects: (listener: (rects: SandboxRegionRect[]) => void) => () => void;
}

export interface SandboxFrameProps {
  doc: RenderDoc;
  url: string;
  maxDownloadBytes: number;
  /** `shared` or `personal`, surfaced in the storage consent prompt (ST-1, RT-4). */
  storageMode?: 'shared' | 'personal' | null;
  /** Reveal the passive sandbox security status bar (hidden by default). */
  showStatusBar?: boolean | undefined;
  /** Called whenever the user selects text inside the sandboxed iframe. */
  onSelectionQuote?: ((quote: string) => void) | undefined;
  onVersionHint?: (version: number) => void;
  /**
   * EX-2: receives `() => bridge.captureSnapshot()` once the sandbox bridge is connected and
   * `null` when this frame unmounts, so the page can capture a static DOM snapshot for PDF/PNG
   * exports while a React/HTML preview is on screen.
   */
  onRegisterSnapshot?: ((capture: (() => Promise<SandboxSnapshot>) | null) => void) | undefined;
  /** Registers the region-annotation bridge handle while this frame is mounted. */
  onRegisterRegionBridge?: ((bridge: SandboxRegionBridge | null) => void) | undefined;
  /** The app's reported edge colour (presentational), for the adaptive contrast edge. */
  onAppearance?: ((background: string) => void) | undefined;
}

function statusClass(ready: boolean): string {
  return ready ? 'border-[var(--color-success)] bg-[var(--color-success-soft)] text-[var(--color-success)]' : 'border-[var(--color-line)]';
}

function dotClass(ready: boolean): string {
  return ready ? 'bg-[var(--color-success)]' : 'bg-[var(--color-line-strong)]';
}

function statusLabel(ready: boolean): string {
  return ready ? 'Sandbox bridge connected' : 'Connecting sandbox…';
}

/** Destination origin shown in the external-link confirmation; the bridge only passes a canonical http(s) URL. */
function linkOrigin(url: string | null): string {
  if (url === null) return '';
  try {
    return new URL(url).origin;
  } catch {
    return url;
  }
}

/** `/r/<slug>/v/<n>/<token>` — the short-lived HMAC render token minted for a sandboxed document. */
const RENDER_TOKEN_RE = /\/r\/[^/\s]+\.?\/v\/\d+\/([^/\s]+)/g;

/**
 * Strip signed render tokens from text that leaves the app: a runtime error stack contains the
 * document URL, and the token in it is a capability that must never reach a copy buffer or a
 * screenshot. The route shape stays readable so the report is still actionable.
 */
export function redactRenderTokens(text: string): string {
  return text.replace(RENDER_TOKEN_RE, (_match, token: string) =>
    token.length === 0 ? _match : _match.replace(token, '<redacted>'),
  );
}

/**
 * Sandboxed artifact frame (RD-2, RD-6).
 *
 * `sandbox="allow-scripts"` only — never `allow-same-origin`, `allow-top-navigation`, or
 * `allow-popups-to-escape-sandbox`. The MessageChannel bridge is connected on load.
 */
export function SandboxFrame({
  doc,
  url,
  maxDownloadBytes,
  storageMode = null,
  showStatusBar = false,
  onSelectionQuote,
  onRegisterSnapshot,
  onRegisterRegionBridge,
  onAppearance,
}: SandboxFrameProps) {
  const onAppearanceRef = useRef(onAppearance);
  onAppearanceRef.current = onAppearance;
  const capabilitiesRef = useRef(doc.capabilities);
  capabilitiesRef.current = doc.capabilities;
  const capabilitiesKey = doc.capabilities.join('\0');
  const mountIdentity = [
    doc.mode,
    doc.slug,
    doc.version,
    doc.src ?? doc.html ?? '',
    capabilitiesKey,
    storageMode ?? '',
    maxDownloadBytes,
    doc.byok_allowed === true ? '1' : '0',
  ].join('\0');
  const docMode = doc.mode;
  const docSlug = doc.slug;
  const docVersion = doc.version;
  const byokAllowed = doc.byok_allowed === true;
  const srcdoc = docMode === 'srcdoc' ? doc.html : undefined;
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const bridgeRef = useRef<BridgeHandle | null>(null);
  const onSelectionRef = useRef(onSelectionQuote);
  useEffect(() => {
    onSelectionRef.current = onSelectionQuote;
  }, [onSelectionQuote]);
  const onRegisterSnapshotRef = useRef(onRegisterSnapshot);
  useEffect(() => {
    onRegisterSnapshotRef.current = onRegisterSnapshot;
  }, [onRegisterSnapshot]);
  const onRegisterRegionBridgeRef = useRef(onRegisterRegionBridge);
  useEffect(() => {
    onRegisterRegionBridgeRef.current = onRegisterRegionBridge;
  }, [onRegisterRegionBridge]);
  const regionRectListenersRef = useRef(new Set<(rects: SandboxRegionRect[]) => void>());
  const [error, setError] = useState<BridgeErrorInfo | null>(null);
  const [csp, setCsp] = useState<CspViolationInfo | null>(null);
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const [ready, setReady] = useState(false);
  // Per-viewer consent for the storage capability (RT-4): paused promise + modal.
  const [consent, setConsent] = useState<{ resolve: (allowed: boolean) => void } | null>(null);
  // RT-6 consent (plus optional BYOK key) and RT-7 per-action connector consent.
  const [aiConsent, setAiConsent] = useState<{ resolve: (decision: AiConsentDecision) => void } | null>(null);
  const [byokInput, setByokInput] = useState('');
  const [connectorConsent, setConnectorConsent] = useState<{
    tool: string;
    args: Record<string, unknown>;
    resolve: (allowed: boolean) => void;
  } | null>(null);
  // RD-6 host-mediated external link: the first link a trusted click produced, held until the
  // viewer confirms or cancels it. Requests that arrive while it is shown never replace it.
  const [pendingLink, setPendingLink] = useState<string | null>(null);
  const consentRef = useRef(consent);
  const aiConsentRef = useRef(aiConsent);
  const connectorConsentRef = useRef(connectorConsent);
  consentRef.current = consent;
  aiConsentRef.current = aiConsent;
  connectorConsentRef.current = connectorConsent;

  useLayoutEffect(() => {
    const iframe = iframeRef.current;
    if (!iframe) return;
    setError(null);
    setCsp(null);
    setReady(false);
    // A link request belongs to the document that produced it; a reload or new version discards it.
    setPendingLink(null);
    const handle = connectBridge(iframe, {
      srcdoc,
      capabilities: capabilitiesRef.current as never,
      maxDownloadBytes,
      slug: docSlug,
      version: docVersion,
      storageMode,
      requestStorageConsent: () =>
        new Promise<boolean>((resolve) => setConsent({ resolve })),
      requestAiConsent: () =>
        new Promise<AiConsentDecision>((resolve) => {
          setByokInput('');
          setAiConsent({ resolve });
        }),
      requestConnectorConsent: (request) =>
        new Promise<boolean>((resolve) => setConnectorConsent({ ...request, resolve })),
      byokAllowed,
      onError: (info) => setError(info),
      onCspViolation: (info) => setCsp(info),
      onReady: () => {
        setReady(true);
        onRegisterSnapshotRef.current?.(capture);
      },
      onSelection: (quote) => onSelectionRef.current?.(quote),
      onRegionRects: (rects) => {
        for (const listener of regionRectListenersRef.current) listener(rects);
      },
      onAppearance: (background) => onAppearanceRef.current?.(background),
      // An open confirmation can never be swapped for a different URL while the viewer reads it.
      onOpenLink: (href) => setPendingLink((current) => current ?? href),
    });
    bridgeRef.current = handle;
    const regionBridge: SandboxRegionBridge = {
      getIframe: () => iframeRef.current,
      isConnected: () => bridgeRef.current?.isConnected() ?? false,
      resolveRegion: (rect) =>
        bridgeRef.current
          ? bridgeRef.current.resolveRegion(rect)
          : Promise.reject(new Error('The artifact preview is still connecting.')),
      trackRegions: (regions) => {
        bridgeRef.current?.trackRegions(regions);
      },
      jumpToRegion: (region) => {
        bridgeRef.current?.jumpToRegion(region);
      },
      subscribeRects: (listener) => {
        regionRectListenersRef.current.add(listener);
        return () => {
          regionRectListenersRef.current.delete(listener);
        };
      },
    };
    onRegisterRegionBridgeRef.current?.(regionBridge);
    // The registered closure reads the ref lazily so a bridge re-created by a later effect run
    // is still the one captured from.
    const capture = (): Promise<SandboxSnapshot> =>
      bridgeRef.current
        ? bridgeRef.current.captureSnapshot()
        : Promise.reject(new Error('The artifact preview is still connecting.'));
    const onJump = (event: Event): void => {
      const quote = (event as CustomEvent<{ quote?: string }>).detail?.quote;
      if (typeof quote === 'string' && quote.length > 0) {
        bridgeRef.current?.jumpToText(quote);
      }
    };
    const onStorageUpdated = (event: Event): void => {
      const detail = (event as CustomEvent<{ slug?: string; key?: string; updated_at?: number }>).detail;
      if (!detail || typeof detail.key !== 'string' || detail.key.length === 0) return;
      if (detail.slug && detail.slug !== docSlug) return;
      bridgeRef.current?.notifyStorageUpdated({
        key: detail.key,
        updated_at: typeof detail.updated_at === 'number' ? detail.updated_at : Date.now(),
      });
    };
    window.addEventListener('curio:jump-sandbox', onJump);
    window.addEventListener('curio:storage-updated', onStorageUpdated);
    return () => {
      window.removeEventListener('curio:jump-sandbox', onJump);
      window.removeEventListener('curio:storage-updated', onStorageUpdated);
      if (consentRef.current) {
        consentRef.current.resolve(false);
        setConsent(null);
      }
      if (aiConsentRef.current) {
        aiConsentRef.current.resolve({ allow: false });
        setAiConsent(null);
      }
      if (connectorConsentRef.current) {
        connectorConsentRef.current.resolve(false);
        setConnectorConsent(null);
      }
      onRegisterSnapshotRef.current?.(null);
      onRegisterRegionBridgeRef.current?.(null);
      regionRectListenersRef.current.clear();
      handle.dispose();
      bridgeRef.current = null;
    };
  }, [
    mountIdentity,
    srcdoc,
    docMode,
    docSlug,
    docVersion,
    capabilitiesKey,
    maxDownloadBytes,
    storageMode,
    byokAllowed,
  ]);

  const copyForAgent = async (): Promise<void> => {
    if (!error) return;
    const text = copyErrorPrompt({
      slug: doc.slug,
      url,
      version: doc.version,
      message: redactRenderTokens(error.message),
      stack: error.stack === undefined ? undefined : redactRenderTokens(error.stack),
      source: error.source === undefined ? undefined : redactRenderTokens(error.source),
      line: error.line,
      column: error.column,
    });
    setCopyState((await copyToClipboard(text)) ? 'copied' : 'failed');
  };

  return (
    <div className="sandbox-shell flex min-h-0 flex-col">
      {showStatusBar ? (
        <div
          className="flex flex-wrap items-center gap-2 border-b border-[var(--color-line)] bg-[var(--color-surface)] px-4 py-2 text-xs text-[var(--color-muted)]"
          data-testid="sandbox-status-bar"
          data-print-hide
        >
          <span className={`inline-flex items-center gap-1.5 border px-2 py-1 font-mono ${statusClass(ready)}`}>
            <span aria-hidden="true" className={`h-1.5 w-1.5 ${dotClass(ready)}`} />
            {statusLabel(ready)}
          </span>
          <span className="border border-[var(--color-line)] px-2 py-1 font-mono">
            {doc.mode === 'origin' ? 'RENDER_ORIGIN isolation' : 'srcdoc opaque origin'}
          </span>
          <span className="border border-[var(--color-line)] px-2 py-1 font-mono">
            sandbox=&quot;allow-scripts&quot;
          </span>
          <span className="border border-[var(--color-line)] px-2 py-1 font-mono">
            capabilities: {doc.capabilities.length > 0 ? doc.capabilities.join(', ') : 'none'}
          </span>
        </div>
      ) : null}

      {csp ? (
        <div
          role="status"
          className="border border-[var(--color-warning)] bg-[var(--color-warning-soft)] p-3 text-sm text-[var(--color-warning)]"
          data-testid="csp-hint"
        >
          <p className="font-medium">External request blocked by the sandbox</p>
          <p className="mt-1">{csp.hint}</p>
          <p className="mt-1 text-xs opacity-80">
            directive: {csp.directive} · blocked: {csp.blockedUri}
          </p>
        </div>
      ) : null}

      {error ? (
        <div role="alert" className="border border-[var(--color-danger)] bg-[var(--color-danger-soft)] p-3 text-sm text-[var(--color-danger)]" data-testid="runtime-error">
          <p className="font-medium">Runtime error in artifact</p>
          <p className="mt-1 font-mono text-xs">{redactRenderTokens(error.message)}</p>
          {error.stack ? (
            <pre className="mt-2 max-h-40 overflow-auto whitespace-pre-wrap font-mono text-xs opacity-80">{redactRenderTokens(error.stack)}</pre>
          ) : null}
          <div className="mt-2 flex items-center gap-2">
            <button
              type="button"
              onClick={() => void copyForAgent()}
              className="bg-[var(--color-danger)] px-3 py-1.5 text-xs font-medium text-[var(--color-danger-ink)]"
            >
              Copy error for your agent
            </button>
            {copyState === 'copied' ? <span className="text-xs">Copied to clipboard</span> : null}
            {copyState === 'failed' ? <span className="text-xs">Copy failed — select the text above</span> : null}
          </div>
        </div>
      ) : null}

      <Dialog.Root
        open={consent !== null}
        onOpenChange={(next) => {
          if (!next && consent) {
            consent.resolve(false);
            setConsent(null);
          }
        }}
      >
        <Dialog.Portal>
          <Dialog.Overlay className="fixed inset-0 z-50 bg-black/30" />
          <Dialog.Content
            aria-describedby={undefined}
            className="curio-overlay-shadow fixed left-1/2 top-1/2 z-50 w-[min(28rem,calc(100vw-2rem))] -translate-x-1/2 -translate-y-1/2 border border-[var(--color-line-strong)] bg-[var(--color-surface)] p-6 outline-none"
            data-testid="storage-consent"
          >
            <Dialog.Title className="font-mono text-lg text-[var(--color-ink)]">
              Allow this artifact to store data?
            </Dialog.Title>
            <p className="mt-2 text-sm text-[var(--color-muted)]">
              This artifact declares the <code>storage</code> capability in{' '}
              <strong>{storageMode === 'personal' ? 'personal' : 'shared'}</strong> mode.
            </p>
            <p className="mt-2 text-sm">
              {storageMode === 'personal'
                ? 'It will be able to read and write a private dataset tied to your account for this version of the artifact.'
                : 'It will be able to read and write a dataset shared with everyone who has access to this version of the artifact.'}
            </p>
            <p className="mt-2 text-xs text-[var(--color-muted)]">
              Approval is remembered for this browser, artifact, and version. You can revoke approvals in Settings.
            </p>
            <div className="mt-4 flex items-center gap-2">
              <button
                type="button"
                data-testid="storage-consent-allow"
                onClick={() => {
                  consent?.resolve(true);
                  setConsent(null);
                }}
                className="border border-[var(--color-ink)] bg-[var(--color-ink)] px-4 py-2 text-sm font-medium text-[var(--color-ink-inverted)] hover:bg-[var(--color-ink-soft)]"
              >
                Allow storage
              </button>
              <button
                type="button"
                data-testid="storage-consent-deny"
                onClick={() => {
                  consent?.resolve(false);
                  setConsent(null);
                }}
                className="border border-[var(--color-line)] px-4 py-2 text-sm text-[var(--color-ink)] hover:bg-[var(--color-surface-hover)]"
              >
                Deny
              </button>
            </div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>

      <Dialog.Root
        open={aiConsent !== null}
        onOpenChange={(next) => {
          if (!next && aiConsent) {
            aiConsent.resolve({ allow: false });
            setAiConsent(null);
          }
        }}
      >
        <Dialog.Portal>
          <Dialog.Overlay className="fixed inset-0 z-50 bg-black/30" />
          <Dialog.Content
            aria-describedby={undefined}
            className="curio-overlay-shadow fixed left-1/2 top-1/2 z-50 w-[min(28rem,calc(100vw-2rem))] -translate-x-1/2 -translate-y-1/2 border border-[var(--color-line-strong)] bg-[var(--color-surface)] p-6 outline-none"
            data-testid="ai-consent"
          >
            <Dialog.Title className="font-mono text-lg text-[var(--color-ink)]">
              Allow this artifact to call an AI model?
            </Dialog.Title>
            <p className="mt-2 text-sm">
              This artifact declares the <code>ai.complete</code> capability. Prompts you type in it are sent
              through Curio to the configured model endpoint. Curio does not log prompts or completions.
            </p>
            <p className="mt-2 text-xs text-[var(--color-muted)]">
              Costs count against your daily token budget. Approval is remembered for this browser, artifact,
              and version; you can revoke it in Settings.
            </p>
            {doc.byok_allowed ? (
              <label className="mt-3 block text-sm font-medium" htmlFor="ai-byok-key">
                Your own model key (optional)
                <input
                  id="ai-byok-key"
                  data-testid="ai-byok-input"
                  type="password"
                  value={byokInput}
                  onChange={(event) => setByokInput(event.target.value)}
                  autoComplete="off"
                  placeholder="sk-…"
                  className="mt-1 w-full border border-[var(--color-line-strong)] bg-[var(--color-surface)] px-3 py-2 font-mono text-sm text-[var(--color-ink)]"
                />
              </label>
            ) : null}
            {doc.byok_allowed ? (
              <p className="mt-1 text-xs text-[var(--color-muted)]">
                Kept in this tab only. It is sent straight to the model endpoint and never stored or logged.
              </p>
            ) : null}
            <div className="mt-4 flex items-center gap-2">
              <button
                type="button"
                data-testid="ai-consent-allow"
                onClick={() => {
                  aiConsent?.resolve({ allow: true, byokKey: byokInput.trim() || null });
                  setAiConsent(null);
                }}
                className="border border-[var(--color-ink)] bg-[var(--color-ink)] px-4 py-2 text-sm font-medium text-[var(--color-ink-inverted)] hover:bg-[var(--color-ink-soft)]"
              >
                Allow AI calls
              </button>
              <button
                type="button"
                data-testid="ai-consent-deny"
                onClick={() => {
                  aiConsent?.resolve({ allow: false });
                  setAiConsent(null);
                }}
                className="border border-[var(--color-line)] px-4 py-2 text-sm text-[var(--color-ink)] hover:bg-[var(--color-surface-hover)]"
              >
                Deny
              </button>
            </div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>

      <Dialog.Root
        open={connectorConsent !== null}
        onOpenChange={(next) => {
          if (!next && connectorConsent) {
            connectorConsent.resolve(false);
            setConnectorConsent(null);
          }
        }}
      >
        <Dialog.Portal>
          <Dialog.Overlay className="fixed inset-0 z-50 bg-black/30" />
          <Dialog.Content
            aria-describedby={undefined}
            className="curio-overlay-shadow fixed left-1/2 top-1/2 z-50 w-[min(28rem,calc(100vw-2rem))] -translate-x-1/2 -translate-y-1/2 border border-[var(--color-line-strong)] bg-[var(--color-surface)] p-6 outline-none"
            data-testid="connector-consent"
          >
            <Dialog.Title className="font-mono text-lg text-[var(--color-ink)]">
              Run this connector tool?
            </Dialog.Title>
            <p className="mt-2 text-sm">
              The artifact wants to call <code data-testid="connector-consent-tool">{connectorConsent?.tool}</code>{' '}
              with your identity and permissions. Nothing runs unless you allow it.
            </p>
            <pre className="mt-2 max-h-40 overflow-auto bg-[var(--color-surface-weak)] p-2 font-mono text-xs text-[var(--color-ink)]">
              {JSON.stringify(connectorConsent?.args ?? {}, null, 2)}
            </pre>
            <div className="mt-4 flex items-center gap-2">
              <button
                type="button"
                data-testid="connector-consent-allow"
                onClick={() => {
                  connectorConsent?.resolve(true);
                  setConnectorConsent(null);
                }}
                className="border border-[var(--color-ink)] bg-[var(--color-ink)] px-4 py-2 text-sm font-medium text-[var(--color-ink-inverted)] hover:bg-[var(--color-ink-soft)]"
              >
                Allow once
              </button>
              <button
                type="button"
                data-testid="connector-consent-deny"
                onClick={() => {
                  connectorConsent?.resolve(false);
                  setConnectorConsent(null);
                }}
                className="border border-[var(--color-line)] px-4 py-2 text-sm text-[var(--color-ink)] hover:bg-[var(--color-surface-hover)]"
              >
                Deny
              </button>
            </div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>

      <Dialog.Root
        open={pendingLink !== null}
        onOpenChange={(next) => {
          if (!next) setPendingLink(null);
        }}
      >
        <Dialog.Portal>
          <Dialog.Overlay className="fixed inset-0 z-50 bg-black/30" />
          <Dialog.Content
            aria-describedby={undefined}
            className="curio-overlay-shadow fixed left-1/2 top-1/2 z-50 w-[min(28rem,calc(100vw-2rem))] -translate-x-1/2 -translate-y-1/2 border border-[var(--color-line-strong)] bg-[var(--color-surface)] p-6 outline-none"
            data-testid="external-link-confirm"
          >
            <Dialog.Title className="font-mono text-lg text-[var(--color-ink)]">
              Open external link?
            </Dialog.Title>
            <p className="mt-2 text-sm text-[var(--color-muted)]">
              This link comes from the artifact and opens in a new tab. Curio sends no referrer, so
              the destination is not told which page linked to it.
            </p>
            <div className="mt-4 border border-[var(--color-line)] bg-[var(--color-surface-weak)] p-3">
              <p className="text-xs text-[var(--color-muted)]">Destination</p>
              <p
                className="mt-1 break-all font-mono text-base font-medium text-[var(--color-ink)]"
                data-testid="external-link-origin"
              >
                {linkOrigin(pendingLink)}
              </p>
              <p className="mt-3 text-xs text-[var(--color-muted)]">Full address</p>
              <p
                className="mt-1 max-h-32 overflow-auto break-all font-mono text-xs text-[var(--color-ink)]"
                data-testid="external-link-url"
              >
                {pendingLink ?? ''}
              </p>
            </div>
            <div className="mt-4 flex items-center gap-2">
              <button
                type="button"
                data-testid="external-link-open"
                onClick={() => {
                  if (pendingLink === null) return;
                  window.open(pendingLink, '_blank', 'noopener,noreferrer');
                  setPendingLink(null);
                }}
                className="border border-[var(--color-ink)] bg-[var(--color-ink)] px-4 py-2 text-sm font-medium text-[var(--color-ink-inverted)] hover:bg-[var(--color-ink-soft)]"
              >
                Open in new tab
              </button>
              <button
                type="button"
                data-testid="external-link-cancel"
                onClick={() => setPendingLink(null)}
                className="border border-[var(--color-line)] px-4 py-2 text-sm text-[var(--color-ink)] hover:bg-[var(--color-surface-hover)]"
              >
                Cancel
              </button>
            </div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>

      <div className="sandbox-viewport print-surface relative overflow-hidden bg-[var(--color-canvas)]">
        {/* The load handshake can lag first paint. Never cover an already readable document. */}
        <iframe
          ref={iframeRef}
          title={`Artifact: ${doc.title}`}
          data-testid="artifact-frame"
          data-render-mode={doc.mode}
          data-render-version={doc.version}
          // Never add allow-same-origin / allow-top-navigation / allow-popups-to-escape-sandbox.
          sandbox="allow-scripts"
          referrerPolicy="no-referrer"
          key={mountIdentity}
          src={doc.mode === 'origin' ? doc.src : SRCDOC_HOST_PATH}
          className={`block w-full border-0 ${ready || error || csp ? '' : 'sandbox-loading'} ${
            showStatusBar ? 'h-[calc(100dvh-6rem)]' : 'h-[calc(100dvh-3rem)]'
          } min-h-[520px]`}
        />
      </div>
    </div>
  );
}
