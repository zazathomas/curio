/**
 * Human CLI subcommands (AI-3): `curio list`, `curio get`, and `curio share`.
 *
 * These use the documented REST API through the same credential path as the stdio proxy: an
 * explicit `CURIO_TOKEN`/`--token` + `CURIO_URL`/`--url` pair, or a saved OAuth profile.
 */

import { writeFile } from 'node:fs/promises';
import { apiRequest, type ApiCredentials } from './cli-api.js';

export interface ArtifactSummaryRow {
  slug: string;
  title: string;
  type: string;
  current_version: number;
  updated_at: number;
  role?: string;
  owner_email?: string;
  url?: string;
}

export interface ArtifactDetail {
  slug: string;
  title: string;
  type: string;
  current_version: number;
  role?: string | null;
  version: {
    version: number;
    content: string | null;
    files: Record<string, string> | null;
    byte_size: number;
    change_note: string | null;
  } | null;
}

export interface ShareResult {
  results: { email: string; status: string; reason?: string; confirmation_url?: string; code?: string }[];
  pending?: { confirmation_url: string; code: string };
}

function formatDate(ms: number): string {
  return new Date(ms).toISOString().replace('T', ' ').slice(0, 16);
}

export async function runList(
  options: {
    scope?: string;
    query?: string;
    type?: string;
    limit?: number;
    json?: boolean;
    credentials?: ApiCredentials;
  } = {},
): Promise<string> {
  const search = new URLSearchParams({ scope: options.scope ?? 'mine' });
  if (options.query) search.set('query', options.query);
  if (options.type) search.set('type', options.type);
  if (options.limit) search.set('limit', String(options.limit));
  const body = await apiRequest<{ artifacts: ArtifactSummaryRow[]; next_cursor: string | null }>(
    `/api/v1/artifacts?${search.toString()}`,
    {},
    options.credentials,
  );
  if (options.json) return `${JSON.stringify(body, null, 2)}\n`;
  if (body.artifacts.length === 0) return `No artifacts in scope "${options.scope ?? 'mine'}".\n`;
  const rows = body.artifacts.map((artifact) => ({
    slug: artifact.slug,
    title: artifact.title,
    type: artifact.type,
    version: `v${artifact.current_version}`,
    role: artifact.role ?? 'owner',
    updated: formatDate(artifact.updated_at),
  }));
  const widths = {
    slug: Math.max(4, ...rows.map((row) => row.slug.length)),
    title: Math.min(48, Math.max(5, ...rows.map((row) => row.title.length))),
    type: Math.max(4, ...rows.map((row) => row.type.length)),
    version: 7,
    role: Math.max(4, ...rows.map((row) => row.role.length)),
  };
  const line = (row: Record<string, string>): string =>
    `${row.slug?.padEnd(widths.slug)}  ${row.title?.slice(0, widths.title).padEnd(widths.title)}  ${row.type?.padEnd(widths.type)}  ${row.version?.padEnd(widths.version)}  ${row.role?.padEnd(widths.role)}  ${row.updated}`;
  const header = line({ slug: 'SLUG', title: 'TITLE', type: 'TYPE', version: 'VERSION', role: 'ROLE', updated: 'UPDATED' });
  return `${header}\n${rows.map((row) => line(row)).join('\n')}\n`;
}

export async function runGet(
  slug: string,
  options: { version?: number; out?: string; json?: boolean; credentials?: ApiCredentials } = {},
): Promise<string> {
  const search = new URLSearchParams();
  if (options.version) search.set('version', String(options.version));
  const suffix = search.toString() ? `?${search.toString()}` : '';
  const artifact = await apiRequest<ArtifactDetail>(
    `/api/v1/artifacts/${encodeURIComponent(slug)}${suffix}`,
    {},
    options.credentials,
  );
  const version = artifact.version;
  if (!version) throw new Error(`Artifact "${slug}" has no version to print.`);
  if (options.out) {
    const content = version.files
      ? Object.entries(version.files)
          .map(([file, value]) => `// curio:file ${file}\n${value}`)
          .join('\n\n')
      : (version.content ?? '');
    await writeFile(options.out, content, 'utf8');
    return `Wrote ${options.out} (${version.byte_size} bytes, v${version.version}).\n`;
  }
  if (options.json) return `${JSON.stringify(artifact, null, 2)}\n`;
  if (version.files) {
    return Object.entries(version.files)
      .map(([file, value]) => `// curio:file ${file}\n${value}`)
      .join('\n\n');
  }
  return `${version.content ?? ''}\n`;
}

export async function runShare(
  slug: string,
  options: {
    email?: string;
    emails?: string[];
    role?: string;
    unlimited?: boolean;
    expiresInHours?: number;
    expiresAt?: string | null;
    json?: boolean;
    credentials?: ApiCredentials;
  },
): Promise<string> {
  const emails = [...(options.email ? [options.email] : []), ...(options.emails ?? [])]
    .map((value) => value.trim().toLowerCase())
    .filter((value) => value.length > 0);
  if (emails.length === 0) throw new Error('Provide at least one --email address.');
  const expiryOptions = [
    options.unlimited === true,
    options.expiresInHours !== undefined,
    options.expiresAt !== undefined,
  ].filter(Boolean).length;
  if (expiryOptions > 1) {
    throw new Error('Pass at most one of --unlimited, --expires-in-hours, or --expires-at.');
  }
  const body: Record<string, unknown> = { emails, role: options.role ?? 'viewer' };
  if (options.unlimited === true || options.expiresAt === null) body.expires_at = null;
  else if (options.expiresInHours !== undefined) body.expires_in_hours = options.expiresInHours;
  else if (typeof options.expiresAt === 'string') body.expires_at = options.expiresAt;
  const result = await apiRequest<ShareResult>(
    `/api/v1/artifacts/${encodeURIComponent(slug)}/share`,
    { method: 'POST', body },
    options.credentials,
  );
  if (options.json) return `${JSON.stringify(result, null, 2)}\n`;
  const lines = result.results.map((entry) =>
    entry.status === 'blocked'
      ? `✗ ${entry.email}: blocked (${entry.reason ?? 'not allowed'})`
      : entry.status === 'pending_confirmation'
        ? `… ${entry.email}: needs human confirmation → ${entry.confirmation_url ?? ''} (code ${entry.code ?? ''})`
        : `✓ ${entry.email}: ${entry.status}`,
  );
  return `${lines.join('\n')}\n`;
}
