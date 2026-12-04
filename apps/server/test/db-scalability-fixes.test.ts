/**
 * Regression suite for Lane 2 Backend/DB/Scalability audit fixes.
 */

import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { sql } from 'drizzle-orm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import type { Actor } from '../src/context.js';
import { silentLogger } from '../src/logger.js';
import { LocalFsAssetStore } from '../src/services/assetStore.js';
import { AgentRegistry } from '../src/services/agentRegistry.js';
import { recordAudit, verifyAuditChain } from '../src/services/audit.js';
import {
  Broker,
  BROKER_CHANNEL,
  type BrokerBus,
  type BrokerEvent,
  type PgListenClient,
} from '../src/services/broker.js';
import { CollabService, type CollabSocket } from '../src/services/collab.js';
import { EmailService } from '../src/services/email.js';
import { PolicyService } from '../src/services/policy.js';
import { RetentionService } from '../src/services/retention.js';
import { fragmentToMarkdown } from '../src/services/markdown-collab.js';
import { createHarness, jsonRequest, type Harness } from './helpers.js';
import { createArtifact, grant, mintToken, signIn, webRequest } from './support.js';

let harness: Harness | undefined;
const tempDirs: string[] = [];

afterEach(async () => {
  if (harness) await harness.close();
  harness = undefined;
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

class InMemoryBusHub {
  readonly listeners = new Set<(payload: string) => void>();
  readonly sent: string[] = [];

  createBus(): BrokerBus {
    let localHandler: ((payload: string) => void) | null = null;
    return {
      subscribe: (handler) => {
        localHandler = handler;
        this.listeners.add(handler);
      },
      notify: async (payload) => {
        this.sent.push(payload);
        for (const listener of this.listeners) {
          listener(payload);
        }
      },
      close: async () => {
        if (localHandler) {
          this.listeners.delete(localHandler);
          localHandler = null;
        }
      },
    };
  }
}

class FakePgClient implements PgListenClient {
  connected = false;
  ended = false;
  readonly queries: Array<{ text: string; values?: readonly string[] | undefined }> = [];
  private notificationListeners: Array<(msg: { channel: string; payload?: string | undefined }) => void> = [];
  private errorListeners: Array<(err: Error) => void> = [];
  private endListeners: Array<() => void> = [];

  async connect(): Promise<void> {
    this.connected = true;
  }
  async query(text: string, values?: readonly string[]): Promise<void> {
    this.queries.push({ text, values });
  }
  async end(): Promise<void> {
    this.ended = true;
  }
  onNotification(listener: (msg: { channel: string; payload?: string | undefined }) => void): void {
    this.notificationListeners.push(listener);
  }
  onError(listener: (err: Error) => void): void {
    this.errorListeners.push(listener);
  }
  onEnd(listener: () => void): void {
    this.endListeners.push(listener);
  }
  removeAllListeners(): void {
    this.notificationListeners = [];
    this.errorListeners = [];
    this.endListeners = [];
  }
  emitError(err: Error): void {
    for (const listener of [...this.errorListeners]) listener(err);
  }
}

describe('Lane 2 DB & Scalability fixes', () => {
  it('SqliteDb serializes standalone queries with async transactions so rollbacks cannot clobber concurrent writes', async () => {
    harness = await createHarness({ dialect: 'sqlite' });
    const now = Date.now();

    const failingTx = harness.db
      .transaction(async (tx) => {
        await tx.run(
          sql`INSERT INTO users (id, email, created_at, is_operator) VALUES ('tx-u', 'tx@example.com', ${now}, ${false})`,
        );
        await new Promise((resolve) => setTimeout(resolve, 40));
        throw new Error('forced rollback');
      })
      .catch((err: Error) => err.message);

    // Concurrent standalone write while the async transaction is suspended across an await.
    const standaloneWrite = harness.db.run(
      sql`INSERT INTO users (id, email, created_at, is_operator) VALUES ('solo-u', 'solo@example.com', ${now}, ${false})`,
    );

    const [txResult] = await Promise.all([failingTx, standaloneWrite]);
    expect(txResult).toBe('forced rollback');

    expect(await harness.repo.findUserById('tx-u')).toBeUndefined();
    expect(await harness.repo.findUserById('solo-u')).toBeDefined();
  });

  it('applies 0027_hot_indexes migration on the database', async () => {
    harness = await createHarness();
    const expectedIndexes = [
      'idx_artifacts_folder',
      'idx_artifacts_retention',
      'idx_artifacts_purge',
      'idx_artifacts_public',
      'idx_artifacts_template',
      'idx_grants_status_expires',
      'idx_magic_links_artifact_created',
      'idx_pending_actions_expiry',
      'idx_audit_log_actor',
    ];
    const rows =
      harness.db.dialect === 'sqlite'
        ? await harness.db.all<{ name: string }>(sql`SELECT name FROM sqlite_master WHERE type = 'index'`)
        : await harness.db.all<{ name: string }>(sql`SELECT indexname AS name FROM pg_indexes`);
    const names = new Set(rows.map((row) => row.name));
    for (const idx of expectedIndexes) {
      expect(names.has(idx), `missing index ${idx}`).toBe(true);
    }
  });

  it('SharingService.invite preserves active grants on role updates and blocks group shares with non-clean assets', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'share-fix-owner@example.com');
    const collab = await signIn(harness, 'share-fix-collab@example.com');
    const artifact = await createArtifact(harness, owner, { title: 'Active Grant Doc' });

    // Create an active grant for collab.
    await grant(harness, artifact.id, collab.email, 'viewer');

    const events: BrokerEvent[] = [];
    const sub = harness.curio.deps.broker.subscribe({
      artifactId: artifact.id,
      userId: collab.userId,
      publicLink: false,
      deliver: (e) => events.push(e),
    });

    // Update role from viewer -> editor; grant must remain active and acceptedAt preserved.
    const updated = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/share`, {
      method: 'POST',
      body: { emails: [collab.email], role: 'editor' },
    });
    expect(updated.status, JSON.stringify(updated.body)).toBe(200);
    expect((updated.body as { results: { status: string }[] }).results[0]?.status).toBe('updated');

    const stored = await harness.repo.findGrant(artifact.id, collab.email);
    expect(stored?.status).toBe('active');
    expect(stored?.acceptedAt).not.toBeNull();
    expect(stored?.role).toBe('editor');
    expect(events).toContainEqual({ type: 'access_changed', role: 'editor' });

    // Collab still has immediate HTTP read+edit access without re-accepting a magic link.
    const editRes = await webRequest(harness, collab, `/api/v1/artifacts/${artifact.slug}`, {
      method: 'PUT',
      body: { parent_version: 1, content: '# Updated by active collaborator\n' },
    });
    expect(editRes.status, JSON.stringify(editRes.body)).toBe(200);
    sub.unsubscribe();

    // Group share must be blocked when artifact has non-clean assets.
    const groupId = crypto.randomUUID();
    await harness.repo.insertGroup({
      id: groupId,
      name: 'sec-team',
      externalId: null,
      source: 'local',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
    await harness.repo.insertAsset({
      id: crypto.randomUUID(),
      artifactId: artifact.id,
      sha256: 'deadbeef'.repeat(8),
      mime: 'image/png',
      bytes: 128,
      filename: 'pending.png',
      scanState: 'pending',
      createdBy: owner.userId,
      createdAt: Date.now(),
    });

    const groupShare = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/share`, {
      method: 'POST',
      body: { emails: [], groups: ['sec-team'], role: 'viewer' },
    });
    expect(groupShare.status, JSON.stringify(groupShare.body)).toBe(200);
    expect((groupShare.body as { results: unknown[] }).results).toEqual([
      { email: 'sec-team', principal_kind: 'group', status: 'blocked', reason: 'assets_not_scanned' },
    ]);
    expect(await harness.repo.findGrant(artifact.id, groupId, 'group')).toBeUndefined();
  });

  it('Broker fans out accessChanged and revokeAccess across pods via user_access envelope and buffers during reconnect', async () => {
    const hub = new InMemoryBusHub();
    const podA = new Broker();
    const podB = new Broker();
    await podA.attachBus(hub.createBus(), silentLogger);
    await podB.attachBus(hub.createBus(), silentLogger);

    const eventsB1: BrokerEvent[] = [];
    const eventsB2: BrokerEvent[] = [];
    podB.subscribe({ artifactId: 'art-x', userId: 'u1', publicLink: false, deliver: (e) => eventsB1.push(e) });
    podB.subscribe({ artifactId: 'art-x', userId: 'u2', publicLink: false, deliver: (e) => eventsB2.push(e) });

    podA.accessChanged('u1', 'art-x', 'viewer');
    await new Promise((r) => setTimeout(r, 15));
    expect(eventsB1).toEqual([{ type: 'access_changed', role: 'viewer' }]);
    expect(eventsB2).toEqual([]);

    podA.revokeAccess('u1', 'art-x');
    await new Promise((r) => setTimeout(r, 15));
    expect(eventsB1).toEqual([
      { type: 'access_changed', role: 'viewer' },
      { type: 'access_revoked' },
    ]);
    expect(podB.count('art-x')).toBe(1);
    expect(eventsB2).toEqual([]);

    await podA.close();
    await podB.close();

    // PostgresBrokerBus buffers notifications during reconnect when using custom PgListenClient.
    const clients: FakePgClient[] = [];
    const pgBroker = new Broker();
    await pgBroker.attachPostgresBus('postgres://fake:fake@localhost/db', silentLogger, {
      reconnectBaseDelayMs: 15,
      clientFactory: () => {
        const c = new FakePgClient();
        clients.push(c);
        return c;
      },
    });
    clients[0]?.emitError(new Error('socket reset'));
    pgBroker.revokeAccess('u1', 'art-reconnect');
    await new Promise((r) => setTimeout(r, 50));
    expect(clients).toHaveLength(2);
    expect(clients[1]?.queries.some((q) => q.text === 'SELECT pg_notify($1, $2)' && q.values?.[0] === BROKER_CHANNEL)).toBe(true);
    await pgBroker.close();
  });

  it('CollabService evicts empty rooms after grace timer and syncs remote pod updates & versions', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'collab-evict@example.com');
    const artifactRow = await createArtifact(harness, owner, { title: 'Evict Doc', content: '# Initial\n' });
    const artifact = (await harness.repo.findArtifactById(artifactRow.id))!;

    const hub = new InMemoryBusHub();
    const brokerA = new Broker();
    const brokerB = new Broker();
    await brokerA.attachBus(hub.createBus(), silentLogger);
    await brokerB.attachBus(hub.createBus(), silentLogger);

    const policy = new PolicyService(harness.repo, harness.config, {
      email: new EmailService(harness.config, silentLogger),
      logger: silentLogger,
      baseUrl: harness.config.baseUrl,
    });
    const collabA = new CollabService({
      repo: harness.repo,
      policy,
      broker: brokerA,
      logger: silentLogger,
      config: harness.config,
      roomEvictMs: 40,
    });
    const collabB = new CollabService({
      repo: harness.repo,
      policy,
      broker: brokerB,
      logger: silentLogger,
      config: harness.config,
      roomEvictMs: 40,
    });

    const framesB: Uint8Array[] = [];
    const mockSocket = (out: Uint8Array[]): CollabSocket => ({
      isOpen: true,
      send: (data) => {
        if (data instanceof Uint8Array) out.push(data);
      },
      close: () => undefined,
    });

    const actor: Actor = {
      kind: 'human',
      userId: owner.userId,
      email: owner.email,
      user: null,
      scopes: [],
      artifactScope: null,
      tokenId: null,
      tokenName: null,
      sessionId: 'sess-1',
      clientSessionId: null,
      clientName: 'web',
      via: 'web',
      authSource: 'session',
      ip: null,
      userAgent: null,
    };

    const connB = await collabB.connect({
      artifact,
      actor,
      role: 'owner',
      socket: mockSocket(framesB),
      reauthorize: async () => 'owner',
    });
    expect(collabB.roomFor(artifact.id)).toEqual({ participants: 1 });

    // Cross-pod version_updated on podA updates the active room on podB.
    await harness.repo.commitVersion(artifact.id, 1, {
      id: crypto.randomUUID(),
      artifactId: artifact.id,
      version: 2,
      title: artifact.title,
      type: artifact.type,
      language: null,
      content: '# Remote Pod Update\n',
      files: null,
      compiledJs: null,
      contentSha256: 'abc',
      byteSize: 20,
      capabilities: [],
      changeNote: 'v2',
      createdBy: owner.userId,
      createdVia: 'agent',
      sessionId: null,
      createdAt: Date.now(),
    });
    brokerA.publish(artifact.id, {
      type: 'version_updated',
      version: 2,
      updated_at: Date.now(),
      author_via: 'agent',
    });
    await new Promise((r) => setTimeout(r, 40));
    expect(await collabB.currentContent(artifact)).toContain('Remote Pod Update');

    // Disconnecting the last client flushes and evicts the room after roomEvictMs.
    collabB.handleClose(connB);
    await new Promise((r) => setTimeout(r, 80));
    expect(collabB.roomFor(artifact.id)).toBeNull();

    // Persisted collab_state still contains the synced update on reload.
    const blob = await harness.repo.getCollabState(artifact.id);
    expect(blob).toBeDefined();
    const checkDoc = new Y.Doc();
    Y.applyUpdate(checkDoc, blob!);
    expect(fragmentToMarkdown(checkDoc.getXmlFragment('default'))).toContain('Remote Pod Update');
    checkDoc.destroy();

    await collabA.close();
    await collabB.close();
    await brokerA.close();
    await brokerB.close();
  });

  it('Repo.listVersionMetadata omits payloads and Repo.listArtifacts surfaces co_owner rank', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'coowner-owner@example.com');
    const coOwner = await signIn(harness, 'coowner-user@example.com');
    const artifact = await createArtifact(harness, owner, {
      title: 'Co-owned doc',
      content: '# Secret body should not load in metadata\n',
    });
    await grant(harness, artifact.id, coOwner.email, 'co_owner');

    const meta = await harness.repo.listVersionMetadata(artifact.id);
    expect(meta).toHaveLength(1);
    const metaRaw = meta[0] as Record<string, unknown>;
    expect(metaRaw.content).toBeNull();
    expect(metaRaw.files).toBeNull();
    expect(metaRaw.compiledJs).toBeNull();
    expect(meta[0]?.title).toBe('Co-owned doc');

    const sharedList = await webRequest(harness, coOwner, '/api/v1/artifacts?scope=shared');
    expect(sharedList.status).toBe(200);
    const items = (sharedList.body as { artifacts: { slug: string; role: string }[] }).artifacts;
    expect(items.find((a) => a.slug === artifact.slug)?.role).toBe('co_owner');

    // Search query still joins artifact_versions and matches body content.
    const searched = await webRequest(harness, owner, '/api/v1/artifacts?scope=mine&query=Secret+body');
    expect(searched.status).toBe(200);
    expect((searched.body as { artifacts: { slug: string }[] }).artifacts.map((a) => a.slug)).toContain(
      artifact.slug,
    );
  });

  it('verifyAuditChain paginates cleanly via listAuditAfterId across multiple batches', async () => {
    harness = await createHarness();
    for (let i = 0; i < 7; i += 1) {
      await recordAudit(harness.repo, { ts: 1000 + i, actorType: 'system', action: `page.step.${i}` });
    }
    const okResult = await verifyAuditChain(harness.repo, 2);
    expect(okResult).toMatchObject({ ok: true, rows: 7, firstBadId: null });

    const chain = await harness.repo.listAuditChain();
    if (harness.db.dialect === 'sqlite') {
      await harness.db.exec('DROP TRIGGER IF EXISTS audit_log_no_update');
    } else {
      await harness.db.exec('DROP TRIGGER IF EXISTS audit_log_no_update ON audit_log');
    }
    await harness.db.run(sql`UPDATE audit_log SET action = 'tampered' WHERE id = ${chain[3]!.id}`);

    const badResult = await verifyAuditChain(harness.repo, 2);
    expect(badResult.ok).toBe(false);
    expect(badResult.firstBadId).toBe(chain[4]!.id);
    expect(badResult.rows).toBe(7);
  });

  it('RetentionService claims soft-deletes/purges atomically across pods and cleans unreferenced AssetStore blobs', async () => {
    harness = await createHarness({ env: { RETENTION_DAYS: '30' } });
    const assetDir = await mkdtemp(path.join(os.tmpdir(), 'curio-ret-assets-'));
    tempDirs.push(assetDir);
    const assetStore = new LocalFsAssetStore(assetDir);
    const owner = await signIn(harness, 'ret-atom-owner@example.com');
    const old = await createArtifact(harness, owner, { title: 'Atomic Retention Doc' });

    const sharedSha = 'a'.repeat(64);
    const uniqueSha = 'b'.repeat(64);
    await assetStore.put(sharedSha, new Uint8Array([1, 2, 3]));
    await assetStore.put(uniqueSha, new Uint8Array([4, 5, 6]));
    const other = await createArtifact(harness, owner, { title: 'Other Doc' });
    await harness.repo.insertAsset({
      id: crypto.randomUUID(),
      artifactId: old.id,
      sha256: sharedSha,
      mime: 'image/png',
      bytes: 3,
      filename: 'shared.png',
      scanState: 'clean',
      createdBy: owner.userId,
      createdAt: Date.now(),
    });
    await harness.repo.insertAsset({
      id: crypto.randomUUID(),
      artifactId: old.id,
      sha256: uniqueSha,
      mime: 'image/png',
      bytes: 3,
      filename: 'unique.png',
      scanState: 'clean',
      createdBy: owner.userId,
      createdAt: Date.now(),
    });
    await harness.repo.insertAsset({
      id: crypto.randomUUID(),
      artifactId: other.id,
      sha256: sharedSha,
      mime: 'image/png',
      bytes: 3,
      filename: 'shared.png',
      scanState: 'clean',
      createdBy: owner.userId,
      createdAt: Date.now(),
    });

    const dayMs = 24 * 3600 * 1000;
    await harness.repo.query.run(
      sql`UPDATE artifacts SET updated_at = ${Date.now() - 40 * dayMs} WHERE id = ${old.id}`,
    );

    const retA = new RetentionService({
      repo: harness.repo,
      broker: harness.curio.deps.broker,
      email: harness.curio.deps.email,
      logger: silentLogger,
      baseUrl: harness.config.baseUrl,
      retentionDays: 30,
      purgeGraceDays: 7,
      assetStore,
    });
    const retB = new RetentionService({
      repo: harness.repo,
      broker: harness.curio.deps.broker,
      email: harness.curio.deps.email,
      logger: silentLogger,
      baseUrl: harness.config.baseUrl,
      retentionDays: 30,
      purgeGraceDays: 7,
      assetStore,
    });

    const [repA, repB] = await Promise.all([retA.run(), retB.run()]);
    expect(repA.soft_deleted.length + repB.soft_deleted.length).toBe(1);
    const softAudits = await harness.repo.listAudit({ artifactId: old.id, action: 'retention.soft_deleted' });
    expect(softAudits).toHaveLength(1);

    // Advance past purge_after and race purge across both pods.
    await harness.repo.query.run(sql`UPDATE artifacts SET purge_after = ${Date.now() - 1000} WHERE id = ${old.id}`);
    const [purgeA, purgeB] = await Promise.all([retA.run(), retB.run()]);
    expect(purgeA.purged.length + purgeB.purged.length).toBe(1);
    const purgeAudits = await harness.repo.listAudit({ artifactId: old.id, action: 'retention.purged' });
    expect(purgeAudits).toHaveLength(1);

    // Unique blob was deleted, shared blob referenced by `other` remains intact.
    expect(await assetStore.exists(uniqueSha)).toBe(false);
    expect(await assetStore.exists(sharedSha)).toBe(true);
  });

  it('FolderService.list/roleFor honor group folder grants and ArtifactService.list includes group/folder templates', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'grp-tpl-owner@example.com');
    const member = await signIn(harness, 'grp-tpl-member@example.com');

    const groupId = crypto.randomUUID();
    await harness.repo.insertGroup({
      id: groupId,
      name: 'platform-eng',
      externalId: null,
      source: 'local',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
    await harness.repo.addGroupMember({ groupId, userId: member.userId, addedAt: Date.now() });

    const folderRes = await webRequest(harness, owner, '/api/v1/folders', {
      method: 'POST',
      body: { name: 'Platform Runbooks' },
    });
    expect(folderRes.status).toBe(201);
    const folderId = (folderRes.body as { folder: { id: string } }).folder.id;

    const granted = await webRequest(harness, owner, `/api/v1/folders/${folderId}/grants`, {
      method: 'POST',
      body: { emails: [], groups: ['platform-eng'], role: 'editor' },
    });
    expect(granted.status).toBe(200);

    // Member sees folder via GET /folders, GET /folders/:id, and can create a subfolder.
    const listFolders = await webRequest(harness, member, '/api/v1/folders');
    expect(listFolders.status).toBe(200);
    expect((listFolders.body as { folders: { id: string; role: string }[] }).folders).toEqual([
      expect.objectContaining({ id: folderId, role: 'editor' }),
    ]);
    expect((await webRequest(harness, member, `/api/v1/folders/${folderId}`)).status).toBe(200);
    const subFolder = await webRequest(harness, member, '/api/v1/folders', {
      method: 'POST',
      body: { name: 'Sub Runbooks', parent_id: folderId },
    });
    expect(subFolder.status).toBe(201);

    // Templates shared via group grant or folder grant appear in scope=templates.
    const groupTemplate = await createArtifact(harness, owner, { title: 'Group Shared Template' });
    await webRequest(harness, owner, `/api/v1/artifacts/${groupTemplate.slug}/template`, {
      method: 'POST',
      body: { is_template: true, visibility: 'shared' },
    });
    await webRequest(harness, owner, `/api/v1/artifacts/${groupTemplate.slug}/share`, {
      method: 'POST',
      body: { emails: [], groups: ['platform-eng'], role: 'viewer' },
    });

    const folderTemplate = await createArtifact(harness, owner, { title: 'Folder Shared Template' });
    await webRequest(harness, owner, `/api/v1/artifacts/${folderTemplate.slug}/folder`, {
      method: 'PATCH',
      body: { folder_id: folderId },
    });
    await webRequest(harness, owner, `/api/v1/artifacts/${folderTemplate.slug}/template`, {
      method: 'POST',
      body: { is_template: true, visibility: 'shared' },
    });

    const tplList = await webRequest(harness, member, '/api/v1/artifacts?scope=templates');
    expect(tplList.status).toBe(200);
    const tplSlugs = (tplList.body as { artifacts: { slug: string }[] }).artifacts.map((a) => a.slug);
    expect(tplSlugs).toContain(groupTemplate.slug);
    expect(tplSlugs).toContain(folderTemplate.slug);
  });

  it('ArtifactService.restore honors agent_proposal_lock, scanSecrets, versionObserver, and update can remove storage capability', async () => {
    harness = await createHarness({ env: { CAP_STORAGE: 'true', SECRET_SCAN_MODE: 'block' } });
    const owner = await signIn(harness, 'restore-guard@example.com');
    const artifact = await createArtifact(harness, owner, {
      title: 'Guarded Doc',
      content: '# Safe v1\n',
      max_versions: 10,
    });

    // 1. Update to v2, enable proposal lock -> agent restore routes to proposal instead of overwriting.
    await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}`, {
      method: 'PUT',
      body: { parent_version: 1, content: '# Safe v2\n' },
    });
    await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/proposal-lock`, {
      method: 'POST',
      body: { agent_proposal_lock: true },
    });
    const agentToken = await mintToken(harness, owner.userId, ['curio:read', 'curio:write']);
    const agentRestore = await jsonRequest(harness.app, `/api/v1/artifacts/${artifact.slug}/restore`, {
      method: 'POST',
      headers: { authorization: `Bearer ${agentToken}` },
      body: JSON.stringify({ version: 1 }),
    });
    expect(agentRestore.status, JSON.stringify(agentRestore.body)).toBe(200);
    expect((agentRestore.body as { status: string }).status).toBe('proposal_created');
    expect((await harness.repo.findArtifactById(artifact.id))?.currentVersion).toBe(2);

    // 2. Disable proposal lock -> human restore triggers versionObserver (collab room sync).
    await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/proposal-lock`, {
      method: 'POST',
      body: { agent_proposal_lock: false },
    });
    const observed: Array<string | null> = [];
    harness.curio.deps.artifacts.setVersionObserver(async (_art, ver) => {
      observed.push(ver.content);
    });
    const humanRestore = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/restore`, {
      method: 'POST',
      body: { version: 1 },
    });
    expect(humanRestore.status, JSON.stringify(humanRestore.body)).toBe(200);
    expect(observed).toEqual(['# Safe v1\n']);

    // 3. scanSecrets runs on restore: a historical version containing a secret cannot be restored under block mode.
    await harness.repo.commitVersion(artifact.id, 3, {
      id: crypto.randomUUID(),
      artifactId: artifact.id,
      version: 4,
      title: 'Guarded Doc',
      type: 'text/markdown',
      language: null,
      content: 'AKIAIOSFODNN7EXAMPLE',
      files: null,
      compiledJs: null,
      contentSha256: 'leaksha',
      byteSize: 20,
      capabilities: [],
      changeNote: 'seeded leak',
      createdBy: owner.userId,
      createdVia: 'web',
      sessionId: null,
      createdAt: Date.now(),
    });
    await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}`, {
      method: 'PUT',
      body: { parent_version: 4, content: '# Clean v5\n' },
    });
    const secretRestore = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/restore`, {
      method: 'POST',
      body: { version: 4 },
    });
    expect(secretRestore.status).toBe(422);
    expect((secretRestore.body as { error: string }).error).toBe('secret_detected');

    // 4. Author can remove the 'storage' capability on an artifact that had storage_mode set.
    const storageRes = await webRequest(harness, owner, '/api/v1/artifacts', {
      method: 'POST',
      body: {
        title: 'Storage Removable',
        type: 'text/html',
        content: '<!doctype html><html><body>hi</body></html>',
        capabilities: ['storage'],
        storage_mode: 'shared',
      },
    });
    expect(storageRes.status).toBe(201);
    const storageSlug = (storageRes.body as { slug: string }).slug;
    const removedStorage = await webRequest(harness, owner, `/api/v1/artifacts/${storageSlug}`, {
      method: 'PUT',
      body: { parent_version: 1, capabilities: [] },
    });
    expect(removedStorage.status, JSON.stringify(removedStorage.body)).toBe(200);
    const updatedRow = await harness.repo.findArtifactBySlug(storageSlug);
    expect(updatedRow?.capabilities).toEqual([]);
    expect(updatedRow?.storageMode).toBeNull();
  });

  it('RefreshService enforces connectors declaration on configure and minimum 60s claim lease, and AgentRegistry.listForUser avoids DELETE writes', async () => {
    harness = await createHarness({ env: { CAP_CONNECTORS: 'true', CAP_STORAGE: 'true', REFRESH_MIN_INTERVAL_SECONDS: '10' } });
    const owner = await signIn(harness, 'refresh-fix@example.com');
    const plain = await createArtifact(harness, owner, { title: 'No Connectors', type: 'text/html', content: '<p>x</p>' });

    const missingCap = await webRequest(harness, owner, `/api/v1/artifacts/${plain.slug}/refresh`, {
      method: 'PUT',
      body: {
        connector_tool: 'metrics/read_metric',
        target_kind: 'bundle_file',
        target_key: 'data.json',
        interval_seconds: 15,
        enabled: true,
      },
    });
    expect(missingCap.status).toBe(400);
    expect(String((missingCap.body as { message: string }).message)).toContain('connectors');

    // Short interval schedule (< 60s) receives a minimum 60s claim lease.
    await harness.repo.insertConnector({
      id: crypto.randomUUID(),
      name: 'metrics',
      url: 'https://mcp.example.com/mcp',
      authKind: 'none',
      authSecretRef: null,
      allowedTools: ['read_metric'],
      enabled: true,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
    const withConn = await webRequest(harness, owner, '/api/v1/artifacts', {
      method: 'POST',
      body: {
        title: 'Short Lease',
        type: 'text/html',
        content: '<p>dash</p>',
        capabilities: ['connectors', 'storage'],
        connector_tools: ['metrics/read_metric'],
        storage_mode: 'shared',
      },
    });
    expect(withConn.status, JSON.stringify(withConn.body)).toBe(201);
    const withConnArt = await harness.repo.findArtifactBySlug((withConn.body as { slug: string }).slug);
    const now = Date.now();
    await harness.repo.upsertRefreshSchedule({
      artifactId: withConnArt!.id,
      connectorTool: 'metrics/read_metric',
      args: {},
      targetKind: 'storage_key',
      targetKey: 'latest',
      intervalSeconds: 15,
      enabled: true,
      lastRunAt: null,
      lastStatus: null,
      lastError: null,
      nextRunAt: now - 1000,
      consecutiveFailures: 0,
      createdBy: owner.userId,
      updatedAt: now - 1000,
    });
    const claimed = await harness.repo.claimDueRefreshSchedules(now, 10);
    expect(claimed).toHaveLength(1);
    expect(claimed[0]?.nextRunAt).toBe(now + 60_000);

    // AgentRegistry.listForUser never runs DELETE pruneConnectedAgents.
    const pruneSpy = vi.spyOn(harness.repo, 'pruneConnectedAgents');
    const registry = new AgentRegistry(harness.repo);
    const agentActor: Actor = {
      kind: 'agent',
      userId: owner.userId,
      email: owner.email,
      user: null,
      scopes: ['curio:read'],
      artifactScope: null,
      tokenId: 't1',
      tokenName: 'tok',
      sessionId: null,
      clientSessionId: null,
      clientName: 'pi',
      via: 'agent',
      authSource: 'token',
      ip: null,
      userAgent: null,
    };
    const t0 = 1_750_000_000_000;
    await registry.heartbeat(agentActor, { name: 'bot-a', instance_id: 'i1' }, t0);
    pruneSpy.mockClear();
    expect(await registry.listForUser(owner.userId, t0 + 1000)).toHaveLength(1);
    expect(await registry.listForUser(owner.userId, t0 + 24 * 3600 * 1000 + 1)).toEqual([]);
    expect(pruneSpy).not.toHaveBeenCalled();
  });
});
