/**
 * Real-time co-editing rooms over Yjs (ED-2, ED-3, VS-5).
 *
 * One room per collaborative artifact holds a `Y.Doc` seeded from the current version and
 * persisted to `collab_state` (500 ms autosave). Authorization happens on connect and again
 * on every inbound operation batch (grants are cached for at most 60 s), the broker closes or
 * downgrades connections within a second, and agent writes are applied as attributed Yjs
 * transactions so open browsers see them live.
 */

import * as Y from 'yjs';
import * as encoding from 'lib0/encoding';
import * as decoding from 'lib0/decoding';
import * as syncProtocol from 'y-protocols/sync';
import * as awarenessProtocol from 'y-protocols/awareness';
import { diffChars } from 'diff';
import { MIME, validateExcalidraw, type Capability, type Role } from '@curio/shared';
import type { AppConfig } from '../config.js';
import type { Actor } from '../context.js';
import type { Artifact } from '../db/types.js';
import type { Repo } from '../db/repo.js';
import type { Logger } from '../logger.js';
import type { Broker, BrokerEvent } from './broker.js';
import type { PolicyService } from './policy.js';
import { accessDenied, ServiceError } from './errors.js';
import { assertCan, resolveAccess } from './sharing.js';
import { fragmentToMarkdown, replaceFragmentFromMarkdown, seedFragmentFromMarkdown } from './markdown-collab.js';

export const MESSAGE_SYNC = 0;
export const MESSAGE_AWARENESS = 1;
export const MESSAGE_QUERY_AWARENESS = 3;
/** App-level JSON control frames (`read_only`, `access_revoked`, `room_full`). */
export const MESSAGE_CONTROL = 9;

/** Hard ceiling on cached grants (ED-2); configurable downward for tests. */
export const COLLAB_GRANT_CACHE_MS = 60_000;
export const COLLAB_AUTOSAVE_MS = 500;
export const COLLAB_ROOM_EVICT_MS = 30_000;

export interface CollabSocket {
  send(data: Uint8Array | string): void;
  close(code?: number, reason?: string): void;
  readonly isOpen: boolean;
}

export interface CollabMessageMeta {
  kind: 'sync' | 'awareness' | 'query_awareness' | 'unknown';
}

export interface CollabSnapshot {
  content: string;
  capabilities: Capability[];
  changeNote: string;
  createdBy: string | null;
  createdVia: string;
  actorType: 'human' | 'agent' | 'system';
}

export type SnapshotWriter = (artifact: Artifact, snapshot: CollabSnapshot) => Promise<number | null>;

export interface CollabServiceDeps {
  repo: Repo;
  policy: PolicyService;
  broker: Broker;
  logger: Logger;
  config: AppConfig;
  /** Grace period before an empty room is flushed and evicted from memory (ms). */
  roomEvictMs?: number;
}

interface Room {
  artifactId: string;
  artifactSlug: string;
  type: string;
  doc: Y.Doc;
  /** Slides room canonical text (Markdown with `---` slide separators). */
  text: Y.Text;
  /** Markdown rooms store the ProseMirror document TipTap binds to (ED-2). */
  fragment: Y.XmlFragment;
  /** Excalidraw rooms keep one entry per element, keyed by element id. */
  elements: Y.Map<string>;
  awareness: awarenessProtocol.Awareness;
  connections: Map<string, CollabConnection>;
  saveTimer: NodeJS.Timeout | null;
  snapshotTimer: NodeJS.Timeout | null;
  evictTimer: NodeJS.Timeout | null;
  roomUnsubscribe: (() => void) | null;
  baseVersion: number;
  /** Only human Yjs changes have a live projection; seeding a room never replaces published Markdown. */
  live: boolean;
  revision: number;
  dirtySinceSnapshot: boolean;
  lastActivityAt: number;
  lastSnapshotAt: number;
  saving: Promise<void> | null;
  snapshotting: boolean;
}

export class CollabConnection {
  readonly id: string;
  controlledIds = new Set<number>();
  lastCheckedAt = Date.now();
  readOnly: boolean;
  activeRole: Role;
  /** Count of accepted inbound update frames (acknowledged to the client). */
  appliedFrames = 0;
  /** Set by the room while the connection is subscribed to broker access events. */
  subscribe: (() => void) | null = null;

  constructor(
    readonly artifactId: string,
    readonly artifactSlug: string,
    readonly actor: Actor,
    role: Role,
    readOnly: boolean,
    readonly socket: CollabSocket,
    readonly reauthorize: () => Promise<Role | null>,
    readonly onControl?: (message: { type: string; [key: string]: unknown }) => void,
  ) {
    this.id = crypto.randomUUID();
    this.activeRole = role;
    this.readOnly = readOnly;
    this.userId = actor.userId ?? '';
  }

  readonly userId: string;
}

export function isCollaborativeType(type: string): boolean {
  return type === MIME.MARKDOWN || type === MIME.SLIDES || type === MIME.EXCALIDRAW;
}

function controlFrame(message: Record<string, unknown>): Uint8Array {
  const encoder = encoding.createEncoder();
  encoding.writeVarUint(encoder, MESSAGE_CONTROL);
  encoding.writeVarString(encoder, JSON.stringify(message));
  return encoding.toUint8Array(encoder);
}

/** Compare Markdown ignoring trailing whitespace (rooms always persist a trailing newline). */
function markdownEquivalent(a: string, b: string): boolean {
  return a.replace(/\s+$/, '') === b.replace(/\s+$/, '');
}

/** Element-level signature used to detect whether an agent scene really changed the board. */
function sceneSignature(json: string): string {
  try {
    const parsed = JSON.parse(json) as { elements?: { id?: unknown; version?: unknown }[] };
    const elements = Array.isArray(parsed.elements) ? parsed.elements : [];
    return JSON.stringify(
      elements
        .map((element) => [String(element.id ?? ''), Number(element.version ?? 0)] as const)
        .sort((a, b) => a[0].localeCompare(b[0])),
    );
  } catch {
    return json;
  }
}

function elementKey(element: unknown, index: number): string {
  if (typeof element === 'object' && element !== null && typeof (element as { id?: unknown }).id === 'string') {
    return (element as { id: string }).id;
  }
  return `el-${index}`;
}

export class CollabService {
  private readonly rooms = new Map<string, Room>();
  private readonly opening = new Map<string, Promise<Room>>();
  private snapshotWriter: SnapshotWriter | null = null;

  constructor(private readonly deps: CollabServiceDeps) {}

  setSnapshotWriter(writer: SnapshotWriter): void {
    this.snapshotWriter = writer;
  }

  get maxParticipants(): number {
    return this.deps.config.MAX_ROOM_PARTICIPANTS;
  }

  get snapshotIntervalMs(): number {
    return this.deps.config.COLLAB_SNAPSHOT_INTERVAL_MS;
  }

  /* ------------------------------ rooms ------------------------------- */

  private createRoom(artifact: Artifact): Room {
    const doc = new Y.Doc();
    const room: Room = {
      artifactId: artifact.id,
      artifactSlug: artifact.slug,
      type: artifact.type,
      doc,
      text: doc.getText('content'),
      fragment: doc.getXmlFragment('default'),
      elements: doc.getMap<string>('elements'),
      awareness: new awarenessProtocol.Awareness(doc),
      connections: new Map(),
      saveTimer: null,
      snapshotTimer: null,
      evictTimer: null,
      roomUnsubscribe: null,
      baseVersion: artifact.currentVersion,
      live: false,
      revision: 0,
      dirtySinceSnapshot: false,
      lastActivityAt: Date.now(),
      lastSnapshotAt: Date.now(),
      saving: null,
      snapshotting: false,
    };
    // The server never has presence of its own.
    room.awareness.setLocalState(null);
    doc.on('update', (update: Uint8Array, origin: unknown) => {
      this.onRoomUpdate(room, update, origin);
    });
    room.awareness.on(
      'update',
      ({ added, updated, removed }: { added: number[]; updated: number[]; removed: number[] }, origin: unknown) => {
        this.broadcastAwareness(room, [...added, ...updated, ...removed], origin);
      },
    );
    return room;
  }

  /** Load (or create) the room for an artifact, seeding it from the current version. */
  async ensureRoom(artifact: Artifact): Promise<Room> {
    const existing = this.rooms.get(artifact.id);
    if (existing) return existing;
    const opening = this.opening.get(artifact.id);
    if (opening) return opening;
    const promise = this.loadRoom(artifact).finally(() => this.opening.delete(artifact.id));
    this.opening.set(artifact.id, promise);
    return promise;
  }

  private async loadRoom(artifact: Artifact): Promise<Room> {
    const state = await this.deps.repo.loadCollabState(artifact.id);
    const room = this.createRoom(artifact);
    if (state && state.blob.byteLength > 0 && (state.baseVersion === null || state.baseVersion === artifact.currentVersion)) {
      Y.applyUpdate(room.doc, state.blob, 'server:load');
      room.live = state.live;
    } else {
      const version = await this.deps.repo.findVersion(artifact.id, artifact.currentVersion);
      if (artifact.type === MIME.EXCALIDRAW) {
        const check = validateExcalidraw(version?.content ?? '{"type":"excalidraw","elements":[]}');
        if (check.ok) {
          room.doc.transact(() => {
            for (const [index, element] of check.scene.elements.entries()) {
              room.elements.set(elementKey(element, index), JSON.stringify(element));
            }
          }, 'server:seed');
        }
      } else if (artifact.type === MIME.MARKDOWN) {
        seedFragmentFromMarkdown(room.fragment, version?.content ?? '');
      } else {
        room.doc.transact(() => {
          room.text.insert(0, version?.content ?? '');
        }, 'server:seed');
      }
    }
    room.doc.transact(() => undefined, 'server:ready');
    const collabSub = this.deps.broker.subscribeCollab(room.artifactId, {
      onRemoteUpdate: (update) => {
        if (this.rooms.get(room.artifactId) !== room) return;
        Y.applyUpdate(room.doc, update, 'remote:bus');
      },
      onRemoteVersion: (version, authorVia) => {
        if (this.rooms.get(room.artifactId) !== room || version <= room.baseVersion) return;
        if (authorVia === 'collab') {
          room.baseVersion = version;
          return;
        }
        void this.syncRemoteVersion(room.artifactId, version);
      },
    });
    room.roomUnsubscribe = collabSub.unsubscribe;
    this.rooms.set(artifact.id, room);
    return room;
  }

  private async syncRemoteVersion(artifactId: string, versionNumber: number): Promise<void> {
    try {
      const artifact = await this.deps.repo.findArtifactById(artifactId);
      if (!artifact || artifact.currentVersion !== versionNumber || !this.rooms.has(artifactId)) return;
      const version = await this.deps.repo.findVersion(artifactId, versionNumber);
      if (!version) return;
      await this.applyAgentVersion(artifact, { content: version.content, files: version.files });
    } catch (error) {
      this.deps.logger.warn('collab_remote_version_sync_failed', {
        artifact_id: artifactId,
        version: versionNumber,
        message: (error as Error).message,
      });
    }
  }

  /** Serialize the room's document into a version payload (Markdown text or Excalidraw JSON). */
  serialize(room: Room): string {
    if (room.type === MIME.MARKDOWN) {
      const markdown = fragmentToMarkdown(room.fragment);
      return markdown.trim().length > 0 ? `${markdown.trimEnd()}\n` : '';
    }
    if (room.type === MIME.EXCALIDRAW) {
      const elements: unknown[] = [];
      room.elements.forEach((value) => {
        try {
          elements.push(JSON.parse(value) as unknown);
        } catch {
          /* skip malformed element */
        }
      });
      return JSON.stringify({ type: 'excalidraw', version: 2, elements, appState: {} });
    }
    return room.text.toString();
  }

  private onRoomUpdate(room: Room, update: Uint8Array, origin: unknown): void {
    const encoder = encoding.createEncoder();
    encoding.writeVarUint(encoder, MESSAGE_SYNC);
    syncProtocol.writeUpdate(encoder, update);
    const message = encoding.toUint8Array(encoder);
    for (const connection of room.connections.values()) {
      if (!connection.socket.isOpen) continue;
      // Do not echo an update back to the connection that produced it.
      if (origin === connection) continue;
      connection.socket.send(message);
    }
    if (origin instanceof CollabConnection) {
      this.deps.broker.publishCollabUpdate(room.artifactId, update);
    }
    if (origin instanceof CollabConnection || origin === 'remote:bus') {
      room.live = true;
      room.revision += 1;
    }
    room.dirtySinceSnapshot = true;
    room.lastActivityAt = Date.now();
    this.scheduleSave(room);
    this.scheduleSnapshot(room);
  }

  private scheduleSave(room: Room): void {
    if (room.saveTimer) return;
    room.saveTimer = setTimeout(() => {
      room.saveTimer = null;
      void this.flush(room);
    }, COLLAB_AUTOSAVE_MS);
    room.saveTimer.unref?.();
  }

  /** Persist the current document state (debounced autosave + explicit flush). */
  async flush(room: Room): Promise<void> {
    if (room.saving) {
      await room.saving;
      return this.flush(room);
    }
    const update = Y.encodeStateAsUpdate(room.doc);
    const live = room.live;
    let preview: string | null = null;
    if (live) {
      // Never let malformed editor data prevent the Yjs state itself from autosaving.
      try {
        const content = this.serialize(room);
        if (Buffer.byteLength(content) <= this.deps.config.MAX_CONTENT_BYTES) preview = content;
      } catch { /* A viewer can still display the last published version. */ }
    }
    room.saving = this.deps.repo
      .upsertCollabState(room.artifactId, update, Date.now(), room.baseVersion, preview)
      .then(() => {
        if (live) this.deps.broker.publish(room.artifactId, { type: 'collab_updated' });
      })
      .catch((error: unknown) => {
        this.deps.logger.warn('collab_persist_failed', { message: (error as Error).message });
      })
      .finally(() => {
        room.saving = null;
      });
    return room.saving;
  }

  private scheduleSnapshot(room: Room): void {
    if (room.snapshotTimer || this.snapshotIntervalMs <= 0) return;
    room.snapshotTimer = setTimeout(() => {
      room.snapshotTimer = null;
      const active = Date.now() - room.lastActivityAt < this.snapshotIntervalMs * 2;
      if (!active || !room.dirtySinceSnapshot) return;
      void this.snapshotRoom(room, {
        changeNote: 'Collaborative snapshot',
        createdBy: null,
        createdVia: 'collab',
        actorType: 'system',
      }).catch((error: unknown) => {
        // CM-8 version caps (and transient write failures) must not crash the timer.
        this.deps.logger.warn('collab_snapshot_failed', { message: (error as Error).message });
      });
    }, this.snapshotIntervalMs);
    room.snapshotTimer.unref?.();
  }

  /** Materialize an immutable version from the room, deduplicating identical content (VS-5). */
  async snapshotRoom(
    room: Room,
    meta: { changeNote: string; createdBy: string | null; createdVia: string; actorType: 'human' | 'agent' | 'system' },
  ): Promise<number | null> {
    if (!this.snapshotWriter || room.snapshotting) return null;
    room.snapshotting = true;
    try {
      await this.flush(room);
      const artifact = await this.deps.repo.findArtifactById(room.artifactId);
      if (!artifact || artifact.currentVersion !== room.baseVersion) return null;
      const revision = room.revision;
      const version = await this.snapshotWriter(artifact, {
        content: this.serialize(room),
        capabilities: artifact.capabilities,
        changeNote: meta.changeNote,
        createdBy: meta.createdBy,
        createdVia: meta.createdVia,
        actorType: meta.actorType,
      });
      if (version !== null && version > room.baseVersion) {
        room.baseVersion = version;
        room.live = revision !== room.revision;
        this.scheduleSave(room);
      }
      room.dirtySinceSnapshot = revision !== room.revision;
      room.lastSnapshotAt = Date.now();
      return version;
    } finally {
      room.snapshotting = false;
    }
  }

  /* --------------------------- connections ---------------------------- */

  async connect(input: {
    artifact: Artifact;
    actor: Actor;
    role: Role;
    socket: CollabSocket;
    reauthorize: () => Promise<Role | null>;
  }): Promise<CollabConnection> {
    const room = await this.ensureRoom(input.artifact);
    if (room.evictTimer) {
      clearTimeout(room.evictTimer);
      room.evictTimer = null;
    }
    const canWrite = input.role === 'editor' || input.role === 'co_owner' || input.role === 'owner';
    const roomFull = room.connections.size >= this.maxParticipants;
    const readOnly = !canWrite || roomFull;
    const connection = new CollabConnection(
      room.artifactId,
      room.artifactSlug,
      input.actor,
      input.role,
      readOnly,
      input.socket,
      input.reauthorize,
    );
    room.connections.set(connection.id, connection);

    const subscription = this.deps.broker.subscribe({
      artifactId: room.artifactId,
      userId: input.actor.userId,
      // AUTH-3: revoking the cookie session behind this socket closes it (4003).
      sessionId: input.actor.sessionId ?? null,
      publicLink: false,
      deliver: (event) => this.handleBrokerEvent(connection, event),
    });
    connection.subscribe = subscription.unsubscribe;

    if (roomFull) {
      connection.socket.send(
        controlFrame({ type: 'read_only', reason: 'room_full', participants: room.connections.size, limit: this.maxParticipants }),
      );
    } else if (readOnly) {
      connection.socket.send(controlFrame({ type: 'read_only', reason: 'role' }));
    }

    // Send our state vector so the client can answer with its own state.
    const encoder = encoding.createEncoder();
    encoding.writeVarUint(encoder, MESSAGE_SYNC);
    syncProtocol.writeSyncStep1(encoder, room.doc);
    connection.socket.send(encoding.toUint8Array(encoder));
    if (room.awareness.getStates().size > 0) {
      const awarenessEncoder = encoding.createEncoder();
      encoding.writeVarUint(awarenessEncoder, MESSAGE_AWARENESS);
      encoding.writeVarUint8Array(
        awarenessEncoder,
        awarenessProtocol.encodeAwarenessUpdate(room.awareness, [...room.awareness.getStates().keys()]),
      );
      connection.socket.send(encoding.toUint8Array(awarenessEncoder));
    }
    return connection;
  }

  private handleBrokerEvent(connection: CollabConnection, event: BrokerEvent): void {
    if (event.type === 'access_revoked') {
      this.disconnect(connection, 4003, 'access_revoked');
      return;
    }
    if (event.type === 'access_changed') {
      const role = event.role;
      if (role === null) {
        this.disconnect(connection, 4003, 'access_revoked');
        return;
      }
      connection.activeRole = role;
      if (role !== 'editor' && role !== 'co_owner' && role !== 'owner') {
        connection.readOnly = true;
        connection.socket.send(controlFrame({ type: 'read_only', reason: 'downgraded', role }));
      }
      return;
    }
    if (event.type === 'artifact_deleted') {
      this.disconnect(connection, 4004, 'artifact_deleted');
    }
  }

  private broadcastAwareness(room: Room, clientIds: number[], origin: unknown): void {
    if (clientIds.length === 0) return;
    const encoder = encoding.createEncoder();
    encoding.writeVarUint(encoder, MESSAGE_AWARENESS);
    encoding.writeVarUint8Array(
      encoder,
      awarenessProtocol.encodeAwarenessUpdate(room.awareness, [...new Set(clientIds)]),
    );
    const message = encoding.toUint8Array(encoder);
    for (const connection of room.connections.values()) {
      if (!connection.socket.isOpen) continue;
      if (origin === connection) continue;
      connection.socket.send(message);
    }
  }

  /** Re-authorize a connection when its cached grant is older than 60 s (ED-2, AC-6). */
  private async recheckIfStale(connection: CollabConnection): Promise<boolean> {
    // Never cache a grant longer than 60 s; deployments may tighten this.
    const cacheMs = Math.min(this.deps.config.COLLAB_GRANT_CACHE_MS, COLLAB_GRANT_CACHE_MS);
    if (Date.now() - connection.lastCheckedAt < cacheMs) return true;
    connection.lastCheckedAt = Date.now();
    const role = await connection.reauthorize();
    if (!role) {
      this.disconnect(connection, 4003, 'access_revoked');
      return false;
    }
    connection.activeRole = role;
    if ((role !== 'editor' && role !== 'co_owner' && role !== 'owner') && !connection.readOnly) {
      connection.readOnly = true;
      connection.socket.send(controlFrame({ type: 'read_only', reason: 'downgraded', role }));
    }
    return true;
  }

  /** Handle one binary frame from a client (sync, awareness, or query-awareness). */
  handleClientMessage(connection: CollabConnection, data: Uint8Array): void {
    const room = this.rooms.get(connection.artifactId);
    if (!room || !connection.socket.isOpen) return;
    const decoder = decoding.createDecoder(data);
    let messageType: number;
    try {
      messageType = decoding.readVarUint(decoder);
    } catch {
      return;
    }

    if (messageType === MESSAGE_SYNC) {
      void this.handleSyncMessage(connection, room, decoder, data);
      return;
    }
    if (messageType === MESSAGE_AWARENESS) {
      const update = decoding.readVarUint8Array(decoder);
      decodeAwarenessIds(update).forEach((id) => connection.controlledIds.add(id));
      awarenessProtocol.applyAwarenessUpdate(room.awareness, update, connection);
      return;
    }
    if (messageType === MESSAGE_QUERY_AWARENESS) {
      if (room.awareness.getStates().size === 0) return;
      const encoder = encoding.createEncoder();
      encoding.writeVarUint(encoder, MESSAGE_AWARENESS);
      encoding.writeVarUint8Array(
        encoder,
        awarenessProtocol.encodeAwarenessUpdate(room.awareness, [...room.awareness.getStates().keys()]),
      );
      connection.socket.send(encoding.toUint8Array(encoder));
    }
  }

  private async handleSyncMessage(
    connection: CollabConnection,
    room: Room,
    decoder: decoding.Decoder,
    frame: Uint8Array,
  ): Promise<void> {
    if (!(await this.recheckIfStale(connection))) return;
    if (!connection.socket.isOpen) return;

    if (connection.readOnly) {
      // Read-only peers may ask for our state, but their updates are never applied.
      const subtype = decoding.readVarUint(decoder);
      if (subtype === syncProtocol.messageYjsSyncStep1) {
        const encoder = encoding.createEncoder();
        encoding.writeVarUint(encoder, MESSAGE_SYNC);
        syncProtocol.writeSyncStep2(encoder, room.doc, decoding.readVarUint8Array(decoder));
        connection.socket.send(encoding.toUint8Array(encoder));
      }
      return;
    }

    // Peek at the sync subtype so an accepted update can be acknowledged to its sender
    // (used for round-trip measurements and by clients to confirm a write landed).
    const peek = decoding.createDecoder(frame.subarray(decoder.pos));
    const subtype = decoding.readVarUint(peek);

    const encoder = encoding.createEncoder();
    encoding.writeVarUint(encoder, MESSAGE_SYNC);
    syncProtocol.readSyncMessage(decoder, encoder, room.doc, connection);
    if (encoding.length(encoder) > 1) {
      connection.socket.send(encoding.toUint8Array(encoder));
    }
    if (subtype === syncProtocol.messageYjsUpdate) {
      connection.appliedFrames += 1;
      connection.socket.send(controlFrame({ type: 'ack', frames: connection.appliedFrames }));
    }
  }

  private scheduleEvict(room: Room): void {
    if (room.evictTimer || room.connections.size > 0) return;
    const delay = this.deps.roomEvictMs ?? COLLAB_ROOM_EVICT_MS;
    if (delay < 0) return;
    room.evictTimer = setTimeout(() => {
      room.evictTimer = null;
      void this.evictRoom(room);
    }, delay);
    room.evictTimer.unref?.();
  }

  private async evictRoom(room: Room): Promise<void> {
    if (room.connections.size > 0) return;
    if (this.rooms.get(room.artifactId) !== room) return;
    if (room.saveTimer) {
      clearTimeout(room.saveTimer);
      room.saveTimer = null;
    }
    if (room.snapshotTimer) {
      clearTimeout(room.snapshotTimer);
      room.snapshotTimer = null;
    }
    await this.flush(room);
    if (room.connections.size > 0 || this.rooms.get(room.artifactId) !== room) return;
    this.rooms.delete(room.artifactId);
    room.roomUnsubscribe?.();
    room.roomUnsubscribe = null;
    room.awareness.destroy();
    room.doc.destroy();
  }

  disconnect(connection: CollabConnection, code = 1000, reason = 'closed'): void {
    const room = this.rooms.get(connection.artifactId);
    if (room) {
      awarenessProtocol.removeAwarenessStates(room.awareness, [...connection.controlledIds], 'disconnect');
      room.connections.delete(connection.id);
      if (room.connections.size === 0) {
        void this.flush(room);
        this.scheduleEvict(room);
      }
    }
    connection.subscribe?.();
    connection.socket.close(code, reason);
  }

  handleClose(connection: CollabConnection): void {
    const room = this.rooms.get(connection.artifactId);
    if (!room) return;
    awarenessProtocol.removeAwarenessStates(room.awareness, [...connection.controlledIds], 'disconnect');
    room.connections.delete(connection.id);
    connection.subscribe?.();
    if (room.connections.size === 0) {
      void this.flush(room);
      this.scheduleEvict(room);
    }
  }

  /* ----------------------- agent interoperability --------------------- */

  /**
   * Apply an agent-authored version to an active room (ED-3): compute a minimal diff against
   * the room's current content and apply it in one attributed Yjs transaction, which the
   * room's update handler broadcasts to every connected browser.
   */
  async applyAgentVersion(artifact: Artifact, version: { content: string | null; files: Record<string, string> | null }): Promise<boolean> {
    if (!isCollaborativeType(artifact.type)) return false;
    const room = this.rooms.get(artifact.id) ?? await this.opening.get(artifact.id);
    if (!room || artifact.currentVersion < room.baseVersion) return false;
    room.baseVersion = artifact.currentVersion;
    room.live = false;
    const target = version.files ? Object.values(version.files).join('\n') : (version.content ?? '');
    const origin = { agent: true as const };

    /**
     * The agent's own version already captured this turn's content, so the turn-boundary
     * snapshot only fires when the room still holds edits the committed version lacks.
     */
    const snapshotIfDiverged = async (committedTarget: string, roomContent: string): Promise<void> => {
      await this.flush(room);
      const diverged =
        artifact.type === MIME.EXCALIDRAW
          ? sceneSignature(committedTarget) !== sceneSignature(roomContent)
          : !markdownEquivalent(committedTarget, roomContent);
      if (!diverged) return;
      await this.snapshotRoom(room, {
        changeNote: 'Agent update',
        createdBy: artifact.ownerId,
        createdVia: 'agent',
        actorType: 'agent',
      });
    };

    if (artifact.type === MIME.EXCALIDRAW) {
      const check = validateExcalidraw(target);
      if (!check.ok) return false;
      room.doc.transact(() => {
        const nextIds = new Set<string>();
        for (const [index, element] of check.scene.elements.entries()) {
          const key = elementKey(element, index);
          nextIds.add(key);
          room.elements.set(key, JSON.stringify(element));
        }
        for (const key of [...room.elements.keys()]) {
          if (!nextIds.has(key)) room.elements.delete(key);
        }
      }, origin);
      await snapshotIfDiverged(target, JSON.stringify({ elements: check.scene.elements }));
      return true;
    }

    if (artifact.type === MIME.MARKDOWN) {
      const currentMarkdown = fragmentToMarkdown(room.fragment);
      if (markdownEquivalent(currentMarkdown, target)) {
        await this.flush(room);
        return true;
      }
      replaceFragmentFromMarkdown(room.fragment, target);
      await snapshotIfDiverged(target, fragmentToMarkdown(room.fragment));
      return true;
    }

    const current = room.text.toString();
    if (current === target) {
      await this.flush(room);
      return true;
    }
    const changes = diffChars(current, target);
    room.doc.transact(() => {
      let cursor = 0;
      for (const change of changes) {
        if (change.added) {
          room.text.insert(cursor, change.value);
          cursor += change.value.length;
        } else if (change.removed) {
          room.text.delete(cursor, change.value.length);
        } else {
          cursor += change.value.length;
        }
      }
    }, origin);
    await snapshotIfDiverged(target, room.text.toString());
    return true;
  }

  /** Read the last autosave without joining a room or changing an immutable version. */
  async livePreview(actor: Actor, slug: string) {
    if (actor.via !== 'web' || !actor.userId) throw accessDenied();
    const policy = await this.deps.policy.get();
    const access = await resolveAccess(this.deps.repo, actor, slug, { policy });
    assertCan(access, 'read', policy);
    const { artifact } = access;
    if (!access.role || access.viaPublicLink || !isCollaborativeType(artifact.type)) throw accessDenied();
    const content = await this.deps.repo.collabPreview(artifact.id, artifact.currentVersion);
    return { version: artifact.currentVersion, content };
  }

  async saveNamed(artifact: Artifact, actor: Actor) {
    const room = this.rooms.get(artifact.id);
    if (!room) throw new ServiceError(409, 'no_active_room', 'No collaborative room is active for this artifact. Publish with curio_update (or open the editor) instead.');
    return this.snapshotRoom(room, {
      changeNote: `Named version saved by ${actor.email ?? 'a teammate'}`,
      createdBy: actor.userId,
      createdVia: 'web',
      actorType: 'human',
    });
  }

  /** Current room content after flushing (never used as the published GET response). */
  async currentContent(artifact: Artifact): Promise<string | null> {
    const room = this.rooms.get(artifact.id);
    if (!room) return null;
    await this.flush(room);
    return this.serialize(room);
  }

  roomFor(artifactId: string): { participants: number } | null {
    const room = this.rooms.get(artifactId);
    return room ? { participants: room.connections.size } : null;
  }

  /** Flush every room (shutdown) so no edits are lost. */
  async close(): Promise<void> {
    for (const room of this.rooms.values()) {
      if (room.saveTimer) clearTimeout(room.saveTimer);
      if (room.snapshotTimer) clearTimeout(room.snapshotTimer);
      if (room.evictTimer) clearTimeout(room.evictTimer);
      room.roomUnsubscribe?.();
      room.roomUnsubscribe = null;
      // The sockets' own close events may arrive after the rooms are gone and could not clean up.
      for (const connection of room.connections.values()) connection.subscribe?.();
      await this.flush(room);
      room.awareness.destroy();
      room.doc.destroy();
    }
    this.rooms.clear();
  }
}

/** Read the awareness client ids an update touches (used to clean up presence on close). */
function decodeAwarenessIds(update: Uint8Array): number[] {
  const ids: number[] = [];
  try {
    const decoder = decoding.createDecoder(update);
    const count = decoding.readVarUint(decoder);
    for (let index = 0; index < count; index += 1) {
      ids.push(decoding.readVarUint(decoder));
      decoding.readVarUint(decoder); // clock
      const state = decoding.readVarString(decoder);
      if (state === 'null') {
        // Removed state; nothing to track.
      }
    }
  } catch {
    return ids;
  }
  return ids;
}
