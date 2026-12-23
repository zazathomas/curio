/**
 * Parent-side `MessageChannel` bridge (RD-6).
 *
 * The sandboxed iframe has an opaque `"null"` origin, so `event.origin` can never be
 * compared to RENDER_ORIGIN. On iframe load we create a dedicated channel and transfer
 * `port2` with `curio:init`; every inbound message is validated with Zod and checked against
 * the version's declared capabilities before the parent acts on it.
 */

import { initSandboxFrame } from './sandboxMount';
import {
  artifactFragmentSchema,
  bridgeMessageSchema,
  parseSafeExternalUrl,
  type BridgeAi,
  type BridgeConnector,
  type BridgeMessage,
  type BridgeRegionRectEntry,
  type BridgeRegionResolved,
  type BridgeStorage,
  type Capability,
  type RegionAnchor,
  type RegionAnchorTarget,
} from '@curio/shared/schemas';

export interface BridgeErrorInfo {
  message: string;
  stack?: string;
  source?: string;
  line?: number;
  column?: number;
}

export interface CspViolationInfo {
  blockedUri: string;
  directive: string;
  hint: string;
}

export type ConsentKind = 'storage' | 'ai' | 'connectors';

export interface AiConsentRequest {
  /** `true` when the deployment accepts a viewer-supplied model key (RT-6). */
  byokAllowed: boolean;
}

export interface AiConsentDecision {
  allow: boolean;
  byokKey?: string | null;
}

export interface BridgeOptions {
  srcdoc?: string | undefined;
  capabilities: Capability[];
  maxDownloadBytes: number;
  /** Artifact slug; the parent — never the sandbox — uses it to address the REST API. */
  slug?: string;
  /** Artifact version the consent grant binds to (RT-4). */
  version?: number;
  /** `shared` or `personal`, shown in the consent prompt (ST-1). */
  storageMode?: 'shared' | 'personal' | null;
  /**
   * Resolves true when the viewer allows storage for this (browser, artifact, version).
   * SandboxFrame wires this to the Allow/Deny modal.
   */
  requestStorageConsent?: (mode: 'shared' | 'personal' | null) => Promise<boolean>;
  /** RT-6 consent; approval binds to (browser, artifact, version) like storage. */
  requestAiConsent?: (request: AiConsentRequest) => Promise<AiConsentDecision>;
  /** RT-7 per-action consent: shown for every connector call, never remembered. */
  requestConnectorConsent?: (request: { tool: string; args: Record<string, unknown> }) => Promise<boolean>;
  /** `true` when the deployment accepts viewer-supplied model keys. */
  byokAllowed?: boolean;
  onError?: (info: BridgeErrorInfo) => void;
  onCspViolation?: (info: CspViolationInfo) => void;
  onReady?: () => void;
  /** Opaque edge colour the artifact reported (presentational; for the adaptive contrast edge). */
  onAppearance?: (background: string) => void;
  /** Gallery cards only: the frame's own picture of itself, as an inert raster data URL. */
  onThumbnail?: (image: string) => void;
  onDownload?: (info: { filename: string; bytes: number }) => void;
  onStorageActivity?: (info: { op: string; key?: string | undefined }) => void;
  onSelection?: (quote: string) => void;
  /** Live viewport rects for tracked region annotations inside the sandboxed frame. */
  onRegionRects?: (rects: BridgeRegionRectEntry[]) => void;
  /**
   * RD-6 host-mediated external link: the frame cannot open http(s) links itself, so it forwards
   * one from a trusted click and the host asks the viewer to confirm it. The URL is canonical and
   * safe (already `parseSafeExternalUrl`). No capability gates this.
   */
  onOpenLink?: (url: string) => void;
}

/* ------------------------------------------------------------------ */
/* Per-viewer storage consent (RT-4): bound to (browser, artifact, version). */
/* ------------------------------------------------------------------ */

const CONSENT_PREFIX = 'curio.storage.consent';
const AI_CONSENT_PREFIX = 'curio.ai.consent';

export function aiConsentKey(slug: string, version: number): string {
  return `${AI_CONSENT_PREFIX}.${slug}.${version}`;
}

export function hasAiConsent(slug: string, version: number): boolean {
  try {
    return window.localStorage.getItem(aiConsentKey(slug, version)) === 'allow';
  } catch {
    return false;
  }
}

export function grantAiConsent(slug: string, version: number): void {
  try {
    window.localStorage.setItem(aiConsentKey(slug, version), 'allow');
  } catch {
    /* storage disabled: consent stays per page load */
  }
}

export function revokeAiConsent(slug: string, version: number): void {
  try {
    window.localStorage.removeItem(aiConsentKey(slug, version));
  } catch {
    /* ignore */
  }
}

/** Saved AI approvals shown in Settings (WEB-6). */
export function listAiConsents(): { slug: string; version: number }[] {
  const out: { slug: string; version: number }[] = [];
  try {
    for (let index = 0; index < window.localStorage.length; index += 1) {
      const key = window.localStorage.key(index);
      if (!key || !key.startsWith(`${AI_CONSENT_PREFIX}.`)) continue;
      const rest = key.slice(AI_CONSENT_PREFIX.length + 1);
      const separator = rest.lastIndexOf('.');
      if (separator <= 0) continue;
      const slug = rest.slice(0, separator);
      const version = Number(rest.slice(separator + 1));
      if (Number.isInteger(version)) out.push({ slug, version });
    }
  } catch {
    return out;
  }
  return out.sort((a, b) => a.slug.localeCompare(b.slug) || a.version - b.version);
}

export function storageConsentKey(slug: string, version: number): string {
  return `${CONSENT_PREFIX}.${slug}.${version}`;
}

export function hasStorageConsent(slug: string, version: number): boolean {
  try {
    return window.localStorage.getItem(storageConsentKey(slug, version)) === 'allow';
  } catch {
    return false;
  }
}

export function grantStorageConsent(slug: string, version: number): void {
  try {
    window.localStorage.setItem(storageConsentKey(slug, version), 'allow');
  } catch {
    /* storage disabled: consent stays per page load */
  }
}

export function revokeStorageConsent(slug: string, version: number): void {
  try {
    window.localStorage.removeItem(storageConsentKey(slug, version));
  } catch {
    /* ignore */
  }
}

/** Saved approvals shown in Settings (WEB-6). */
export function listStorageConsents(): { slug: string; version: number }[] {
  const out: { slug: string; version: number }[] = [];
  try {
    for (let index = 0; index < window.localStorage.length; index += 1) {
      const key = window.localStorage.key(index);
      if (!key || !key.startsWith(`${CONSENT_PREFIX}.`)) continue;
      const rest = key.slice(CONSENT_PREFIX.length + 1);
      const separator = rest.lastIndexOf('.');
      if (separator <= 0) continue;
      const slug = rest.slice(0, separator);
      const version = Number(rest.slice(separator + 1));
      if (Number.isInteger(version)) out.push({ slug, version });
    }
  } catch {
    return out;
  }
  return out.sort((a, b) => a.slug.localeCompare(b.slug) || a.version - b.version);
}

/** Static, script-stripped DOM plus its active stylesheets, captured from the sandboxed frame (EX-2). */
export interface SandboxSnapshot {
  html: string;
  /** Captured viewport in CSS pixels. */
  width: number;
  height: number;
}

/** Opaque geometry-only descriptor passed into the sandbox for scroll/resize tracking (AC-8: zero comment text). */
export interface SandboxTrackedRegion {
  id: string;
  x: number;
  y: number;
  width: number;
  height: number;
  target?: RegionAnchorTarget | undefined;
}

export type SandboxRegionRect = BridgeRegionRectEntry;

export interface BridgeHandle {
  dispose: () => void;
  isConnected: () => boolean;
  jumpToText: (quote: string) => void;
  notifyStorageUpdated: (detail: { key: string; updated_at: number }) => void;
  /**
   * EX-2: ask the frame for a static DOM+CSS snapshot over the dedicated port. Rejects when the
   * bridge is not connected, the frame answers with an error, the timeout elapses, or the bridge
   * is disposed or reloaded before the reply arrives.
   */
  captureSnapshot: (timeoutMs?: number) => Promise<SandboxSnapshot>;
  /** Resolve a host-captured viewport drag rect inside the iframe into document coordinates + bounded context. */
  resolveRegion: (rect: { x: number; y: number; width: number; height: number }, timeoutMs?: number) => Promise<RegionAnchor>;
  /** Push opaque region geometry to the frame so it streams back viewport rects on scroll/resize. */
  trackRegions: (regions: readonly SandboxTrackedRegion[]) => void;
  /** Scroll a region (by target selector or document coordinates) into view inside the frame. */
  jumpToRegion: (region: Pick<SandboxTrackedRegion, 'x' | 'y' | 'width' | 'height' | 'target'>) => void;
}

const DEFAULT_SNAPSHOT_TIMEOUT_MS = 5000;
const DEFAULT_REGION_TIMEOUT_MS = 1500;
/** Viewport used when the frame reports a snapshot without its own size. */
const FALLBACK_SNAPSHOT_WIDTH = 1280;
const FALLBACK_SNAPSHOT_HEIGHT = 800;

interface PendingSnapshot {
  resolve: (snapshot: SandboxSnapshot) => void;
  reject: (error: Error) => void;
  timer: number;
}

interface PendingRegionResolve {
  resolve: (region: RegionAnchor) => void;
  reject: (error: Error) => void;
  timer: number;
}

const MAX_FILENAME = 200;

/** Strip directories, control characters and dangerous leading dots from a download name. */
export function sanitizeFilename(input: string, fallback = 'download.txt'): string {
  const base = input.split(/[\\/]/).pop() ?? '';
  const withoutControls = Array.from(base)
    .filter((character) => {
      const code = character.codePointAt(0) ?? 0;
      return code >= 0x20 && code !== 0x7f;
    })
    .join('');
  const cleaned = withoutControls
    .replace(/[^\w .\-()[\]]+/g, '_')
    .replace(/^\.+/, '')
    .trim()
    .slice(0, MAX_FILENAME);
  if (cleaned.length === 0) return fallback;
  return cleaned;
}

/** Map a blocked external URL to the vendored alternative (RD-4 hint). */
export function vendorHintFor(blockedUri: string): string {
  const lower = blockedUri.toLowerCase();
  const suggestions: { match: string[]; hint: string }[] = [
    { match: ['react', 'unpkg.com/react', 'cdn.jsdelivr.net/npm/react'], hint: 'import React from "react" (vendored)' },
    { match: ['chart', 'recharts'], hint: 'import { BarChart, LineChart } from "recharts" (vendored)' },
    { match: ['d3'], hint: 'import * as d3 from "d3" (vendored)' },
    { match: ['mermaid'], hint: 'import mermaid from "mermaid" (vendored)' },
    { match: ['katex'], hint: 'import katex from "katex" (vendored, with /vendor/katex.min.css)' },
    { match: ['highlight'], hint: 'import hljs from "highlight.js" (vendored)' },
    { match: ['lucide', 'icon'], hint: 'import { Icon } from "lucide-react" (vendored)' },
    { match: ['tailwind', 'cdn.tailwindcss.com'], hint: 'Tailwind classes work already via the vendored runtime' },
    { match: ['font', 'fonts.googleapis.com'], hint: 'use system fonts or the vendored KaTeX fonts' },
  ];
  for (const suggestion of suggestions) {
    if (suggestion.match.some((needle) => lower.includes(needle))) {
      return `External request blocked by the sandbox policy (${blockedUri}). Vendored alternative: ${suggestion.hint}.`;
    }
  }
  return `External request blocked by the sandbox policy (${blockedUri}). Bundled libraries: react, react-dom, lucide-react, recharts, chart.js, d3, mermaid, katex, highlight.js, Tailwind — all available offline via the import map.`;
}

/** Parse one `text/event-stream` frame into its event name and JSON payload. */
function parseSseFrame(frame: string): { event: string; data: unknown } {
  let event = 'message';
  const dataLines: string[] = [];
  for (const line of frame.split('\n')) {
    if (line.startsWith('event:')) event = line.slice('event:'.length).trim();
    else if (line.startsWith('data:')) dataLines.push(line.slice('data:'.length).trim());
  }
  if (dataLines.length === 0) return { event, data: null };
  try {
    return { event, data: JSON.parse(dataLines.join('\n')) };
  } catch {
    return { event, data: null };
  }
}

function decodeBase64(data: string): Uint8Array {
  const binary = atob(data);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function triggerDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.rel = 'noopener';
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

export interface StorageCallResult {
  ok: boolean;
  result?: unknown;
  error?: string;
}

/** Call the storage REST API as the viewer; the sandbox only ever sees the response. */
async function callStorageApi(
  slug: string,
  message: BridgeStorage,
): Promise<StorageCallResult> {
  const base = `/api/v1/artifacts/${encodeURIComponent(slug)}/storage`;
  const headers: Record<string, string> = { accept: 'application/json' };
  let response: Response;
  try {
    if (message.op === 'get' || message.op === 'list') {
      const search = new URLSearchParams();
      if (message.op === 'get' && message.key) search.set('key', message.key);
      if (message.op === 'list' && message.prefix) search.set('prefix', message.prefix);
      const suffix = search.toString() ? `?${search.toString()}` : '';
      response = await fetch(`${base}${suffix}`, { credentials: 'same-origin', headers });
    } else if (message.op === 'delete') {
      response = await fetch(`${base}/${encodeURIComponent(message.key ?? '')}`, {
        method: 'DELETE',
        credentials: 'same-origin',
        headers,
      });
    } else if (message.op === 'clear') {
      response = await fetch(`${base}/clear`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { ...headers, 'content-type': 'application/json' },
        body: '{}',
      });
    } else {
      response = await fetch(`${base}/${encodeURIComponent(message.key ?? '')}`, {
        method: 'PUT',
        credentials: 'same-origin',
        headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify({
          value: message.value,
          ...(message.if_updated_at === undefined ? {} : { if_updated_at: message.if_updated_at }),
        }),
      });
    }
  } catch {
    return { ok: false, error: 'Storage request failed (network).' };
  }
  const text = await response.text();
  let payload: Record<string, unknown> = {};
  if (text) {
    try {
      payload = JSON.parse(text) as Record<string, unknown>;
    } catch {
      payload = {};
    }
  }
  // A missing key reads as `null` for artifact code; the MCP/REST surfaces keep 404.
  if (response.status === 404 && message.op === 'get') {
    return { ok: true, result: null };
  }
  if (!response.ok) {
    const error = typeof payload.error === 'string' ? payload.error : 'storage_error';
    const detail = typeof payload.message === 'string' ? payload.message : `Storage request failed (${response.status}).`;
    return { ok: false, error: `${error}: ${detail}` };
  }
  // Unwrap single-record responses so `window.curio.storage.get(key)` resolves to the record.
  if (message.op === 'get' || message.op === 'set') {
    return { ok: true, result: payload.record };
  }
  return { ok: true, result: payload };
}

export function connectBridge(iframe: HTMLIFrameElement, options: BridgeOptions): BridgeHandle {
  let channel: MessageChannel | null = null;
  let connected = false;
  let disposed = false;
  // Denial only lasts the current page load (RT-4); approvals persist per version.
  let deniedThisLoad = false;
  let consentPromise: Promise<boolean> | null = null;
  let aiDeniedThisLoad = false;
  let aiConsentPromise: Promise<AiConsentDecision> | null = null;
  // Serialize per-action connector consent prompts so concurrent calls never overwrite one another.
  let connectorConsentQueue: Promise<unknown> = Promise.resolve();
  const activeControllers = new Set<AbortController>();
  // BYOK key lives in memory for this page only: never stored, logged, or sent elsewhere.
  let byokKey: string | null = null;
  // EX-2: in-flight snapshot requests keyed by request_id, each answered by one snapshot-result.
  const pendingSnapshots = new Map<string, PendingSnapshot>();
  let nextSnapshotId = 0;
  // In-flight region resolution requests and last tracked geometry (replayed after reconnect/ready).
  const pendingRegions = new Map<string, PendingRegionResolve>();
  let nextRegionId = 0;
  let lastTrackedRegions: SandboxTrackedRegion[] = [];

  const rejectPendingSnapshots = (message: string): void => {
    const pending = Array.from(pendingSnapshots.values());
    pendingSnapshots.clear();
    for (const entry of pending) {
      window.clearTimeout(entry.timer);
      entry.reject(new Error(message));
    }
  };

  const rejectPendingRegions = (message: string): void => {
    const pending = Array.from(pendingRegions.values());
    pendingRegions.clear();
    for (const entry of pending) {
      window.clearTimeout(entry.timer);
      entry.reject(new Error(message));
    }
  };

  const settleRegion = (message: BridgeRegionResolved): void => {
    const pending = pendingRegions.get(message.request_id);
    if (!pending) return;
    pendingRegions.delete(message.request_id);
    window.clearTimeout(pending.timer);
    if (message.ok && message.region) {
      pending.resolve(message.region);
      return;
    }
    pending.reject(new Error(message.error || 'Could not resolve the selected region.'));
  };

  const pushTrackedRegions = (): void => {
    if (!channel || !connected) return;
    try {
      channel.port1.postMessage({
        type: 'curio:track-regions',
        regions: lastTrackedRegions.map((item) => ({
          id: item.id,
          x: item.x,
          y: item.y,
          width: item.width,
          height: item.height,
          ...(item.target ? { target: item.target } : {}),
        })),
      });
    } catch {
      /* port closed */
    }
  };

  const settleSnapshot = (message: Extract<BridgeMessage, { type: 'curio:snapshot-result' }>): void => {
    const pending = pendingSnapshots.get(message.request_id);
    if (!pending) return;
    pendingSnapshots.delete(message.request_id);
    window.clearTimeout(pending.timer);
    if (message.ok && typeof message.html === 'string') {
      pending.resolve({
        html: message.html,
        width: message.width || Math.round(iframe.clientWidth) || FALLBACK_SNAPSHOT_WIDTH,
        height: message.height || Math.round(iframe.clientHeight) || FALLBACK_SNAPSHOT_HEIGHT,
      });
      return;
    }
    pending.reject(new Error(message.error || 'The artifact preview could not be captured.'));
  };

  const requestConnectorConsentSerialized = (request: {
    tool: string;
    args: Record<string, unknown>;
  }): Promise<boolean> => {
    const next = connectorConsentQueue.then(
      async () => {
        if (disposed) return false;
        return (await options.requestConnectorConsent?.(request)) === true;
      },
      async () => {
        if (disposed) return false;
        return (await options.requestConnectorConsent?.(request)) === true;
      },
    );
    connectorConsentQueue = next.catch(() => false);
    return next;
  };

  const ensureStorageConsent = async (): Promise<boolean> => {
    const slug = options.slug ?? '';
    const version = options.version ?? 0;
    if (!slug) return false;
    if (hasStorageConsent(slug, version)) return true;
    if (deniedThisLoad) return false;
    if (consentPromise) return consentPromise;
    consentPromise = (async () => {
      const allowed = (await options.requestStorageConsent?.(options.storageMode ?? null)) === true;
      if (allowed) grantStorageConsent(slug, version);
      else deniedThisLoad = true;
      return allowed;
    })();
    try {
      return await consentPromise;
    } finally {
      consentPromise = null;
    }
  };

  const ensureAiConsent = async (): Promise<AiConsentDecision> => {
    const slug = options.slug ?? '';
    const version = options.version ?? 0;
    if (!slug) return { allow: false };
    if (hasAiConsent(slug, version)) return { allow: true, byokKey };
    if (aiDeniedThisLoad) return { allow: false };
    if (aiConsentPromise) return aiConsentPromise;
    aiConsentPromise = (async () => {
      const decision = (await options.requestAiConsent?.({ byokAllowed: options.byokAllowed === true })) ?? {
        allow: false,
      };
      if (decision.allow) {
        grantAiConsent(slug, version);
        byokKey = decision.byokKey?.trim() ? decision.byokKey.trim() : null;
      } else {
        aiDeniedThisLoad = true;
      }
      return { allow: decision.allow, byokKey };
    })();
    try {
      return await aiConsentPromise;
    } finally {
      aiConsentPromise = null;
    }
  };

  const reply = (requestId: string, result: { ok: boolean; result?: unknown; error?: string }): void => {
    channel?.port1.postMessage({
      type: 'curio:result',
      request_id: requestId,
      ok: result.ok,
      ...(result.ok ? { result: result.result } : { error: result.error }),
    });
  };

  /** RT-6: proxy one completion through the authorized REST route, streaming deltas. */
  const handleAi = async (message: BridgeAi): Promise<void> => {
    if (!options.capabilities.includes('ai.complete')) {
      reply(message.request_id, { ok: false, error: 'This artifact did not declare the "ai.complete" capability.' });
      return;
    }
    const decision = await ensureAiConsent();
    if (!decision.allow) {
      reply(message.request_id, {
        ok: false,
        error: 'This viewer denied AI access for this version. Reload and choose Allow to use ai.complete.',
      });
      return;
    }
    const headers: Record<string, string> = { 'content-type': 'application/json', accept: 'text/event-stream' };
    if (decision.byokKey) headers['x-curio-byok'] = decision.byokKey;
    const controller = new AbortController();
    activeControllers.add(controller);
    let response: Response;
    try {
      response = await fetch(`/api/v1/artifacts/${encodeURIComponent(options.slug ?? '')}/complete`, {
        method: 'POST',
        credentials: 'same-origin',
        headers,
        signal: controller.signal,
        body: JSON.stringify({
          messages: message.messages,
          ...(message.system ? { system: message.system } : {}),
          ...(message.temperature === undefined ? {} : { temperature: message.temperature }),
          ...(message.max_tokens === undefined ? {} : { max_tokens: message.max_tokens }),
        }),
      });
    } catch {
      activeControllers.delete(controller);
      if (!disposed) reply(message.request_id, { ok: false, error: 'AI request failed (network).' });
      return;
    }
    if (!response.ok || !response.body) {
      activeControllers.delete(controller);
      const payload = (await response.json().catch(() => ({}))) as { error?: string; message?: string };
      if (!disposed) {
        reply(message.request_id, {
          ok: false,
          error: `${payload.error ?? 'ai_complete_failed'}: ${payload.message ?? `request failed (${response.status})`}`,
        });
      }
      return;
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let result: Record<string, unknown> | null = null;
    let failure: string | null = null;
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done || disposed) break;
        buffer += decoder.decode(value, { stream: true });
        let separator = buffer.indexOf('\n\n');
        while (separator !== -1) {
          const frame = buffer.slice(0, separator);
          buffer = buffer.slice(separator + 2);
          const parsed = parseSseFrame(frame);
          if (parsed.event === 'delta') {
            const data = parsed.data as { text?: unknown };
            if (typeof data.text === 'string' && data.text.length > 0) {
              channel?.port1.postMessage({
                type: 'curio:ai:chunk',
                request_id: message.request_id,
                delta: data.text,
              });
            }
          } else if (parsed.event === 'done') {
            result = parsed.data as Record<string, unknown>;
          } else if (parsed.event === 'error') {
            const data = parsed.data as { error?: string; message?: string };
            failure = `${data.error ?? 'ai_complete_failed'}: ${data.message ?? 'stream ended early'}`;
          }
          separator = buffer.indexOf('\n\n');
        }
      }
    } catch {
      failure = 'ai_complete_failed: the completion stream was interrupted.';
    } finally {
      activeControllers.delete(controller);
      reader.releaseLock();
    }
    if (disposed) return;
    if (failure) {
      reply(message.request_id, { ok: false, error: failure });
      return;
    }
    reply(message.request_id, {
      ok: true,
      result: {
        usage: (result?.usage as Record<string, unknown> | undefined) ?? null,
        remaining: (result?.remaining as number | undefined) ?? null,
        limit: (result?.limit as number | undefined) ?? null,
        model: (result?.model as string | undefined) ?? null,
      },
    });
  };

  /** RT-7: per-action consent, then one server-side connector tool call. */
  const handleConnector = async (message: BridgeConnector): Promise<void> => {
    if (!options.capabilities.includes('connectors')) {
      reply(message.request_id, { ok: false, error: 'This artifact did not declare the "connectors" capability.' });
      return;
    }
    const args = message.args ?? {};
    const allowed = await requestConnectorConsentSerialized({ tool: message.tool, args });
    if (disposed) return;
    if (!allowed) {
      reply(message.request_id, { ok: false, error: 'The viewer denied this connector call. Nothing was executed.' });
      return;
    }
    let response: Response;
    try {
      response = await fetch(`/api/v1/artifacts/${encodeURIComponent(options.slug ?? '')}/connectors/call`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ tool: message.tool, args }),
      });
    } catch {
      reply(message.request_id, { ok: false, error: 'Connector request failed (network).' });
      return;
    }
    const payload = (await response.json().catch(() => ({}))) as Record<string, unknown>;
    if (!response.ok) {
      reply(message.request_id, {
        ok: false,
        error: `${String(payload.error ?? 'connector_failed')}: ${String(payload.message ?? `request failed (${response.status})`)}`,
      });
      return;
    }
    reply(message.request_id, { ok: true, result: payload });
  };

  const fragmentPrefix = '#artifact=';
  let fragmentSubscribed = false;
  const isArtifactPage = (): boolean => {
    if (!options.slug) return false;
    const path = `/a/${encodeURIComponent(options.slug)}`;
    return window.location.pathname === path ||
      (options.version !== undefined && window.location.pathname === `${path}/v/${options.version}`);
  };
  const sendFragment = (): void => {
    if (!fragmentSubscribed || !isArtifactPage()) return;
    const { hash } = window.location;
    const parsed = artifactFragmentSchema.safeParse(hash.startsWith(fragmentPrefix) ? hash.slice(fragmentPrefix.length) : '');
    channel?.port1.postMessage({ type: 'curio:fragment', fragment: parsed.success ? parsed.data : '' });
  };

  const init = (): void => {
    if (!iframe.contentWindow) return;
    fragmentSubscribed = false;
    // A reload replaces the port, so snapshots awaiting the old frame can never be answered.
    rejectPendingSnapshots('The artifact preview reloaded before the snapshot completed.');
    rejectPendingRegions('The artifact preview reloaded before region selection completed.');
    channel?.port1.close();
    channel = new MessageChannel();
    channel.port1.onmessage = (event: MessageEvent) => {
      const parsed = bridgeMessageSchema.safeParse(event.data);
      if (!parsed.success) return;
      const message = parsed.data;
      if (message.type === 'curio:ready') {
        connected = true;
        options.onReady?.();
        if (lastTrackedRegions.length > 0) pushTrackedRegions();
        return;
      }
      if (message.type === 'curio:appearance') {
        options.onAppearance?.(message.background);
        return;
      }
      if (message.type === 'curio:thumbnail') {
        options.onThumbnail?.(message.image);
        return;
      }
      if (message.type === 'curio:fragment:subscribe') {
        fragmentSubscribed = true;
        sendFragment();
        return;
      }
      if (message.type === 'curio:fragment:set') {
        if (!fragmentSubscribed || !isArtifactPage() || document.activeElement !== iframe ||
          !navigator.userActivation?.isActive) return;
        const url = new URL(window.location.href);
        if (url.hash && !url.hash.startsWith(fragmentPrefix)) return;
        url.hash = message.fragment ? fragmentPrefix + message.fragment : '';
        if (url.hash === window.location.hash) return;
        // Replace only our fragment; do not navigate or add entries to the host router's history.
        try { window.history.replaceState(window.history.state, '', url); } catch { /* browser rate limit */ }
        return;
      }
      if (message.type === 'curio:selection') {
        options.onSelection?.(message.quote);
        return;
      }
      // RD-6 host-mediated external link: the frame has no `allow-popups`, so it forwards a
      // clicked http(s) link. The schema already refused unsafe URLs; validate again here
      // (defense in depth) and act only on a trusted gesture in the focused frame. No
      // capability gates this: the viewer confirms the destination in the host dialog.
      if (message.type === 'curio:open-link') {
        if (document.activeElement !== iframe) return;
        if (navigator.userActivation && !navigator.userActivation.isActive) return;
        const safeUrl = parseSafeExternalUrl(message.url);
        if (safeUrl !== null) options.onOpenLink?.(safeUrl);
        return;
      }
      if (message.type === 'curio:shortcut') {
        if (!isArtifactPage() || document.activeElement !== iframe) return;
        if (navigator.userActivation && !navigator.userActivation.isActive) return;
        // Return focus to the host document for overlay/exit keys so subsequent navigation works.
        if (message.key !== 'f') iframe.blur();
        window.dispatchEvent(
          new KeyboardEvent('keydown', {
            key: message.key,
            metaKey: Boolean(message.meta),
            ctrlKey: Boolean(message.ctrl),
            bubbles: true,
            cancelable: true,
          }),
        );
        return;
      }
      if (message.type === 'curio:error') {
        options.onError?.({
          message: message.message,
          stack: message.stack,
          source: message.source,
          line: message.line,
          column: message.column,
        });
        return;
      }
      if (message.type === 'curio:csp-violation') {
        options.onCspViolation?.({
          blockedUri: message.blocked_uri,
          directive: message.directive,
          hint: vendorHintFor(message.blocked_uri),
        });
        return;
      }
      // Phase 2: storage bridge (ST-3, ST-4, RT-4). Capability + consent gate first.
      if (message.type === 'curio:storage') {
        const reply = (result: StorageCallResult): void => {
          channel?.port1.postMessage({
            type: 'curio:storage:result',
            request_id: message.request_id,
            ok: result.ok,
            ...(result.ok ? { result: result.result } : { error: result.error }),
          });
        };
        void (async () => {
          if (!options.capabilities.includes('storage')) {
            reply({ ok: false, error: 'This artifact did not declare the "storage" capability.' });
            return;
          }
          if (!(await ensureStorageConsent())) {
            reply({
              ok: false,
              error: 'This viewer denied storage access for this version. Reload and choose Allow to use it.',
            });
            return;
          }
          options.onStorageActivity?.({ op: message.op, key: message.key });
          reply(await callStorageApi(options.slug ?? '', message));
        })();
        return;
      }
      // Phase 3: in-artifact AI calls (RT-6). Capability + per-viewer consent first, then
      // the server streams deltas back over this port.
      if (message.type === 'curio:ai') {
        void handleAi(message);
        return;
      }
      if (message.type === 'curio:connector') {
        void handleConnector(message);
        return;
      }
      // EX-2: the frame's reply to `curio:capture-snapshot`; it only ever reaches its requester.
      if (message.type === 'curio:snapshot-result') {
        settleSnapshot(message);
        return;
      }
      if (message.type === 'curio:region-resolved') {
        settleRegion(message);
        return;
      }
      if (message.type === 'curio:region-rects') {
        options.onRegionRects?.(message.rects);
        return;
      }
      // Fail closed: a message type this host does not handle is dropped, never treated as a download.
      if (message.type !== 'curio:download') return;
      // Download requests are capability-gated (RT-1, RT-3).
      if (!options.capabilities.includes('downloads')) {
        channel?.port1.postMessage({
          type: 'curio:download:result',
          request_id: message.request_id,
          ok: false,
          error: 'This artifact did not declare the "downloads" capability.',
        });
        return;
      }
      const filename = sanitizeFilename(message.filename);
      const payload =
        message.encoding === 'base64' ? decodeBase64(message.data) : new TextEncoder().encode(message.data);
      if (payload.byteLength > options.maxDownloadBytes) {
        channel?.port1.postMessage({
          type: 'curio:download:result',
          request_id: message.request_id,
          ok: false,
          error: `Download is ${payload.byteLength} bytes, exceeding the ${options.maxDownloadBytes} byte limit (MAX_DOWNLOAD_BYTES).`,
        });
        return;
      }
      // Copy into a fresh ArrayBuffer so the Blob part is never a SharedArrayBuffer view.
      const buffer = new ArrayBuffer(payload.byteLength);
      new Uint8Array(buffer).set(payload);
      triggerDownload(new Blob([buffer], { type: message.mime ?? 'application/octet-stream' }), filename);
      options.onDownload?.({ filename, bytes: payload.byteLength });
      channel?.port1.postMessage({
        type: 'curio:download:result',
        request_id: message.request_id,
        ok: true,
        bytes: payload.byteLength,
      });
    };
    channel.port1.start();
    initSandboxFrame(iframe, channel.port2, options.srcdoc);
  };

  const onLoad = (): void => {
    connected = false;
    init();
  };

  iframe.addEventListener('load', onLoad, { once: options.srcdoc !== undefined });
  window.addEventListener('hashchange', sendFragment);

  return {
    dispose: () => {
      disposed = true;
      for (const controller of activeControllers) controller.abort();
      activeControllers.clear();
      iframe.removeEventListener('load', onLoad);
      window.removeEventListener('hashchange', sendFragment);
      rejectPendingSnapshots('The sandbox bridge was closed before the snapshot completed.');
      rejectPendingRegions('The sandbox bridge was closed before region selection completed.');
      lastTrackedRegions = [];
      channel?.port1.close();
      channel = null;
      connected = false;
    },
    isConnected: () => connected,
    jumpToText: (quote: string) => {
      if (!channel || !quote) return;
      try {
        channel.port1.postMessage({ type: 'curio:jump', quote });
      } catch {
        /* port closed */
      }
    },
    notifyStorageUpdated: ({ key, updated_at }: { key: string; updated_at: number }) => {
      if (!channel || !key) return;
      try {
        channel.port1.postMessage({ type: 'curio:storage:updated', key, updated_at });
      } catch {
        /* port closed */
      }
    },
    captureSnapshot: (timeoutMs = DEFAULT_SNAPSHOT_TIMEOUT_MS) =>
      new Promise<SandboxSnapshot>((resolve, reject) => {
        if (disposed || !channel || !connected) {
          reject(new Error('The artifact preview is still connecting.'));
          return;
        }
        nextSnapshotId += 1;
        const requestId = `snapshot-${Date.now().toString(36)}-${nextSnapshotId}`;
        const timer = window.setTimeout(() => {
          pendingSnapshots.delete(requestId);
          reject(new Error(`The preview snapshot timed out after ${timeoutMs} ms.`));
        }, timeoutMs);
        pendingSnapshots.set(requestId, { resolve, reject, timer });
        try {
          // Snapshots travel over the dedicated port only; the opaque origin is never consulted.
          channel.port1.postMessage({ type: 'curio:capture-snapshot', request_id: requestId });
        } catch (error) {
          pendingSnapshots.delete(requestId);
          window.clearTimeout(timer);
          reject(error instanceof Error ? error : new Error('The preview snapshot request failed.'));
        }
      }),
    resolveRegion: (rect, timeoutMs = DEFAULT_REGION_TIMEOUT_MS) =>
      new Promise<RegionAnchor>((resolve, reject) => {
        if (disposed || !channel || !connected) {
          reject(new Error('The artifact preview is still connecting.'));
          return;
        }
        nextRegionId += 1;
        const requestId = `region-${Date.now().toString(36)}-${nextRegionId}`;
        const timer = window.setTimeout(() => {
          pendingRegions.delete(requestId);
          reject(new Error(`Region resolution timed out after ${timeoutMs} ms.`));
        }, timeoutMs);
        pendingRegions.set(requestId, { resolve, reject, timer });
        try {
          channel.port1.postMessage({ type: 'curio:resolve-region', request_id: requestId, rect });
        } catch (error) {
          pendingRegions.delete(requestId);
          window.clearTimeout(timer);
          reject(error instanceof Error ? error : new Error('The region resolution request failed.'));
        }
      }),
    trackRegions: (regions) => {
      lastTrackedRegions = regions.slice(0, 200);
      pushTrackedRegions();
    },
    jumpToRegion: (region) => {
      if (!channel || !connected) return;
      try {
        channel.port1.postMessage({
          type: 'curio:jump-region',
          region: {
            x: region.x,
            y: region.y,
            width: region.width,
            height: region.height,
            ...(region.target ? { target: region.target } : {}),
          },
        });
      } catch {
        /* port closed */
      }
    },
  };
}
