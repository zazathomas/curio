/**
 * Human CLI portable archives (Phase 4): `curio export` and `curio import`.
 *
 * Export downloads the exact `application/zip` bytes for one artifact from
 * `POST /api/v1/artifacts/:slug/portable`; import uploads an archive to
 * `POST /api/v1/artifacts/import` as a fresh private v1. Both directions use the stored OAuth
 * profile (with the same refresh and lock path as every other command), are bounded at 25 MiB,
 * and never print archive bytes or credentials. Downloads land in a temporary file beside the
 * destination and are only linked into place once complete, so a failed or oversized transfer
 * leaves no partial output, and an existing file is never overwritten.
 */

import { createHash, randomUUID } from 'node:crypto';
import { link, lstat, open, rm, stat, type FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { apiResponse, type ApiCredentials } from './cli-api.js';

/** Maximum portable archive size accepted in either direction. */
export const MAX_PORTABLE_BYTES = 25 * 1024 * 1024;

const ZIP_CONTENT_TYPE = 'application/zip';
const ERROR_BODY_LIMIT = 4 * 1024;
const RECEIPT_BODY_LIMIT = 16 * 1024;
// Server error bodies are never echoed: only a short machine-readable code is surfaced.
const ERROR_CODE_PATTERN = /^[a-z0-9_.-]{1,64}$/i;

export interface PortableExportOptions {
  /** Destination file; must not exist yet. */
  out: string;
  /** Credential override (`--token`/`--url`), or the saved OAuth profile when omitted. */
  credentials?: ApiCredentials;
  /** Include version history as archive records (requires `curio:read` history access). */
  history?: boolean;
  /** Include comments as archive records (covered by `curio:read`). */
  comments?: boolean;
  json?: boolean;
}

export interface PortableExportReceipt {
  file: string;
  bytes: number;
  sha256: string;
}

export interface PortableImportReceipt {
  slug: string;
  url: string;
  version: 1;
  content_sha256: string;
}

const ImportReceiptSchema = z
  .object({
    slug: z.string().min(1),
    url: z.string().min(1),
    version: z.literal(1),
    content_sha256: z.string().regex(/^[a-f0-9]{64}$/i),
  })
  .passthrough();

async function readTextCapped(response: Response, limit = ERROR_BODY_LIMIT): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return '';
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.length === 0) continue;
      const remaining = limit - total;
      if (remaining <= 0) break;
      const slice = value.length > remaining ? value.subarray(0, remaining) : value;
      chunks.push(Buffer.from(slice));
      total += slice.length;
      if (total >= limit) break;
    }
  } catch {
    /* an unreadable error body still yields the status code below */
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** Turn an unsuccessful response into an actionable error without echoing its body. */
async function failureMessage(response: Response, prefix: string): Promise<string> {
  const text = await readTextCapped(response);
  let code = '';
  try {
    const parsed = JSON.parse(text) as { error?: unknown };
    if (typeof parsed.error === 'string' && ERROR_CODE_PATTERN.test(parsed.error)) code = parsed.error;
  } catch {
    /* a non-JSON error body is summarized by its status code only */
  }
  const status = `HTTP ${response.status}`;
  return code ? `${prefix} (${status}): ${code}.` : `${prefix} (${status}).`;
}

async function assertFreshTarget(out: string): Promise<void> {
  const directory = path.dirname(path.resolve(out));
  const directoryInfo = await stat(directory).catch(() => null);
  if (!directoryInfo?.isDirectory()) {
    throw new Error(`Cannot write "${out}": directory "${directory}" does not exist.`);
  }
  try {
    await lstat(out);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  throw new Error(`Refusing to overwrite existing file "${out}". Choose another --out path.`);
}

interface DownloadedArchive {
  bytes: number;
  sha256: string;
}

/** Write every byte of `chunk`; `FileHandle.write` may complete a short write. */
async function writeAll(handle: FileHandle, chunk: Uint8Array): Promise<void> {
  let offset = 0;
  while (offset < chunk.length) {
    const { bytesWritten } = await handle.write(chunk, offset, chunk.length - offset);
    if (bytesWritten <= 0) throw new Error('Export failed: could not write the archive to disk.');
    offset += bytesWritten;
  }
}

/** Stream one archive response into `target`, enforcing the byte cap before anything is kept. */
async function downloadArchive(response: Response, target: string): Promise<DownloadedArchive> {
  const declared = Number(response.headers.get('content-length') ?? Number.NaN);
  if (Number.isFinite(declared) && declared > MAX_PORTABLE_BYTES) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error(
      `Portable archive is ${declared} bytes, above the ${MAX_PORTABLE_BYTES}-byte limit.`,
    );
  }
  const reader = response.body?.getReader();
  if (!reader) throw new Error('Export failed: the server returned no archive body.');
  const handle = await open(target, 'wx', 0o600);
  const digest = createHash('sha256');
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.length === 0) continue;
      bytes += value.length;
      if (bytes > MAX_PORTABLE_BYTES) {
        await reader.cancel().catch(() => undefined);
        throw new Error(
          `Portable archive exceeds the ${MAX_PORTABLE_BYTES}-byte limit ` +
            `(received at least ${bytes} bytes).`,
        );
      }
      digest.update(value);
      await writeAll(handle, value);
    }
    if (bytes === 0) throw new Error('Export failed: the server returned an empty archive.');
    await handle.sync();
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error;
  } finally {
    await handle.close().catch(() => undefined);
  }
  return { bytes, sha256: digest.digest('hex') };
}

/**
 * Move a complete download into place without ever clobbering an existing file.
 *
 * `link` is atomic and fails with `EEXIST` when another writer won the race; nothing is ever
 * unlinked here, because only the loser's temporary file is ours to remove.
 */
async function commitArchive(tempPath: string, out: string): Promise<void> {
  try {
    await link(tempPath, out);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new Error(`Refusing to overwrite existing file "${out}". Choose another --out path.`, { cause: error });
    }
    throw error;
  }
}

/**
 * Download the portable archive for `slug`. The request carries only the two opt-ins; the
 * server decides authorization and what those records contain.
 */
export async function runExport(slug: string, options: PortableExportOptions): Promise<string> {
  if (!slug.trim()) throw new Error('Provide an artifact slug: curio-mcp export <slug> --out <file>');
  if (!options.out?.trim()) {
    throw new Error('Pass --out <file> to choose where the portable archive is written.');
  }
  await assertFreshTarget(options.out);

  const response = await apiResponse(
    `/api/v1/artifacts/${encodeURIComponent(slug)}/portable`,
    {
      method: 'POST',
      headers: { accept: ZIP_CONTENT_TYPE, 'content-type': 'application/json' },
      body: JSON.stringify({
        include_history: options.history === true,
        include_comments: options.comments === true,
      }),
    },
    options.credentials,
  );
  if (!response.ok) {
    throw new Error(await failureMessage(response, `Export of "${slug}" failed`));
  }
  if (response.status === 206) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error(`Export of "${slug}" failed: the server returned a partial archive (HTTP 206).`);
  }
  const contentType = (response.headers.get('content-type') ?? '').split(';')[0]?.trim().toLowerCase();
  if (contentType !== ZIP_CONTENT_TYPE) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error(
      `Export of "${slug}" failed: expected ${ZIP_CONTENT_TYPE}, received ` +
        `"${contentType || 'no content type'}" (HTTP ${response.status}).`,
    );
  }

  const directory = path.dirname(path.resolve(options.out));
  const tempPath = path.join(directory, `.curio-portable-${randomUUID()}.tmp`);
  let archive: DownloadedArchive;
  try {
    archive = await downloadArchive(response, tempPath);
    await commitArchive(tempPath, options.out);
  } finally {
    await rm(tempPath, { force: true }).catch(() => undefined);
  }

  const receipt: PortableExportReceipt = { file: options.out, bytes: archive.bytes, sha256: archive.sha256 };
  if (options.json) return `${JSON.stringify(receipt, null, 2)}\n`;
  return `Wrote ${options.out} (${archive.bytes} bytes, sha256 ${archive.sha256}).\n`;
}

/**
 * Read one archive through a single file descriptor, so a concurrent replacement cannot make
 * the size check and the read disagree. The allocation is capped by the checked size.
 */
async function readArchive(file: string): Promise<Buffer> {
  const handle = await open(file, 'r').catch(() => null);
  if (!handle) throw new Error(`Portable archive not found: "${file}".`);
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new Error(`Portable archive not found: "${file}".`);
    if (info.size === 0) throw new Error(`Portable archive is empty: "${file}".`);
    if (info.size > MAX_PORTABLE_BYTES) {
      throw new Error(
        `Portable archive is ${info.size} bytes, above the ${MAX_PORTABLE_BYTES}-byte limit.`,
      );
    }
    const archive = Buffer.allocUnsafe(info.size);
    let offset = 0;
    while (offset < info.size) {
      const { bytesRead } = await handle.read(archive, offset, info.size - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    if (offset !== info.size) {
      throw new Error(`Portable archive changed while reading: "${file}".`);
    }
    return archive;
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/**
 * Upload one archive as a fresh private artifact. The file is read and size-checked before any
 * request is sent; a failed or uncertain upload is never retried (only a `401` from the server
 * is replayed after a token refresh, because none of the write was applied).
 */
export async function runImport(
  file: string,
  options: { json?: boolean; credentials?: ApiCredentials } = {},
): Promise<string> {
  if (!file?.trim()) throw new Error('Usage: curio-mcp import <file> [--json]');
  const archive = await readArchive(file);

  const response = await apiResponse(
    '/api/v1/artifacts/import',
    {
      method: 'POST',
      headers: {
        accept: 'application/json',
        'content-type': ZIP_CONTENT_TYPE,
        'content-length': String(archive.length),
      },
      body: archive,
    },
    options.credentials,
  );
  if (response.status !== 201) {
    throw new Error(await failureMessage(response, 'Import failed'));
  }

  let body: unknown;
  try {
    body = JSON.parse(await readTextCapped(response, RECEIPT_BODY_LIMIT));
  } catch {
    throw new Error('Import failed: the server response was not valid JSON.');
  }
  const parsed = ImportReceiptSchema.safeParse(body);
  if (!parsed.success) {
    const fields = parsed.error.issues
      .map((issue) => (issue.path.length > 0 ? issue.path.join('.') : 'receipt'))
      .slice(0, 4)
      .join(', ');
    throw new Error(`Import failed: the server returned an invalid receipt (${fields}).`);
  }
  const receipt: PortableImportReceipt = {
    slug: parsed.data.slug,
    url: parsed.data.url,
    version: parsed.data.version,
    content_sha256: parsed.data.content_sha256,
  };
  if (options.json) return `${JSON.stringify(receipt, null, 2)}\n`;
  return `Imported ${receipt.slug} as a private v1: ${receipt.url} (sha256 ${receipt.content_sha256}).\n`;
}
