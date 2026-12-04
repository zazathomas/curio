/**
 * Phase 3 Milestone 20 — retention automation, legal hold, publish-time secret scanning
 * (CM-8, AD-4).
 *
 * Retention sweeps soft-delete and purge on schedule, audit and notify owners, and never
 * touch `legal_hold = true`. The secret scanner blocks leaked credentials with rule +
 * file/line/column + a redacted snippet, and the raw secret never reaches an HTTP error,
 * a log line, or an audit row.
 */

import { sql } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { createHarness, jsonRequest, type Harness } from './helpers.js';
import { scanForSecrets, scanText, redactSecret } from '../src/services/secretScan.js';
import type { Logger } from '../src/logger.js';
import { signIn } from './support.js';

let harness: Harness | undefined;

afterEach(async () => {
  if (harness) await harness.close();
  harness = undefined;
});

const DAY = 24 * 3600 * 1000;
const AWS_KEY = 'AKIAIOSFODNN7EXAMPLE';
const CURIO_TOKEN = 'curio_1a2b3c4d_abcdefghijklmnopqrstuvwxyz012345';
const PEM =
  '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA1234\n-----END RSA PRIVATE KEY-----';

function capturingLogger(): { logger: Logger; lines: string[] } {
  const lines: string[] = [];
  const make = (): Logger => ({
    debug: (message, fields) => lines.push(`${message} ${JSON.stringify(fields ?? {})}`),
    info: (message, fields) => lines.push(`${message} ${JSON.stringify(fields ?? {})}`),
    warn: (message, fields) => lines.push(`${message} ${JSON.stringify(fields ?? {})}`),
    error: (message, fields) => lines.push(`${message} ${JSON.stringify(fields ?? {})}`),
    child: () => make(),
  });
  return { logger: make(), lines };
}

async function createArtifactFor(
  h: Harness,
  cookie: string,
  title = 'Retention doc',
): Promise<{ slug: string; artifactId: string }> {
  const created = await jsonRequest(h.app, '/api/v1/artifacts', {
    method: 'POST',
    headers: { cookie: `curio_session=${cookie}` },
    body: JSON.stringify({ type: 'text/markdown', title, content: '# retention' }),
  });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const slug = (created.body as { slug: string }).slug;
  const artifact = await h.repo.findArtifactBySlug(slug);
  return { slug, artifactId: artifact!.id };
}

describe('publish-time secret scanning (CM-8)', () => {
  it('detects the documented credential formats with accurate positions', () => {
    const aws = scanText(`line one\nkey = ${AWS_KEY}\n`, null);
    expect(aws[0]).toMatchObject({ rule: 'aws_access_key_id', line: 2, column: 7 });
    expect(aws[0]?.redacted_match.startsWith('AKIA')).toBe(true);
    expect(aws[0]?.redacted_match).not.toContain('IOSFODNN7EXAMPLE');

    const pem = scanText(PEM, 'keys/pem.txt');
    expect(pem[0]).toMatchObject({ rule: 'private_key', file: 'keys/pem.txt', line: 1 });
    expect(scanText(CURIO_TOKEN, null)[0]?.rule).toBe('curio_token');
    expect(scanText('ghp_' + 'a'.repeat(40), null)[0]?.rule).toBe('github_token');
    expect(scanText('glpat-' + 'b'.repeat(24), null)[0]?.rule).toBe('gitlab_token');
    expect(scanText('sk-proj-' + 'c'.repeat(30), null)[0]?.rule).toBe('openai_key');
    expect(scanText('xoxb-1234567890-abcdefghij', null)[0]?.rule).toBe('slack_token');
    expect(scanText('headers: Bearer abcdefghijklmnopqrstuvwx', null)[0]?.rule).toBe('bearer_literal');
    expect(scanText(`const api_key = "abcdefghijklmnopqrstuvwxyz123"`, null)[0]?.rule).toBe(
      'generic_credential_assignment',
    );
    expect(scanForSecrets({ content: '# nothing secret here', files: null })).toHaveLength(0);
    expect(redactSecret('abcdefghij', 4)).toBe('abcd******');
  });

  it('blocks a leaked AWS key with rule, position and a redacted snippet only', async () => {
    const { logger, lines } = capturingLogger();
    harness = await createHarness({ env: { SECRET_SCAN_MODE: 'block' }, logger });
    const owner = await signIn(harness, 'secret-owner@example.com');

    const created = await jsonRequest(harness.app, '/api/v1/artifacts', {
      method: 'POST',
      headers: { cookie: `curio_session=${owner.cookie}` },
      body: JSON.stringify({
        type: 'text/markdown',
        title: 'Leaky doc',
        content: `# Config\n\naws_access_key_id = ${AWS_KEY}\n`,
      }),
    });
    expect(created.status).toBe(422);
    const body = created.body as {
      error: string;
      message: string;
      findings: { rule: string; file: string | null; line: number; column: number; redacted_match: string }[];
    };
    expect(body.error).toBe('secret_detected');
    expect(body.findings[0]).toMatchObject({ rule: 'aws_access_key_id', line: 3, column: 21 });
    expect(body.findings[0]?.redacted_match.startsWith('AKIA')).toBe(true);

    // The raw secret must not appear in the response, logs, or the audit chain.
    expect(created.text).not.toContain(AWS_KEY);
    expect(lines.join('\n')).not.toContain(AWS_KEY);
    const audit = await harness.repo.listAudit({ action: 'secret.blocked' });
    expect(audit).toHaveLength(1);
    expect(JSON.stringify(audit[0]?.details)).not.toContain(AWS_KEY);
    expect(JSON.stringify(audit[0]?.details)).toContain('aws_access_key_id');
    // Nothing was persisted.
    expect(await harness.repo.findArtifactBySlugAnyState('leaky-doc')).toBeUndefined();
  });

  it('scans every bundle file and blocks PEM keys / curio tokens in update and patch', async () => {
    harness = await createHarness({ env: { SECRET_SCAN_MODE: 'block' } });
    const owner = await signIn(harness, 'bundle-owner@example.com');
    const created = await jsonRequest(harness.app, '/api/v1/artifacts', {
      method: 'POST',
      headers: { cookie: `curio_session=${owner.cookie}` },
      body: JSON.stringify({
        type: 'text/html',
        title: 'Bundle',
        files: { 'index.html': '<div id="a"></div>', 'app.js': 'console.log(1)' },
      }),
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const slug = (created.body as { slug: string }).slug;

    const update = await jsonRequest(harness.app, `/api/v1/artifacts/${slug}`, {
      method: 'PUT',
      headers: { cookie: `curio_session=${owner.cookie}` },
      body: JSON.stringify({ files: { 'index.html': '<div id="a"></div>', 'keys/secret.pem': PEM }, parent_version: 1 }),
    });
    expect(update.status).toBe(422);
    expect((update.body as { findings: { file: string }[] }).findings[0]?.file).toBe('keys/secret.pem');
    expect(update.text).not.toContain('MIIEowIBAAKCAQEA1234');

    const patch = await jsonRequest(harness.app, `/api/v1/artifacts/${slug}`, {
      method: 'PATCH',
      headers: { cookie: `curio_session=${owner.cookie}` },
      body: JSON.stringify({
        parent_version: 1,
        patches: [{ file: 'app.js', search: 'console.log(1)', replace: `const t = "${CURIO_TOKEN}";` }],
      }),
    });
    expect(patch.status).toBe(422);
    expect((patch.body as { findings: { rule: string }[] }).findings[0]?.rule).toBe('curio_token');
    expect(patch.text).not.toContain(CURIO_TOKEN);

    // Base64url secrets contain '-' and '_', including early in the secret or at the end.
    const base64urlToken = 'curio_a1b2c3d4_ab-cd_ef12-34_5678-90_ab-';
    const b64Patch = await jsonRequest(harness.app, `/api/v1/artifacts/${slug}`, {
      method: 'PATCH',
      headers: { cookie: `curio_session=${owner.cookie}` },
      body: JSON.stringify({
        parent_version: 1,
        patches: [{ file: 'app.js', search: 'console.log(1)', replace: `const t = "${base64urlToken}";` }],
      }),
    });
    expect(b64Patch.status).toBe(422);
    expect((b64Patch.body as { findings: { rule: string }[] }).findings[0]?.rule).toBe('curio_token');
    expect(b64Patch.text).not.toContain(base64urlToken);
  });

  it('publishes with warnings in warn mode and skips scanning when off', async () => {
    harness = await createHarness({ env: { SECRET_SCAN_MODE: 'warn' } });
    const owner = await signIn(harness, 'warn-owner@example.com');
    const created = await jsonRequest(harness.app, '/api/v1/artifacts', {
      method: 'POST',
      headers: { cookie: `curio_session=${owner.cookie}` },
      body: JSON.stringify({ type: 'text/markdown', title: 'Warned', content: `key ${AWS_KEY}` }),
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const warnings = (created.body as { warnings: { rule: string; redacted_match: string }[] }).warnings;
    expect(warnings[0]?.rule).toBe('aws_access_key_id');
    expect(JSON.stringify(warnings)).not.toContain(AWS_KEY);
    expect((await harness.repo.listAudit({ action: 'secret.detected' })).length).toBe(1);

    const offHarness = await createHarness({ env: { SECRET_SCAN_MODE: 'off' } });
    try {
      const offOwner = await signIn(offHarness, 'off-owner@example.com');
      const allowed = await jsonRequest(offHarness.app, '/api/v1/artifacts', {
        method: 'POST',
        headers: { cookie: `curio_session=${offOwner.cookie}` },
        body: JSON.stringify({ type: 'text/markdown', title: 'Unscanned', content: `key ${AWS_KEY}` }),
      });
      expect(allowed.status).toBe(201);
      expect((allowed.body as { warnings?: unknown }).warnings).toBeUndefined();
    } finally {
      await offHarness.close();
    }
  });
});

describe('retention automation & legal hold (CM-8)', () => {
  it('soft-deletes expired artifacts, notifies and audits, and never touches held ones', async () => {
    harness = await createHarness({ env: { RETENTION_DAYS: '30', OPERATOR_EMAILS: 'ret-ops@example.com' } });
    const ops = await signIn(harness, 'ret-ops@example.com');
    const owner = await signIn(harness, 'ret-owner@example.com');
    const old = await createArtifactFor(harness, owner.cookie, 'Old doc');
    const held = await createArtifactFor(harness, owner.cookie, 'Held doc');
    const fresh = await createArtifactFor(harness, owner.cookie, 'Fresh doc');

    // Age the two artifacts past the window.
    for (const target of [old, held]) {
      await harness.repo.query.run(
        sql`UPDATE artifacts SET updated_at = ${Date.now() - 40 * DAY} WHERE id = ${target.artifactId}`,
      );
    }
    const holdResponse = await jsonRequest(harness.app, `/api/v1/admin/artifacts/${held.slug}/legal-hold`, {
      method: 'POST',
      headers: { cookie: `curio_session=${ops.cookie}` },
      body: JSON.stringify({ held: true, reason: 'Litigation hold #42' }),
    });
    expect(holdResponse.status, JSON.stringify(holdResponse.body)).toBe(200);

    // Dry run reports without changing anything.
    const dry = await jsonRequest(harness.app, '/api/v1/admin/retention/run', {
      method: 'POST',
      headers: { cookie: `curio_session=${ops.cookie}` },
      body: JSON.stringify({ dry_run: true }),
    });
    expect(dry.status).toBe(200);
    expect((dry.body as { soft_deleted: { slug: string }[] }).soft_deleted.map((item) => item.slug)).toEqual([old.slug]);
    expect((await harness.repo.findArtifactBySlug(old.slug))?.deletedAt).toBeNull();

    const live = await jsonRequest(harness.app, '/api/v1/admin/retention/run', {
      method: 'POST',
      headers: { cookie: `curio_session=${ops.cookie}` },
      body: JSON.stringify({}),
    });
    expect(live.status).toBe(200);
    const report = live.body as {
      soft_deleted: { slug: string }[];
      held: { slug: string; legal_hold: boolean }[];
      purged: { slug: string }[];
    };
    expect(report.soft_deleted.map((item) => item.slug)).toEqual([old.slug]);
    expect(report.held.some((item) => item.slug === held.slug && item.legal_hold)).toBe(true);

    const oldRow = await harness.repo.findArtifactBySlug(old.slug, { includeDeleted: true });
    expect(oldRow?.deletedAt).not.toBeNull();
    expect(oldRow?.purgeAfter).toBeGreaterThan(Date.now());
    const heldRow = await harness.repo.findArtifactBySlug(held.slug);
    expect(heldRow?.deletedAt).toBeNull();
    expect(heldRow?.legalHold).toBe(true);
    expect((await harness.repo.findArtifactBySlug(fresh.slug))?.deletedAt).toBeNull();

    const audits = await harness.repo.listAudit({ action: 'retention.soft_deleted' });
    expect(audits).toHaveLength(1);
    expect(audits[0]?.details?.slug).toBe(old.slug);

    // Held artifacts also refuse manual deletion.
    const manual = await jsonRequest(harness.app, `/api/v1/artifacts/${held.slug}`, {
      method: 'DELETE',
      headers: { cookie: `curio_session=${owner.cookie}` },
    });
    expect(manual.status).toBe(409);
    expect((manual.body as { error: string }).error).toBe('legal_hold');
  });

  it('purges non-held artifacts after the grace period and keeps held ones forever', async () => {
    harness = await createHarness({
      env: { RETENTION_DAYS: '30', RETENTION_PURGE_GRACE_DAYS: '0', OPERATOR_EMAILS: 'purge-ops@example.com' },
    });
    const ops = await signIn(harness, 'purge-ops@example.com');
    const owner = await signIn(harness, 'purge-owner@example.com');
    const purgeable = await createArtifactFor(harness, owner.cookie, 'Purge me');
    const heldBack = await createArtifactFor(harness, owner.cookie, 'Keep me');

    const past = Date.now() - 60 * DAY;
    for (const target of [purgeable, heldBack]) {
      await harness.repo.query.run(
        sql`UPDATE artifacts SET deleted_at = ${past}, purge_after = ${past + 1000} WHERE id = ${target.artifactId}`,
      );
    }
    await jsonRequest(harness.app, `/api/v1/admin/artifacts/${heldBack.slug}/legal-hold`, {
      method: 'POST',
      headers: { cookie: `curio_session=${ops.cookie}` },
      body: JSON.stringify({ held: true, reason: 'preserve' }),
    });

    const live = await jsonRequest(harness.app, '/api/v1/admin/retention/run', {
      method: 'POST',
      headers: { cookie: `curio_session=${ops.cookie}` },
      body: JSON.stringify({}),
    });
    expect(live.status).toBe(200);
    expect((live.body as { purged: { slug: string }[] }).purged.map((item) => item.slug)).toEqual([purgeable.slug]);

    expect(await harness.repo.findArtifactBySlug(purgeable.slug, { includeDeleted: true })).toBeUndefined();
    expect(await harness.repo.findArtifactBySlug(heldBack.slug, { includeDeleted: true })).toBeDefined();
    const audits = await harness.repo.listAudit({ action: 'retention.purged' });
    expect(audits).toHaveLength(1);
    expect(audits[0]?.details?.slug).toBe(purgeable.slug);
  });

  it('is a no-op when RETENTION_DAYS is unset', async () => {
    harness = await createHarness({ env: { OPERATOR_EMAILS: 'noop-ops@example.com' } });
    const ops = await signIn(harness, 'noop-ops@example.com');
    const report = await jsonRequest(harness.app, '/api/v1/admin/retention/run', {
      method: 'POST',
      headers: { cookie: `curio_session=${ops.cookie}` },
      body: JSON.stringify({}),
    });
    expect(report.status).toBe(200);
    expect((report.body as { retention_days: number; soft_deleted: unknown[] }).retention_days).toBe(0);
    expect((report.body as { soft_deleted: unknown[] }).soft_deleted).toEqual([]);
  });

  it('defaults soft-delete grace period to 7 days, respects operator policy updates, and allows owner immediate permanent delete', async () => {
    harness = await createHarness({ env: { OPERATOR_EMAILS: 'grace-ops@example.com' } });
    const ops = await signIn(harness, 'grace-ops@example.com');
    const owner = await signIn(harness, 'grace-owner@example.com');

    // Default soft-delete uses 7 days.
    const a1 = await createArtifactFor(harness, owner.cookie, 'Seven day doc');
    const del1 = await jsonRequest(harness.app, `/api/v1/artifacts/${a1.slug}`, {
      method: 'DELETE',
      headers: { cookie: `curio_session=${owner.cookie}` },
    });
    expect(del1.status).toBe(200);
    expect((del1.body as { grace_days: number; permanent: boolean }).grace_days).toBe(7);
    expect((del1.body as { permanent: boolean }).permanent).toBe(false);
    const softRow = await harness.repo.findArtifactBySlug(a1.slug, { includeDeleted: true });
    expect(softRow?.deletedAt).not.toBeNull();
    expect(softRow?.purgeAfter).not.toBeNull();
    expect(Math.round(((softRow!.purgeAfter! - softRow!.deletedAt!) / DAY))).toBe(7);

    // Operator updates RETENTION_PURGE_GRACE_DAYS live to 14 days.
    const setPol = await jsonRequest(harness.app, '/api/v1/admin/policies', {
      method: 'PUT',
      headers: { cookie: `curio_session=${ops.cookie}` },
      body: JSON.stringify({ RETENTION_PURGE_GRACE_DAYS: 14 }),
    });
    expect(setPol.status).toBe(200);

    const a2 = await createArtifactFor(harness, owner.cookie, 'Fourteen day doc');
    const del2 = await jsonRequest(harness.app, `/api/v1/artifacts/${a2.slug}`, {
      method: 'DELETE',
      headers: { cookie: `curio_session=${owner.cookie}` },
    });
    expect(del2.status).toBe(200);
    expect((del2.body as { grace_days: number }).grace_days).toBe(14);

    // Owner immediately permanently deletes with ?permanent=true.
    const a3 = await createArtifactFor(harness, owner.cookie, 'Immediate purge doc');
    const del3 = await jsonRequest(harness.app, `/api/v1/artifacts/${a3.slug}?permanent=true`, {
      method: 'DELETE',
      headers: { cookie: `curio_session=${owner.cookie}` },
    });
    expect(del3.status).toBe(200);
    expect((del3.body as { deleted: boolean; permanent: boolean }).permanent).toBe(true);
    expect(await harness.repo.findArtifactBySlug(a3.slug, { includeDeleted: true })).toBeUndefined();

    // Legal hold still blocks immediate permanent delete.
    const held = await createArtifactFor(harness, owner.cookie, 'Held permanent doc');
    await jsonRequest(harness.app, `/api/v1/admin/artifacts/${held.slug}/legal-hold`, {
      method: 'POST',
      headers: { cookie: `curio_session=${ops.cookie}` },
      body: JSON.stringify({ held: true, reason: 'Hold active' }),
    });
    const blocked = await jsonRequest(harness.app, `/api/v1/artifacts/${held.slug}?permanent=true`, {
      method: 'DELETE',
      headers: { cookie: `curio_session=${owner.cookie}` },
    });
    expect(blocked.status).toBe(409);
  });
});
