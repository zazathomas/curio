/**
 * CLI credentials: `~/.config/curio/credentials.json` with 0600 permissions.
 *
 * `CURIO_CONFIG_DIR` overrides the directory (tests). The file holds the OAuth access and
 * refresh tokens, their expiry, and the artifact scope they were granted for.
 */

import { randomBytes } from 'node:crypto';
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';

export interface StoredCredentials {
  base_url: string;
  access_token: string;
  refresh_token: string;
  /** Epoch milliseconds. */
  expires_at: number;
  scopes: string[];
  artifact_scope: string[] | null;
  client_id: string;
  obtained_at: number;
}

export function credentialsDir(): string {
  const override = process.env.CURIO_CONFIG_DIR?.trim();
  if (override && override.length > 0) return override;
  return path.join(homedir(), '.config', 'curio');
}

export function credentialsPath(): string {
  return path.join(credentialsDir(), 'credentials.json');
}

export function credentialsLockPath(): string {
  return path.join(credentialsDir(), 'credentials.lock');
}

export async function readCredentials(): Promise<StoredCredentials | null> {
  try {
    const text = await readFile(credentialsPath(), 'utf8');
    const parsed = JSON.parse(text) as Partial<StoredCredentials>;
    if (typeof parsed.access_token !== 'string' || typeof parsed.refresh_token !== 'string') return null;
    if (typeof parsed.base_url !== 'string' || typeof parsed.expires_at !== 'number') return null;
    return {
      base_url: parsed.base_url,
      access_token: parsed.access_token,
      refresh_token: parsed.refresh_token,
      expires_at: parsed.expires_at,
      scopes: Array.isArray(parsed.scopes) ? parsed.scopes.filter((value): value is string => typeof value === 'string') : [],
      artifact_scope: Array.isArray(parsed.artifact_scope)
        ? parsed.artifact_scope.filter((value): value is string => typeof value === 'string')
        : null,
      client_id: typeof parsed.client_id === 'string' ? parsed.client_id : '',
      obtained_at: typeof parsed.obtained_at === 'number' ? parsed.obtained_at : Date.now(),
    };
  } catch {
    return null;
  }
}

export async function writeCredentials(credentials: StoredCredentials): Promise<void> {
  const dir = credentialsDir();
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const file = credentialsPath();
  const tmpFile = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  await writeFile(tmpFile, `${JSON.stringify(credentials, null, 2)}\n`, { mode: 0o600 });
  // Some platforms ignore the mode on create; enforce it explicitly (no world-readable tokens).
  await chmod(tmpFile, 0o600);
  await rename(tmpFile, file);
}

export async function clearCredentials(): Promise<void> {
  await rm(credentialsPath(), { force: true });
}
