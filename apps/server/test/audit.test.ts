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
});
