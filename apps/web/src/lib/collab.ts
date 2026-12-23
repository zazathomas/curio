/**
 * Minimal Yjs WebSocket provider for Curio collaboration rooms (ED-2).
 *
 * Speaks the same binary protocol as the server (y-protocols sync + awareness) over the
 * cookie-authenticated `/ws/collab/:slug` socket. Never sends a token in the URL; the
 * browser attaches the HttpOnly session cookie automatically. Server control frames switch
 * the provider to read-only (downgrade) or close it (revocation).
 */

import * as Y from 'yjs';
import * as encoding from 'lib0/encoding';
import * as decoding from 'lib0/decoding';
import * as syncProtocol from 'y-protocols/sync';
import * as awarenessProtocol from 'y-protocols/awareness';

export type CollabStatus = 'connecting' | 'connected' | 'disconnected';

/** A collaborator's published viewport/slide/board state (M26 follow mode). */
export type PeerView =
  | { kind: 'markdown'; headingId?: string | null; scrollRatio: number }
  | { kind: 'slides'; slideIndex: number }
  | { kind: 'excalidraw'; scrollX: number; scrollY: number; zoom: number };

/** One peer as the header chips render it. */
export interface Peer {
  clientId: number;
  name: string;
  color: string;
  view: PeerView | null;
}

export interface CollabProviderOptions {
  slug: string;
  doc?: Y.Doc;
  onStatus?: (status: CollabStatus) => void;
  onReadOnly?: (reason: string) => void;
  onAccessRevoked?: (reason: string) => void;
}

const MESSAGE_SYNC = 0;
const MESSAGE_AWARENESS = 1;
const MESSAGE_QUERY_AWARENESS = 3;
const MESSAGE_CONTROL = 9;
const RECONNECT_BASE_MS = 500;
const RECONNECT_MAX_MS = 10_000;

export class CurioCollabProvider {
  readonly doc: Y.Doc;
  readonly awareness: awarenessProtocol.Awareness;
  readOnly = false;
  status: CollabStatus = 'disconnected';

  private ws: WebSocket | null = null;
  /** Socket closed by the owner; reconnects stop until `connect()` is called again. */
  private destroyed = false;
  /** Access was revoked or the artifact deleted: never reconnect. */
  private revoked = false;
  /** Y.Doc and awareness freed; the provider can no longer be used. */
  private disposed = false;
  private teardownTimer: number | null = null;
  private retries = 0;
  private reconnectTimer: number | null = null;
  private readonly options: CollabProviderOptions;

  constructor(options: CollabProviderOptions) {
    this.options = options;
    this.doc = options.doc ?? new Y.Doc();
    this.awareness = new awarenessProtocol.Awareness(this.doc);
    // TipTap/y-prosemirror generates updates with its own transaction origin, so send every
    // update that did not come from this provider (remote updates are applied with `this`).
    this.doc.on('update', (update: Uint8Array, origin: unknown) => {
      if (origin !== this && !this.readOnly) {
        this.sendSync((encoder) => syncProtocol.writeUpdate(encoder, update));
      }
    });
    this.awareness.on(
      'update',
      (
        { added, updated, removed }: { added: number[]; updated: number[]; removed: number[] },
        origin: unknown,
      ) => {
        if (origin === this) return;
        const changed = [...added, ...updated, ...removed];
        if (changed.length === 0) return;
        const encoder = encoding.createEncoder();
        encoding.writeVarUint(encoder, MESSAGE_AWARENESS);
        encoding.writeVarUint8Array(
          encoder,
          awarenessProtocol.encodeAwarenessUpdate(this.awareness, changed),
        );
        this.sendRaw(encoding.toUint8Array(encoder));
      },
    );
  }

  connect(): void {
    // React StrictMode runs effect cleanup and setup back to back in development; a connect
    // in the same commit cancels the deferred teardown so the editor keeps a live document.
    if (this.teardownTimer !== null) {
      window.clearTimeout(this.teardownTimer);
      this.teardownTimer = null;
    }
    if (this.revoked || this.disposed) return;
    this.destroyed = false;
    if (this.ws) return;
    this.setStatus('connecting');
    const protocol = window.location.protocol === 'https:' ? 'wss' : 'ws';
    const url = `${protocol}://${window.location.host}/ws/collab/${encodeURIComponent(this.options.slug)}`;
    const socket = new WebSocket(url);
    socket.binaryType = 'arraybuffer';
    this.ws = socket;

    socket.addEventListener('open', () => {
      this.retries = 0;
      this.setStatus('connected');
      this.sendSync((encoder) => syncProtocol.writeSyncStep1(encoder, this.doc));
      if (this.awareness.getLocalState() !== null) {
        const encoder = encoding.createEncoder();
        encoding.writeVarUint(encoder, MESSAGE_AWARENESS);
        encoding.writeVarUint8Array(
          encoder,
          awarenessProtocol.encodeAwarenessUpdate(this.awareness, [this.doc.clientID]),
        );
        this.sendRaw(encoding.toUint8Array(encoder));
      }
    });

    socket.addEventListener('message', (event) => {
      if (typeof event.data === 'string') return;
      this.handleFrame(new Uint8Array(event.data as ArrayBuffer));
    });

    socket.addEventListener('close', () => {
      if (this.ws === socket) this.ws = null;
      if (this.destroyed || this.revoked) return;
      this.setStatus('disconnected');
      this.scheduleReconnect();
    });

    socket.addEventListener('error', () => {
      try {
        socket.close();
      } catch {
        /* already closed */
      }
    });
  }

  private handleFrame(frame: Uint8Array): void {
    const decoder = decoding.createDecoder(frame);
    const messageType = decoding.readVarUint(decoder);
    if (messageType === MESSAGE_SYNC) {
      const encoder = encoding.createEncoder();
      encoding.writeVarUint(encoder, MESSAGE_SYNC);
      syncProtocol.readSyncMessage(decoder, encoder, this.doc, this);
      if (encoding.length(encoder) > 1) this.sendRaw(encoding.toUint8Array(encoder));
      return;
    }
    if (messageType === MESSAGE_AWARENESS) {
      awarenessProtocol.applyAwarenessUpdate(this.awareness, decoding.readVarUint8Array(decoder), this);
      return;
    }
    if (messageType === MESSAGE_QUERY_AWARENESS) {
      const encoder = encoding.createEncoder();
      encoding.writeVarUint(encoder, MESSAGE_AWARENESS);
      encoding.writeVarUint8Array(
        encoder,
        awarenessProtocol.encodeAwarenessUpdate(this.awareness, [...this.awareness.getStates().keys()]),
      );
      this.sendRaw(encoding.toUint8Array(encoder));
      return;
    }
    if (messageType === MESSAGE_CONTROL) {
      const raw = decoding.readVarString(decoder);
      let control: { type?: string; reason?: string };
      try {
        control = JSON.parse(raw) as { type?: string; reason?: string };
      } catch {
        return;
      }
      if (control.type === 'read_only') {
        this.readOnly = true;
        this.options.onReadOnly?.(control.reason ?? 'read_only');
      }
      if (control.type === 'access_revoked' || control.type === 'artifact_deleted') {
        this.destroyed = true;
        this.revoked = true;
        this.options.onAccessRevoked?.(control.type);
        this.ws?.close();
      }
    }
  }

  private sendSync(write: (encoder: encoding.Encoder) => void): void {
    const encoder = encoding.createEncoder();
    encoding.writeVarUint(encoder, MESSAGE_SYNC);
    write(encoder);
    this.sendRaw(encoding.toUint8Array(encoder));
  }

  private sendRaw(message: Uint8Array<ArrayBuffer>): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(message);
    }
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer !== null) return;
    const delay = Math.min(RECONNECT_BASE_MS * 2 ** this.retries, RECONNECT_MAX_MS);
    this.retries += 1;
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
  }

  private setStatus(status: CollabStatus): void {
    this.status = status;
    this.options.onStatus?.(status);
  }

  /**
   * Close the socket now and free the Y.Doc/awareness on the next tick. A `connect()` before
   * then (StrictMode's immediate re-run of the effect) cancels the teardown.
   */
  destroy(): void {
    this.destroyed = true;
    if (this.reconnectTimer !== null) window.clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    const socket = this.ws;
    this.ws = null;
    socket?.close();
    if (this.disposed || this.teardownTimer !== null) return;
    this.teardownTimer = window.setTimeout(() => {
      this.teardownTimer = null;
      this.dispose();
    }, 0);
  }

  private dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.destroyed = true;
    awarenessProtocol.removeAwarenessStates(this.awareness, [...this.awareness.getStates().keys()], 'destroy');
    this.awareness.destroy();
    this.doc.destroy();
  }

  /** Number of peers sharing presence with this client (including itself). */
  participantCount(): number {
    return this.awareness.getStates().size;
  }

  /**
   * Publish (or merge) this client's awareness state. TipTap's caret extension owns the
   * `user` field, so the local state is merged rather than replaced.
   */
  setPresence(patch: Record<string, unknown>): void {
    if (this.destroyed) return;
    const current = (this.awareness.getLocalState() ?? {}) as Record<string, unknown>;
    this.awareness.setLocalState({ ...current, ...patch });
  }

  /** Peers with a published identity (the local client is excluded). */
  peers(): Peer[] {
    const out: Peer[] = [];
    for (const [clientId, state] of this.awareness.getStates() as Map<number, Record<string, unknown>>) {
      if (clientId === this.doc.clientID) continue;
      const user = (state?.user ?? null) as { name?: unknown; color?: unknown } | null;
      if (!user || typeof user.name !== 'string') continue;
      out.push({
        clientId,
        name: user.name,
        color: typeof user.color === 'string' ? user.color : '#64748b',
        view: (state?.view ?? null) as PeerView | null,
      });
    }
    return out.sort((a, b) => a.name.localeCompare(b.name));
  }

  /** Observe awareness changes (chips + follow mode). Returns an unsubscribe function. */
  onAwarenessChange(handler: () => void): () => void {
    const listener = (): void => handler();
    this.awareness.on('change', listener);
    return () => this.awareness.off('change', listener);
  }
}
