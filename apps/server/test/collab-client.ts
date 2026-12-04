/**
 * Test harness for the collaboration WebSocket endpoint: a real Node HTTP server plus a
 * minimal Yjs client that speaks the same binary protocol the browser provider uses.
 */

import type { AddressInfo } from 'node:net';
import WebSocket from 'ws';
import * as Y from 'yjs';
import * as encoding from 'lib0/encoding';
import * as decoding from 'lib0/decoding';
import * as syncProtocol from 'y-protocols/sync';
import type { CurioApp } from '../src/index.js';
import { createCurioServer } from '../src/server.js';

export interface TestServer {
  port: number;
  close: () => Promise<void>;
}

export async function startTestServer(curio: CurioApp): Promise<TestServer> {
  const server = createCurioServer(curio);
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const port = (server.address() as AddressInfo).port;
  return {
    port,
    close: async () => {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await curio.deps.collab.close();
    },
  };
}

export interface CollabClientOptions {
  port: number;
  slug: string;
  cookie: string;
  origin?: string;
  query?: string;
}

export interface ControlFrame {
  type: string;
  [key: string]: unknown;
}

export class TestCollabClient {
  readonly doc = new Y.Doc();
  readonly text = this.doc.getText('content');
  readonly fragment = this.doc.getXmlFragment('default');
  readonly elements = this.doc.getMap<string>('elements');
  readonly ws: WebSocket;
  readonly controls: ControlFrame[] = [];
  remoteUpdates = 0;
  acks = 0;
  readOnly = false;
  roundTrips: number[] = [];
  closed: { code: number; reason: string } | null = null;
  /** Resolves once the initial sync exchange finished. */
  readonly ready: Promise<void>;

  private resolveReady: (() => void) | null = null;
  private readonly sentAt: number[] = [];

  constructor(options: CollabClientOptions) {
    this.ws = new WebSocket(
      `ws://127.0.0.1:${options.port}/ws/collab/${encodeURIComponent(options.slug)}${options.query ?? ''}`,
      {
        headers: {
          Origin: options.origin ?? 'http://localhost:3000',
          Cookie: `curio_session=${options.cookie}`,
        },
      },
    );
    this.ready = new Promise<void>((resolve) => {
      this.resolveReady = resolve;
    });
    this.doc.on('update', (update: Uint8Array, origin: unknown) => {
      if (origin === 'local') {
        this.sentAt.push(Date.now());
        this.sendSyncFrame((encoder) => syncProtocol.writeUpdate(encoder, update));
      } else {
        this.remoteUpdates += 1;
      }
    });
    this.ws.on('open', () => {
      this.sendSyncFrame((encoder) => syncProtocol.writeSyncStep1(encoder, this.doc));
    });
    this.ws.on('message', (data: Buffer) => {
      this.handleFrame(new Uint8Array(data));
    });
    this.ws.on('close', (code, reason) => {
      this.closed = { code, reason: reason.toString() };
    });
    this.ws.on('error', () => {
      /* surfaced via close */
    });
  }

  private handleFrame(frame: Uint8Array): void {
    const decoder = decoding.createDecoder(frame);
    const messageType = decoding.readVarUint(decoder);
    if (messageType === 0) {
      const encoder = encoding.createEncoder();
      encoding.writeVarUint(encoder, 0);
      syncProtocol.readSyncMessage(decoder, encoder, this.doc, this);
      if (encoding.length(encoder) > 1) this.ws.send(encoding.toUint8Array(encoder));
      this.resolveReady?.();
      return;
    }
    if (messageType === 9) {
      const raw = decoding.readVarString(decoder);
      let parsed: ControlFrame | null = null;
      try {
        parsed = JSON.parse(raw) as ControlFrame;
      } catch {
        parsed = null;
      }
      if (parsed) {
        this.controls.push(parsed);
        if (parsed.type === 'ack') {
          this.acks += 1;
          const frames = Number(parsed.frames ?? 0);
          const sentAt = this.sentAt[frames - 1];
          if (typeof sentAt === 'number') this.roundTrips.push(Date.now() - sentAt);
        }
        if (parsed.type === 'read_only') this.readOnly = true;
      }
    }
  }

  private sendSyncFrame(write: (encoder: encoding.Encoder) => void): void {
    if (this.ws.readyState !== WebSocket.OPEN) return;
    const encoder = encoding.createEncoder();
    encoding.writeVarUint(encoder, 0);
    write(encoder);
    this.ws.send(encoding.toUint8Array(encoder));
  }

  /** Insert text into the slides Markdown `Y.Text` (the way the slide editor would). */
  insert(value: string): void {
    this.doc.transact(() => {
      this.text.insert(this.text.length, value);
    }, 'local');
  }

  /** Append a paragraph to the Markdown `Y.XmlFragment` (TipTap's document shape). */
  appendParagraph(value: string): void {
    this.doc.transact(() => {
      const paragraph = new Y.XmlElement('paragraph');
      const textNode = new Y.XmlText();
      paragraph.insert(0, [textNode]);
      this.fragment.insert(this.fragment.length, [paragraph]);
      textNode.insert(0, value);
    }, 'local');
  }

  async waitFor(check: () => boolean, timeoutMs = 5000, label = 'condition'): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!check()) {
      if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  close(): void {
    try {
      this.ws.close();
    } catch {
      /* already closed */
    }
    this.doc.destroy();
  }
}

/** Percentile helper for the collaboration latency assertions. */
export function percentile(samples: number[], p: number): number {
  if (samples.length === 0) return 0;
  const sorted = [...samples].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, index)] ?? 0;
}
