/**
 * Per-artifact stateful KV storage (ST-1..ST-6).
 *
 * Namespaces: `shared` is one dataset for every grant holder (`owner_id = ''`), `personal`
 * is keyed by the signed-in user id so it survives email alias changes. Authorization is
 * role ∩ capability ∩ operator policy; anonymous public-link visitors are always refused
 * with `sign_in_required`, and no API surface ever accepts an `artifact_id` from the sandbox.
 */

import type { Action, Role } from '@curio/shared';
import type { Actor } from '../context.js';
import type { Artifact, StorageNamespace, StorageRecord } from '../db/types.js';
import type { Repo } from '../db/repo.js';
import type { Logger } from '../logger.js';
import { recordAudit } from './audit.js';
import { ServiceError, accessDenied, capabilityBlocked, invalidRequest } from './errors.js';
import type { PolicyService } from './policy.js';
import { assertCan, resolveAccess, type Access } from './sharing.js';

/** ST-2 limits. */
export const STORAGE_DEFAULT_MAX_VALUE_BYTES = 256 * 1024;
export const STORAGE_MIN_VALUE_BYTES = 1024;
export const STORAGE_MAX_VALUE_BYTES_CEILING = 1_048_576;
export const STORAGE_MAX_VALUE_BYTES = STORAGE_DEFAULT_MAX_VALUE_BYTES;
export const STORAGE_MAX_KEYS = 10_000;
export const STORAGE_MAX_KEY_LENGTH = 256;
export const STORAGE_LIST_LIMIT = 100;

export interface StorageServiceDeps {
  repo: Repo;
  policy: PolicyService;
  logger: Logger;
}

/** JSON value storable in a KV record. */
export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

export interface StorageEntryView {
  key: string;
  value: JsonValue;
  byte_size: number;
  updated_at: number;
}

export interface StorageListResult {
  namespace: StorageNamespace;
  records: StorageEntryView[];
  usage: { keys: number; bytes: number; max_bytes: number };
}

export interface StorageScope {
  access: Access;
  artifact: Artifact;
  namespace: StorageNamespace;
  ownerId: string;
}

/** Actions: reads need storage_read, writes depend on the namespace (ST-4). */
function actionFor(namespace: StorageNamespace, kind: 'read' | 'write'): Action {
  if (kind === 'read') return 'storage_read';
  return namespace === 'shared' ? 'storage_write_shared' : 'storage_write_personal';
}

export function storageKeyValid(key: string): boolean {
  if (typeof key !== 'string' || key.length === 0 || key.length > STORAGE_MAX_KEY_LENGTH) return false;
  if (key.includes('/') || key.includes('\0')) return false;
  // eslint-disable-next-line no-control-regex
  return !/[\u0000-\u001f\u007f]/.test(key);
}

/** Reject a malformed key, naming the limit and the observed length (AI-7). */
function assertStorageKey(key: string): void {
  if (storageKeyValid(key)) return;
  const observed = key.length === 0 ? '0 characters' : `${key.length} characters (limit ${STORAGE_MAX_KEY_LENGTH})`;
  if (key.length > STORAGE_MAX_KEY_LENGTH) {
    throw invalidRequest(
      `Storage key is ${key.length} characters; the limit is ${STORAGE_MAX_KEY_LENGTH} characters. ` +
        'Shorten the key and try again.',
    );
  }
  throw invalidRequest(
    `Storage keys must be 1-${STORAGE_MAX_KEY_LENGTH} characters without "/" or control characters; received ${observed}.`,
  );
}

function decodeValue(json: string): JsonValue {
  try {
    return JSON.parse(json) as JsonValue;
  } catch {
    return null;
  }
}

function view(record: StorageRecord): StorageEntryView {
  return {
    key: record.key,
    value: decodeValue(record.valueJson),
    byte_size: record.byteSize,
    updated_at: record.updatedAt,
  };
}

export class StorageService {
  constructor(private readonly deps: StorageServiceDeps) {}

  /**
   * Resolve the artifact, namespace, owner, and role for one storage call. Everyone who
   * touches storage must be signed in: the sandbox never sees `artifact_id`, and public
   * visitors get a sign-in notice instead of a namespace (ST-3, ST-4).
   */
  private async scope(actor: Actor, slug: string, kind: 'read' | 'write'): Promise<StorageScope> {
    const policy = await this.deps.policy.get();
    const access = await resolveAccess(this.deps.repo, actor, slug, { policy });
    if (access.anonymous || !actor.userId) {
      throw new ServiceError(
        403,
        'sign_in_required',
        'Sign in to use this artifact’s storage. Public-link visitors never get storage access.',
      );
    }
    const artifact = access.artifact;
    if (!artifact.capabilities.includes('storage')) {
      // ST-2: storage is opt-in per artifact, so a read/write is not an attempt to enable the
      // capability. Name the missing declaration and how to add it (AI-7).
      throw new ServiceError(
        422,
        'capability_blocked',
        'This artifact does not declare the storage capability. Add "storage" to the artifact capabilities (curio_update with capabilities) and try again.',
        { capability: 'storage' },
      );
    }
    if (!policy.CAP_STORAGE) {
      throw capabilityBlocked('storage', 'CAP_STORAGE is disabled by operator policy.');
    }
    const namespace: StorageNamespace = artifact.storageMode ?? 'shared';
    assertCan(access, actionFor(namespace, kind), policy);
    return { access, artifact, namespace, ownerId: namespace === 'shared' ? '' : actor.userId };
  }

  async usage(actor: Actor, slug: string): Promise<{ namespace: StorageNamespace; usage: StorageListResult['usage'] }> {
    const scope = await this.scope(actor, slug, 'read');
    const policy = await this.deps.policy.get();
    const usage = await this.deps.repo.storageUsage(scope.artifact.id, scope.namespace, scope.ownerId);
    return {
      namespace: scope.namespace,
      usage: { ...usage, max_bytes: policy.MAX_STORAGE_BYTES },
    };
  }

  async get(actor: Actor, slug: string, key: string): Promise<StorageEntryView> {
    assertStorageKey(key);
    const scope = await this.scope(actor, slug, 'read');
    const record = await this.deps.repo.readStorage(scope.artifact.id, scope.namespace, scope.ownerId, key);
    if (!record) {
      throw new ServiceError(404, 'not_found', `No storage record named "${key}" in the ${scope.namespace} namespace.`);
    }
    return view(record);
  }

  async list(
    actor: Actor,
    slug: string,
    options: { prefix?: string | undefined; limit?: number } = {},
  ): Promise<StorageListResult> {
    const scope = await this.scope(actor, slug, 'read');
    const policy = await this.deps.policy.get();
    const limit = Math.min(Math.max(options.limit ?? STORAGE_LIST_LIMIT, 1), 1000);
    const records = await this.deps.repo.listStorage(scope.artifact.id, scope.namespace, scope.ownerId, {
      prefix: options.prefix,
      limit,
    });
    const usage = await this.deps.repo.storageUsage(scope.artifact.id, scope.namespace, scope.ownerId);
    return {
      namespace: scope.namespace,
      records: records.map(view),
      usage: { ...usage, max_bytes: policy.MAX_STORAGE_BYTES },
    };
  }

  /** Last-write-wins with an optional `if_updated_at` precondition (ST-5). */
  async set(
    actor: Actor,
    slug: string,
    key: string,
    value: unknown,
    options: { ifUpdatedAt?: number | null } = {},
  ): Promise<StorageEntryView> {
    assertStorageKey(key);
    if (value === undefined) throw invalidRequest('Provide a JSON value to store.');
    let valueJson: string;
    try {
      valueJson = JSON.stringify(value);
    } catch {
      throw invalidRequest('The value must be JSON-serializable.');
    }
    const byteSize = Buffer.byteLength(valueJson, 'utf8');
    const scope = await this.scope(actor, slug, 'write');
    const policy = await this.deps.policy.get();
    const maxValueBytes = Math.min(
      Math.max(policy.MAX_STORAGE_VALUE_BYTES ?? STORAGE_DEFAULT_MAX_VALUE_BYTES, STORAGE_MIN_VALUE_BYTES),
      STORAGE_MAX_VALUE_BYTES_CEILING,
    );
    if (byteSize > maxValueBytes) {
      throw new ServiceError(
        413,
        'storage_quota_exceeded',
        `Storage value is ${byteSize} bytes, exceeding the configured ${maxValueBytes} byte per-value limit (MAX_STORAGE_VALUE_BYTES).`,
        { limit: maxValueBytes, observed: byteSize, scope: 'value' },
      );
    }
    const now = Date.now();
    const result = await this.deps.repo.writeStorage(
      {
        artifactId: scope.artifact.id,
        namespace: scope.namespace,
        ownerId: scope.ownerId,
        key,
        valueJson,
        byteSize,
        updatedAt: now,
      },
      {
        ...(options.ifUpdatedAt === undefined ? {} : { ifUpdatedAt: options.ifUpdatedAt }),
        maxKeys: STORAGE_MAX_KEYS,
        maxBytes: policy.MAX_STORAGE_BYTES,
      },
    );
    if (!result.ok) {
      if (result.reason === 'conflict') {
        throw new ServiceError(
          409,
          'storage_conflict',
          `Storage key "${key}" changed since you read it. Re-read it or retry without if_updated_at.`,
          {
            key,
            current_updated_at: result.current?.updatedAt ?? null,
            ...(result.current ? { current: view(result.current) } : {}),
          },
        );
      }
      if (result.reason === 'limit_keys') {
        throw new ServiceError(
          413,
          'storage_quota_exceeded',
          `The ${scope.namespace} namespace already has ${result.usage.keys} keys, which is the limit of ${result.limit}. Delete a key before adding another.`,
          { limit: result.limit, observed: result.usage.keys, scope: 'keys' },
        );
      }
      throw new ServiceError(
        413,
        'storage_quota_exceeded',
        `The ${scope.namespace} namespace would use ${result.usage.bytes} bytes, exceeding the configured limit of ${result.limit} bytes (MAX_STORAGE_BYTES).`,
        { limit: result.limit, observed: result.usage.bytes, scope: 'bytes' },
      );
    }

    // Audit metadata only: the stored value is user data and never enters the log (AD-3).
    await recordAudit(this.deps.repo, {
      ts: now,
      actorType: actor.via === 'agent' ? 'agent' : 'human',
      actorId: actor.userId,
      action: result.created ? 'storage.created' : 'storage.updated',
      artifactId: scope.artifact.id,
      ip: actor.ip,
      userAgent: actor.userAgent,
      sessionId: actor.sessionId,
      details: { slug, namespace: scope.namespace, key, bytes: byteSize, client: actor.clientName },
    });

    return view(result.record);
  }

  async remove(actor: Actor, slug: string, key: string): Promise<{ key: string; deleted: boolean }> {
    assertStorageKey(key);
    const scope = await this.scope(actor, slug, 'write');
    const deleted = await this.deps.repo.deleteStorage(scope.artifact.id, scope.namespace, scope.ownerId, key);
    if (deleted) {
      await recordAudit(this.deps.repo, {
        ts: Date.now(),
        actorType: actor.via === 'agent' ? 'agent' : 'human',
        actorId: actor.userId,
        action: 'storage.deleted',
        artifactId: scope.artifact.id,
        ip: actor.ip,
        sessionId: actor.sessionId,
        details: { slug, namespace: scope.namespace, key, client: actor.clientName },
      });
    }
    return { key, deleted };
  }

  /** `clear` wipes the caller's namespace: shared needs the owner, personal is your own (ST-4). */
  async clear(actor: Actor, slug: string): Promise<{ cleared: number; namespace: StorageNamespace }> {
    const scope = await this.scope(actor, slug, 'write');
    if (scope.namespace === 'shared') {
      const policy = await this.deps.policy.get();
      assertCan(scope.access, 'manage_capabilities', policy);
    }
    const cleared = await this.deps.repo.clearStorage(scope.artifact.id, scope.namespace, scope.ownerId);
    await recordAudit(this.deps.repo, {
      ts: Date.now(),
      actorType: actor.via === 'agent' ? 'agent' : 'human',
      actorId: actor.userId,
      action: 'storage.cleared',
      artifactId: scope.artifact.id,
      ip: actor.ip,
      sessionId: actor.sessionId,
      details: { slug, namespace: scope.namespace, keys: cleared, client: actor.clientName },
    });
    return { cleared, namespace: scope.namespace };
  }

  /** Role that would be required to read/write this artifact's storage (used by the bridge). */
  async describe(actor: Actor, slug: string): Promise<{ namespace: StorageNamespace; role: Role | null }> {
    const policy = await this.deps.policy.get();
    const access = await resolveAccess(this.deps.repo, actor, slug, { policy });
    if (!actor.userId) throw accessDenied();
    return { namespace: access.artifact.storageMode ?? 'shared', role: access.role };
  }
}
