import { describe, expect, it, afterEach } from 'vitest';
import { sql } from 'drizzle-orm';
import { GENESIS_HASH, exportAuditJsonl, hashRow, recordAudit, verifyAuditChain } from '../src/services/audit.js';
import { createHarness, jsonRequest, type Harness } from './helpers.js';
import { signIn } from './support.js';

async function disableAuditTriggers(current: Harness): Promise<void> {
  if (current.db.dialect === 'sqlite') {
    await current.db.exec('DROP TRIGGER IF EXISTS audit_log_no_update');
  } else {
    await current.db.exec('DROP TRIGGER IF EXISTS audit_log_no_update ON audit_log');
  }
}

let harness: Harness | undefined;
afterEach(async () => {
  if (harness) await harness.close();
  harness = undefined;
});

describe('database foundation', () => {
  it('applies migrations and re-runs them idempotently', async () => {
    harness = await createHarness();
    const tables =
      harness.db.dialect === 'sqlite'
        ? await harness.db.all<{ name: string }>(sql`SELECT name FROM sqlite_master WHERE type = 'table'`)
        : await harness.db.all<{ name: string }>(
            sql`SELECT table_name AS name FROM information_schema.tables WHERE table_schema = current_schema()`,
          );
    const names = tables.map((t) => t.name);
    for (const table of [
      'artifacts',
      'artifact_versions',
      'audit_log',
      'comments',
      'grants',
      'magic_links',
      'pending_actions',
      'sessions',
      'settings',
      'users',
      'user_aliases',
      'api_tokens',
    ]) {
      expect(names).toContain(table);
    }
    const { runMigrations } = await import('../src/db/index.js');
    await runMigrations(harness.db);
    expect(await harness.repo.ping()).toBe(true);
  });

  it('serves liveness, readiness and security.txt', async () => {
    harness = await createHarness();
    const health = await harness.app.fetch(new Request('http://localhost:3000/healthz'));
    expect(health.status).toBe(200);
    expect(await health.json()).toMatchObject({ status: 'ok' });

    const ready = await harness.app.fetch(new Request('http://localhost:3000/readyz'));
    expect(ready.status).toBe(200);
    expect(await ready.json()).toMatchObject({ status: 'ok', checks: { database: 'ok' } });

    const security = await harness.app.fetch(new Request('http://localhost:3000/.well-known/security.txt'));
    expect(security.status).toBe(200);
    expect(await security.text()).toContain('Contact: mailto:security@localhost');
  });
});

describe('hash-chained audit log (AD-3)', () => {
  it('starts from the genesis hash', async () => {
    harness = await createHarness();
    await recordAudit(harness.repo, { ts: Date.now(), actorType: 'system', action: 'boot' });
    const head = await harness.repo.latestAudit();
    expect(head?.prevHash).toBe(GENESIS_HASH);
    const verification = await verifyAuditChain(harness.repo);
    expect(verification.ok).toBe(true);
    expect(verification.rows).toBe(1);
  });

  it('keeps an uninterrupted chain under 50 concurrent writers', async () => {
    harness = await createHarness();
    const writes = Array.from({ length: 50 }, (_, i) =>
      recordAudit(harness!.repo, {
        ts: Date.now(),
        actorType: 'agent',
        actorId: 'user-1',
        action: 'artifact.created',
        artifactId: `artifact-${i}`,
        details: { index: i },
      }),
    );
    await Promise.all(writes);

    const verification = await verifyAuditChain(harness!.repo);
    expect(verification.ok).toBe(true);
    expect(verification.rows).toBe(50);

    const chain = await harness!.repo.listAuditChain();
    // Every row's prev_hash must equal the previous row's hash.
    for (let i = 1; i < chain.length; i++) {
      expect(chain[i]?.prevHash).toBe(hashRow(chain[i - 1]!));
    }
  });

  it('detects tampering and reports the first broken row', async () => {
    harness = await createHarness();
    for (let i = 0; i < 5; i++) {
      await recordAudit(harness.repo, { ts: Date.now() + i, actorType: 'system', action: `step.${i}` });
    }
    const chain = await harness.repo.listAuditChain();
    const target = chain[2]!;

    // The append-only triggers must reject direct mutation first.
    await expect(
      harness.db.run(sql`UPDATE audit_log SET action = 'tampered' WHERE id = ${target.id}`),
    ).rejects.toThrow();

    // Simulate an attacker with database access by disabling the trigger.
    await disableAuditTriggers(harness);
    await harness.db.run(sql`UPDATE audit_log SET action = 'tampered' WHERE id = ${target.id}`);

    const verification = await verifyAuditChain(harness.repo);
    expect(verification.ok).toBe(false);
    // Tampering row 3 breaks the link of row 4 (its prev_hash no longer matches).
    expect(verification.firstBadId).toBe(chain[3]!.id);
  });

  it('detects a rewritten prev_hash at the tampered row itself', async () => {
    harness = await createHarness();
    for (let i = 0; i < 3; i++) {
      await recordAudit(harness.repo, { ts: Date.now() + i, actorType: 'system', action: `step.${i}` });
    }
    const chain = await harness.repo.listAuditChain();
    const target = chain[1]!;
    await disableAuditTriggers(harness);
    await harness.db.run(sql`UPDATE audit_log SET prev_hash = ${'f'.repeat(64)} WHERE id = ${target.id}`);

    const verification = await verifyAuditChain(harness.repo);
    expect(verification.ok).toBe(false);
    expect(verification.firstBadId).toBe(target.id);
    expect(verification.actualPrevHash).toBe('f'.repeat(64));
  });

  it('reports the exact first broken row through the operator verify endpoint (snake_case aliases)', async () => {
    harness = await createHarness({ env: { OPERATOR_EMAILS: 'audit@example.com' } });
    const operator = await signIn(harness, 'audit@example.com');
    for (let i = 0; i < 5; i++) {
      await recordAudit(harness.repo, { ts: Date.now() + i, actorType: 'system', action: `step.${i}` });
    }
    const chain = await harness.repo.listAuditChain();
    // Sign-in is audited too, so index from the real chain instead of assuming a row count.
    const tampered = chain[2]!;
    await disableAuditTriggers(harness);
    await harness.db.run(sql`UPDATE audit_log SET action = 'tampered' WHERE id = ${tampered.id}`);

    const res = await jsonRequest(harness.app, '/api/v1/admin/audit/verify', {
      headers: { cookie: `curio_session=${operator.cookie}` },
    });
    expect(res.status).toBe(200);
    // Rewriting row 2's action changes its hash, so row 3's stored prev_hash no longer matches.
    const expectedPrevHash = hashRow({ ...tampered, action: 'tampered' });
    expect(res.body).toMatchObject({
      ok: false,
      rows: chain.length,
      first_bad_id: chain[3]!.id,
      firstBadId: chain[3]!.id,
      expected_prev_hash: expectedPrevHash,
      expectedPrevHash: expectedPrevHash,
      actual_prev_hash: chain[3]!.prevHash,
      actualPrevHash: chain[3]!.prevHash,
    });
    expect((res.body as { chain_head: string }).chain_head).toMatch(/^[0-9a-f]{64}$/);
  });

  it('exports JSONL with a chain head hash', async () => {
    harness = await createHarness();
    await recordAudit(harness.repo, { ts: 1000, actorType: 'human', action: 'signin' });
    await recordAudit(harness.repo, { ts: 2000, actorType: 'agent', action: 'artifact.patched' });
    const exported = await exportAuditJsonl(harness.repo);
    expect(exported.rows).toBe(2);
    const lines = exported.jsonl.split('\n');
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[0]!).action).toBe('signin');
    const head = await harness.repo.latestAudit();
    expect(exported.chainHead).toBe(hashRow(head!));
  });

  it('never stores artifact bodies in audit details by convention', async () => {
    harness = await createHarness();
    // Callers pass metadata only; the logger and email layers enforce the same rule.
    await recordAudit(harness.repo, {
      ts: Date.now(),
      actorType: 'agent',
      action: 'artifact.created',
      artifactId: 'abc',
      details: { type: 'text/markdown', bytes: 42 },
    });
    const [row] = await harness.repo.listAudit({});
    expect(JSON.stringify(row?.details)).not.toContain('<script');
    expect(row?.details).toEqual({ type: 'text/markdown', bytes: 42 });
  });

  it('paginates and filters audit entries server-side via GET /api/v1/admin/audit', async () => {
    harness = await createHarness({ env: { OPERATOR_EMAILS: 'ops@example.com' } });
    const operator = await signIn(harness, 'ops@example.com');
    const alice = await signIn(harness, 'alice.audit@example.com');
    const cookie = { cookie: `curio_session=${operator.cookie}` };

    const baseTs = 1_700_000_000_000;
    for (let i = 1; i <= 30; i += 1) {
      await recordAudit(harness.repo, {
        ts: baseTs + i * 1_000,
        actorType: i % 2 === 0 ? 'agent' : 'human',
        actorId: i % 3 === 0 ? alice.userId : operator.userId,
        action: i <= 12 ? `artifact.step_${i}` : i <= 22 ? `share.grant_${i}` : `folder.move_${i}`,
      });
    }
    // Special-character action to verify SQL LIKE wildcard escaping.
    await recordAudit(harness.repo, {
      ts: baseTs + 99_000,
      actorType: 'system',
      action: 'policy.100%_check',
    });

    // Page 1 and Page 2 with limit=10 & offset=0/10 do not overlap and report identical totals.
    const page1 = await jsonRequest(harness.app, '/api/v1/admin/audit?limit=10&offset=0', { headers: cookie });
    const page2 = await jsonRequest(harness.app, '/api/v1/admin/audit?limit=10&offset=10', { headers: cookie });
    expect(page1.status).toBe(200);
    expect(page2.status).toBe(200);
    const body1 = page1.body as { entries: { id: number; action: string }[]; total: number; next_before_id: number | null };
    const body2 = page2.body as { entries: { id: number; action: string }[]; total: number; next_before_id: number | null };
    expect(body1.entries).toHaveLength(10);
    expect(body2.entries).toHaveLength(10);
    expect(body1.total).toBeGreaterThanOrEqual(31);
    expect(body2.total).toBe(body1.total);
    const ids1 = new Set(body1.entries.map((e) => e.id));
    expect(body2.entries.every((e) => !ids1.has(e.id))).toBe(true);
    expect(body1.entries[9]!.id).toBeGreaterThan(body2.entries[0]!.id);

    // Cursor pagination (`before_id`) still returns older entries.
    const cursorPage = await jsonRequest(
      harness.app,
      `/api/v1/admin/audit?limit=10&before_id=${body1.next_before_id}`,
      { headers: cookie },
    );
    expect(cursorPage.status).toBe(200);
    expect((cursorPage.body as { entries: { id: number }[] }).entries.map((e) => e.id)).toEqual(
      body2.entries.map((e) => e.id),
    );

    // Multi-prefix chip filter (`share.,folder.`) returns only matching rows with exact total (18).
    const sharing = await jsonRequest(
      harness.app,
      '/api/v1/admin/audit?action_prefixes=share.,folder.&limit=10&offset=0',
      { headers: cookie },
    );
    expect(sharing.status).toBe(200);
    const sharingBody = sharing.body as { entries: { action: string }[]; total: number };
    expect(sharingBody.total).toBe(18);
    expect(sharingBody.entries).toHaveLength(10);
    expect(sharingBody.entries.every((e) => e.action.startsWith('share.') || e.action.startsWith('folder.'))).toBe(true);

    // Second page of the filtered set has the remaining 8 rows.
    const sharingPage2 = await jsonRequest(
      harness.app,
      '/api/v1/admin/audit?action_prefixes=share.,folder.&limit=10&offset=10',
      { headers: cookie },
    );
    expect((sharingPage2.body as { entries: unknown[]; total: number }).entries).toHaveLength(8);
    expect((sharingPage2.body as { total: number }).total).toBe(18);

    // Action substring escapes `%` literally instead of treating it as a wildcard.
    const percentSearch = await jsonRequest(
      harness.app,
      '/api/v1/admin/audit?action_query=100%25_check',
      { headers: cookie },
    );
    expect(percentSearch.status).toBe(200);
    expect((percentSearch.body as { entries: { action: string }[]; total: number })).toMatchObject({
      total: 1,
      entries: [{ action: 'policy.100%_check' }],
    });

    // Actor query matches by user email across the full log, combined with time bounds.
    const byActorEmail = await jsonRequest(
      harness.app,
      `/api/v1/admin/audit?actor_query=alice.audit&from=${baseTs + 1_000}&to=${baseTs + 30_000}`,
      { headers: cookie },
    );
    expect(byActorEmail.status).toBe(200);
    const actorBody = byActorEmail.body as { entries: { actor_email: string | null }[]; total: number };
    expect(actorBody.total).toBe(10);
    expect(actorBody.entries.every((e) => e.actor_email === 'alice.audit@example.com')).toBe(true);

    // Invalid query parameters are rejected with 400.
    const invalid = await jsonRequest(harness.app, '/api/v1/admin/audit?offset=-5', { headers: cookie });
    expect(invalid.status).toBe(400);
  });

  it('includes owner_display_name alongside owner_email in GET /api/v1/artifacts', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'owner.card@example.com');
    await harness.db.run(sql`UPDATE users SET display_name = 'Ada Lovelace' WHERE id = ${owner.userId}`);
    const created = await jsonRequest(harness.app, '/api/v1/artifacts', {
      method: 'POST',
      headers: {
        cookie: `curio_session=${owner.cookie}`,
        origin: 'http://localhost:3000',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ title: 'Owner card test', type: 'text/markdown', content: '# Hi' }),
    });
    expect(created.status).toBe(201);

    const list = await jsonRequest(harness.app, '/api/v1/artifacts?scope=mine', {
      headers: { cookie: `curio_session=${owner.cookie}` },
    });
    expect(list.status).toBe(200);
    const body = list.body as { artifacts: { owner_email: string; owner_display_name: string | null }[] };
    expect(body.artifacts[0]).toMatchObject({
      owner_email: 'owner.card@example.com',
      owner_display_name: 'Ada Lovelace',
    });
  });
});
