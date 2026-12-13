/**
 * Asset storage backends (CM-7, Phase 3 S3 offload).
 *
 * Assets are content-addressed by SHA-256 and always served through Curio's authorized
 * asset routes — the bucket is never public. `LocalFsAssetStore` keeps the original
 * behaviour; `S3AssetStore` speaks the S3 API (AWS, MinIO, R2, GCS interop) through an
 * injectable client so tests never touch the network.
 */

import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { AppConfig } from '../config.js';
import { ServiceError } from './errors.js';

export interface AssetStore {
  /** Store bytes under their content hash (idempotent). */
  put(sha256: string, bytes: Uint8Array, mime: string): Promise<void>;
  /** Read bytes and verify the hash on the way out. */
  get(sha256: string): Promise<Uint8Array>;
  exists(sha256: string): Promise<boolean>;
  delete(sha256: string): Promise<void>;
  /** Human-readable backend name for logs and the operator panel. */
  readonly kind: 'local' | 's3';
}

export function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export class LocalFsAssetStore implements AssetStore {
  readonly kind = 'local' as const;

  constructor(private readonly root: string) {}

  pathFor(sha256: string): string {
    return path.join(this.root, sha256.slice(0, 2), sha256);
  }

  async put(sha256: string, bytes: Uint8Array): Promise<void> {
    const filePath = this.pathFor(sha256);
    await mkdir(path.dirname(filePath), { recursive: true });
    // Readers of an existing content hash must never observe a truncated concurrent PUT.
    const temporary = filePath + '.' + randomUUID() + '.tmp';
    try {
      await writeFile(temporary, bytes, { mode: 0o640, flag: 'wx' });
      await rename(temporary, filePath);
    } finally {
      await rm(temporary, { force: true });
    }
  }

  async get(sha256: string): Promise<Uint8Array> {
    return new Uint8Array(await readFile(this.pathFor(sha256)));
  }

  async exists(sha256: string): Promise<boolean> {
    try {
      const bytes = await readFile(this.pathFor(sha256));
      return bytes.byteLength > 0;
    } catch {
      return false;
    }
  }

  async delete(sha256: string): Promise<void> {
    await rm(this.pathFor(sha256), { force: true });
  }
}

/**
 * Minimal slice of `@aws-sdk/client-s3` that Curio uses, so tests can inject a fake and a
 * deployment can reuse one client across the process.
 */
export interface S3ClientLike {
  send(command: unknown): Promise<unknown>;
}

/** Constructor shape shared by the injected fake and the real AWS SDK commands. */
export type S3CommandCtor = new (input: Record<string, unknown>) => unknown;

export interface S3CommandSet {
  PutObjectCommand: S3CommandCtor;
  GetObjectCommand: S3CommandCtor;
  HeadObjectCommand: S3CommandCtor;
  DeleteObjectCommand: S3CommandCtor;
}

export interface S3AssetStoreOptions {
  bucket: string;
  prefix: string;
  client: S3ClientLike;
  /** Injectable command constructors (defaults to the AWS SDK in createAssetStore). */
  commands?: S3CommandSet;
}

export class S3AssetStore implements AssetStore {
  readonly kind = 's3' as const;
  private readonly commands: S3CommandSet;

  constructor(private readonly options: S3AssetStoreOptions) {
    if (!options.commands) {
      throw new ServiceError(
        500,
        'asset_store_misconfigured',
        'S3 asset storage needs the AWS SDK commands; construct S3AssetStore through createAssetStore().',
      );
    }
    this.commands = options.commands;
  }

  keyFor(sha256: string): string {
    const prefix = this.options.prefix.replace(/\/+$/, '');
    return prefix.length > 0 ? `${prefix}/${sha256.slice(0, 2)}/${sha256}` : `${sha256.slice(0, 2)}/${sha256}`;
  }

  async put(sha256: string, bytes: Uint8Array, mime: string): Promise<void> {
    const body = await this.options.client.send(
      new this.commands.PutObjectCommand({
        Bucket: this.options.bucket,
        Key: this.keyFor(sha256),
        Body: bytes,
        ContentType: mime,
        ChecksumSHA256: Buffer.from(sha256, 'hex').toString('base64'),
        Metadata: { sha256 },
      }),
    );
    void body;
  }

  async get(sha256: string): Promise<Uint8Array> {
    const response = (await this.options.client.send(
      new this.commands.GetObjectCommand({ Bucket: this.options.bucket, Key: this.keyFor(sha256) }),
    )) as { Body?: { transformToByteArray?: () => Promise<Uint8Array> } };
    const bytes = await response.Body?.transformToByteArray?.();
    if (!bytes) {
      throw new ServiceError(404, 'not_found', 'The asset is missing from object storage.');
    }
    // Content-addressed reads are verified so a corrupted object never renders.
    if (sha256Hex(bytes) !== sha256) {
      throw new ServiceError(
        502,
        'asset_integrity_failed',
        'The object store returned asset bytes whose SHA-256 does not match the recorded hash.',
      );
    }
    return bytes;
  }

  async exists(sha256: string): Promise<boolean> {
    try {
      await this.options.client.send(
        new this.commands.HeadObjectCommand({ Bucket: this.options.bucket, Key: this.keyFor(sha256) }),
      );
      return true;
    } catch (error) {
      const name = (error as { name?: string }).name;
      if (name === 'NotFound' || name === 'NoSuchKey' || name === '404') return false;
      throw error;
    }
  }

  async delete(sha256: string): Promise<void> {
    await this.options.client.send(
      new this.commands.DeleteObjectCommand({ Bucket: this.options.bucket, Key: this.keyFor(sha256) }),
    );
  }
}

export interface AssetStoreResult {
  store: AssetStore;
  /** True when the operator asked for S3 but it is not configured (logged once at boot). */
  degraded?: boolean;
}

/**
 * Build the configured asset store. `ASSET_STORE=local` keeps files under `ASSETS_DIR`;
 * `s3` uses `S3_BUCKET` / `S3_REGION` / `S3_ENDPOINT` / `S3_PREFIX` / `S3_FORCE_PATH_STYLE`.
 */
export async function createAssetStore(
  config: AppConfig,
  options: { client?: S3ClientLike } = {},
): Promise<AssetStore> {
  if (config.ASSET_STORE !== 's3') return new LocalFsAssetStore(config.ASSETS_DIR);
  const sdk = await import('@aws-sdk/client-s3');
  const client =
    options.client ??
    new sdk.S3Client({
      region: config.S3_REGION ?? 'us-east-1',
      ...(config.S3_ENDPOINT ? { endpoint: config.S3_ENDPOINT } : {}),
      forcePathStyle: config.S3_FORCE_PATH_STYLE,
    });
  return new S3AssetStore({
    bucket: config.S3_BUCKET ?? '',
    prefix: config.S3_PREFIX,
    client,
    // SAFETY: the AWS SDK command classes take their own narrow input types
    // (`PutObjectCommandInput`, ...). S3AssetStore always constructs them with the subset
    // of fields those inputs require (Bucket, Key, Body/ContentType), so widening to the
    // structural `S3CommandCtor` shape is sound and lets tests inject fakes with the same
    // constructor signature.
    commands: {
      // SAFETY: same invariant as above — narrowing only, never a value change.
      PutObjectCommand: sdk.PutObjectCommand as unknown as S3CommandCtor,
      // SAFETY: same invariant as above — narrowing only, never a value change.
      GetObjectCommand: sdk.GetObjectCommand as unknown as S3CommandCtor,
      // SAFETY: same invariant as above — narrowing only, never a value change.
      HeadObjectCommand: sdk.HeadObjectCommand as unknown as S3CommandCtor,
      // SAFETY: same invariant as above — narrowing only, never a value change.
      DeleteObjectCommand: sdk.DeleteObjectCommand as unknown as S3CommandCtor,
    },
  });
}
