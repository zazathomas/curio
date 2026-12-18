/**
 * Operator API `/api/v1/admin/*` (AD-1..AD-4). Every handler defers to AdminService.
 */

import { Hono } from 'hono';
import {
  adminAuditQuerySchema,
  adminUserSearchQuerySchema,
  connectorCreateSchema,
  connectorUpdateSchema,
  groupCreateSchema,
  groupMemberSchema,
  groupRenameSchema,
  scimTokenCreateSchema,
  offboardSchema,
  policyUpdateSchema,
  takedownSchema,
  transferSchema,
  type PolicyUpdate,
} from '@curio/shared';
import type { AppEnv } from '../context.js';
import { requireActor } from './api.js';
import type { AdminService } from '../services/admin.js';
import type { AssetService } from '../services/assets.js';
import type { ConnectorService } from '../services/connectors.js';
import type { GroupService } from '../services/groups.js';
import type { Repo } from '../db/repo.js';
import type { RetentionService } from '../services/retention.js';
import { legalHoldSchema, retentionRunSchema } from '@curio/shared';
import { hashToken, randomToken, uuid } from '../services/crypto.js';
import { recordAudit } from '../services/audit.js';
import { invalidRequest } from '../services/errors.js';

export interface AdminRouteDeps {
  admin: AdminService;
  assets: AssetService;
  /** RT-7 operator connector management. */
  connectors?: ConnectorService;
  /** AC-7 local group management. */
  groups?: GroupService;
  /** SCIM bearer-token administration. */
  repo?: Repo;
  /** CM-8 retention sweep & legal hold. */
  retention?: RetentionService;
}

function parse<T>(result: { success: true; data: T } | { success: false; error: { issues: { path: (string | number)[]; message: string }[] } }): T {
  if (result.success) return result.data;
  throw invalidRequest(
    result.error.issues.map((issue) => `${issue.path.join('.') || 'request'}: ${issue.message}`).join('; ') ||
      'Invalid request.',
  );
}

function parseAuditQuery(url: string) {
  const rawParams = Object.fromEntries(
    [...new URL(url).searchParams.entries()].filter(([, value]) => value !== ''),
  );
  const query = parse(adminAuditQuerySchema.safeParse(rawParams));
  const actionPrefixes = query.action_prefixes
    ? query.action_prefixes
        .split(',')
        .map((prefix) => prefix.trim())
        .filter(Boolean)
        .slice(0, 10)
    : undefined;
  return {
    ...(query.artifact ? { artifactId: query.artifact } : {}),
    ...(query.action ? { action: query.action } : {}),
    ...(query.action_query ? { actionQuery: query.action_query } : {}),
    ...(actionPrefixes && actionPrefixes.length > 0 ? { actionPrefixes } : {}),
    ...(query.actor ? { actorId: query.actor } : {}),
    ...(query.actor_query ? { actorQuery: query.actor_query } : {}),
    ...(query.before_id !== undefined ? { beforeId: query.before_id } : {}),
    ...(query.limit !== undefined ? { limit: query.limit } : {}),
    ...(query.offset !== undefined ? { offset: query.offset } : {}),
    ...(query.from !== undefined ? { from: query.from } : {}),
    ...(query.to !== undefined ? { to: query.to } : {}),
  };
}

export function adminRoutes(deps: AdminRouteDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();

  /** WEB-7: asset storage usage (totals, non-clean count, largest uploaders). */
  app.get('/api/v1/admin/storage', async (c) => {
    deps.admin.requireOperator(c.get('actor'));
    return c.json(await deps.assets.usageSummary());
  });

  // Fail closed: missing or malformed dry_run can never authorize deletion.
  app.post('/api/v1/admin/storage/orphans', async (c) => {
    const actor = requireActor(c);
    deps.admin.requireOperator(actor);
    const body = parse(retentionRunSchema.safeParse(await c.req.json().catch(() => null)));
    if (!deps.repo) return c.json({ error: 'storage_unavailable' }, 503);
    const report = await deps.assets.sweepOrphans(body.dry_run !== false);
    if (!report.dry_run) {
      await recordAudit(deps.repo, {
        ts: Date.now(), actorId: actor.userId, actorType: actor.via === 'agent' ? 'agent' : 'human',
        action: 'asset.orphans_collected', details: report,
      });
    }
    return c.json(report);
  });

  /* ------------------- retention & legal hold (CM-8, AD-4) ----------------- */

  app.post('/api/v1/admin/artifacts/:slug/legal-hold', async (c) => {
    const actor = requireActor(c);
    deps.admin.requireOperator(actor);
    if (!deps.retention) return c.json({ error: 'retention_disabled' }, 503);
    const body = parse(legalHoldSchema.safeParse(await c.req.json().catch(() => ({}))));
    return c.json(await deps.retention.setLegalHold(actor, c.req.param('slug'), body.held, body.reason ?? null));
  });

  /** Manual sweep: `dry_run: true` reports without deleting anything. */
  app.post('/api/v1/admin/retention/run', async (c) => {
    const actor = requireActor(c);
    deps.admin.requireOperator(actor);
    if (!deps.retention) return c.json({ error: 'retention_disabled' }, 503);
    const body = parse(retentionRunSchema.safeParse(await c.req.json().catch(() => ({}))));
    return c.json(await deps.retention.run({ dryRun: body.dry_run === true }));
  });

  /* ------------------------- SCIM credentials (AC-7) ----------------------- */

  app.get('/api/v1/admin/scim-tokens', async (c) => {
    deps.admin.requireOperator(c.get('actor'));
    const tokens = deps.repo ? await deps.repo.listScimTokens() : [];
    return c.json({
      tokens: tokens.map((token) => ({
        id: token.id,
        name: token.name,
        prefix: token.prefix,
        created_at: token.createdAt,
        last_used_at: token.lastUsedAt,
        revoked_at: token.revokedAt,
      })),
    });
  });

  app.post('/api/v1/admin/scim-tokens', async (c) => {
    const actor = requireActor(c);
    deps.admin.requireOperator(actor);
    if (!deps.repo) return c.json({ error: 'scim_disabled' }, 503);
    const body = parse(scimTokenCreateSchema.safeParse(await c.req.json().catch(() => ({}))));
    const token = `scim_${randomToken(24)}`;
    const record = {
      id: uuid(),
      name: body.name,
      prefix: token.slice(0, 12),
      tokenHash: hashToken(token),
      createdBy: actor.userId,
      createdAt: Date.now(),
      lastUsedAt: null,
      revokedAt: null,
    };
    await deps.repo.insertScimToken(record);
    await recordAudit(deps.repo, {
      ts: Date.now(),
      actorType: 'human',
      actorId: actor.userId,
      action: 'admin.scim_token_created',
      ip: actor.ip,
      details: { name: record.name, prefix: record.prefix },
    });
    // The plaintext token is returned exactly once and never logged (EM-3).
    return c.json({ token, token_record: { id: record.id, name: record.name, prefix: record.prefix } }, 201);
  });

  app.delete('/api/v1/admin/scim-tokens/:id', async (c) => {
    const actor = requireActor(c);
    deps.admin.requireOperator(actor);
    if (!deps.repo) return c.json({ error: 'scim_disabled' }, 503);
    const revoked = await deps.repo.revokeScimToken(c.req.param('id'), Date.now());
    if (!revoked) return c.json({ error: 'not_found' }, 404);
    await recordAudit(deps.repo, {
      ts: Date.now(),
      actorType: 'human',
      actorId: actor.userId,
      action: 'admin.scim_token_revoked',
      ip: actor.ip,
      details: { id: c.req.param('id') },
    });
    return c.json({ ok: true });
  });

  /* ---------------------------- groups (AC-7) ----------------------------- */

  app.get('/api/v1/admin/groups', async (c) => {
    deps.admin.requireOperator(c.get('actor'));
    if (!deps.groups) return c.json({ groups: [] });
    return c.json({ groups: await deps.groups.list() });
  });

  app.post('/api/v1/admin/groups', async (c) => {
    const actor = requireActor(c);
    deps.admin.requireOperator(actor);
    if (!deps.groups) return c.json({ error: 'groups_disabled' }, 503);
    const body = parse(groupCreateSchema.safeParse(await c.req.json().catch(() => ({}))));
    return c.json({ group: await deps.groups.create(actor, body) }, 201);
  });

  app.get('/api/v1/admin/groups/:id', async (c) => {
    deps.admin.requireOperator(c.get('actor'));
    if (!deps.groups) return c.json({ error: 'groups_disabled' }, 503);
    return c.json(await deps.groups.get(c.req.param('id')));
  });

  app.patch('/api/v1/admin/groups/:id', async (c) => {
    const actor = requireActor(c);
    deps.admin.requireOperator(actor);
    if (!deps.groups) return c.json({ error: 'groups_disabled' }, 503);
    const body = parse(groupRenameSchema.safeParse(await c.req.json().catch(() => ({}))));
    return c.json({ group: await deps.groups.rename(actor, c.req.param('id'), body.name) });
  });

  app.delete('/api/v1/admin/groups/:id', async (c) => {
    const actor = requireActor(c);
    deps.admin.requireOperator(actor);
    if (!deps.groups) return c.json({ error: 'groups_disabled' }, 503);
    return c.json(await deps.groups.remove(actor, c.req.param('id')));
  });

  app.post('/api/v1/admin/groups/:id/members', async (c) => {
    const actor = requireActor(c);
    deps.admin.requireOperator(actor);
    if (!deps.groups) return c.json({ error: 'groups_disabled' }, 503);
    const body = parse(groupMemberSchema.safeParse(await c.req.json().catch(() => ({}))));
    const result = await deps.groups.addMember(actor, c.req.param('id'), body);
    // `already_member` lets the console tell a fresh add from a no-op without guessing.
    return c.json({ member: result.member, already_member: result.alreadyMember }, 201);
  });

  app.delete('/api/v1/admin/groups/:id/members', async (c) => {
    const actor = requireActor(c);
    deps.admin.requireOperator(actor);
    if (!deps.groups) return c.json({ error: 'groups_disabled' }, 503);
    const body = parse(groupMemberSchema.safeParse(await c.req.json().catch(() => ({}))));
    return c.json(await deps.groups.removeMember(actor, c.req.param('id'), body));
  });

  /* --------------------------- connectors (RT-7) --------------------------- */

  app.get('/api/v1/admin/connectors', async (c) => {
    deps.admin.requireOperator(c.get('actor'));
    if (!deps.connectors) return c.json({ connectors: [] });
    return c.json({ connectors: await deps.connectors.list() });
  });

  app.post('/api/v1/admin/connectors', async (c) => {
    const actor = requireActor(c);
    deps.admin.requireOperator(actor);
    if (!deps.connectors) return c.json({ error: 'connectors_disabled' }, 503);
    const body = parse(connectorCreateSchema.safeParse(await c.req.json().catch(() => ({}))));
    return c.json({ connector: await deps.connectors.create(body) }, 201);
  });

  app.patch('/api/v1/admin/connectors/:id', async (c) => {
    const actor = requireActor(c);
    deps.admin.requireOperator(actor);
    if (!deps.connectors) return c.json({ error: 'connectors_disabled' }, 503);
    const body = parse(connectorUpdateSchema.safeParse(await c.req.json().catch(() => ({}))));
    return c.json({ connector: await deps.connectors.update(c.req.param('id'), body) });
  });

  app.delete('/api/v1/admin/connectors/:id', async (c) => {
    const actor = requireActor(c);
    deps.admin.requireOperator(actor);
    if (!deps.connectors) return c.json({ error: 'connectors_disabled' }, 503);
    return c.json(await deps.connectors.remove(c.req.param('id')));
  });

  /** Discovery probe: fetch `tools/list` so operators can pick allowed tools safely. */
  app.post('/api/v1/admin/connectors/:id/probe', async (c) => {
    const actor = requireActor(c);
    deps.admin.requireOperator(actor);
    if (!deps.connectors) return c.json({ error: 'connectors_disabled' }, 503);
    return c.json(await deps.connectors.probe(c.req.param('id')));
  });

  app.get('/api/v1/admin/policies', async (c) => {
    deps.admin.requireOperator(c.get('actor'));
    return c.json(await deps.admin.getPolicy());
  });

  app.put('/api/v1/admin/policies', async (c) => {
    const actor = requireActor(c);
    const body = parse(policyUpdateSchema.safeParse(await c.req.json().catch(() => ({})))) as PolicyUpdate;
    const result = await deps.admin.updatePolicy(actor, body as never);
    return c.json({ policy: result.policy, reconciliation: result.reconciliation });
  });

  /* ------------------------------ users ----------------------------------- */

  /** Operator-only user search across email, display name, and verified aliases. */
  app.get('/api/v1/admin/users', async (c) => {
    const actor = c.get('actor');
    deps.admin.requireOperator(actor);
    const query = parse(
      adminUserSearchQuerySchema.safeParse(Object.fromEntries(new URL(c.req.url).searchParams)),
    );
    return c.json({ users: await deps.admin.searchUsers(actor, query) });
  });

  app.post('/api/v1/admin/users/:id/offboard', async (c) => {
    const actor = requireActor(c);
    const body = parse(offboardSchema.safeParse(await c.req.json().catch(() => ({}))));
    // `:id` may be a user id, primary email, or verified alias (the email picker's value).
    const result = await deps.admin.offboard(actor, c.req.param('id'), {
      transferTo: body.transfer_to,
      transferToEmail: body.transfer_to_email,
      reason: body.reason,
      forceLegalHold: body.force_legal_hold === true,
    });
    return c.json(result);
  });

  app.post('/api/v1/admin/artifacts/:slug/takedown', async (c) => {
    const actor = requireActor(c);
    const body = parse(takedownSchema.safeParse(await c.req.json().catch(() => ({}))));
    return c.json(
      await deps.admin.takedown(actor, c.req.param('slug'), body.reason, { forceLegalHold: body.force_legal_hold === true }),
    );
  });

  app.post('/api/v1/admin/artifacts/:slug/transfer', async (c) => {
    const actor = requireActor(c);
    const body = parse(transferSchema.safeParse(await c.req.json().catch(() => ({}))));
    return c.json(await deps.admin.transfer(actor, c.req.param('slug'), body.to_user_id));
  });

  /** Operator un-delete inside the purge grace window (AD-4). */
  app.post('/api/v1/admin/artifacts/:slug/restore', async (c) => {
    const actor = requireActor(c);
    return c.json(await deps.admin.restore(actor, c.req.param('slug')));
  });

  app.get('/api/v1/admin/audit', async (c) => {
    const actor = c.get('actor');
    return c.json(await deps.admin.audit(actor, parseAuditQuery(c.req.url)));
  });

  /* ----------------------- database health & backups ----------------------- */

  app.get('/api/v1/admin/db/health', async (c) => {
    return c.json(await deps.admin.databaseHealth(c.get('actor')));
  });

  app.post('/api/v1/admin/db/backup', async (c) => {
    return c.json(await deps.admin.backupDatabase(c.get('actor')));
  });

  app.get('/api/v1/admin/audit/verify', async (c) => {
    const actor = c.get('actor');
    return c.json(await deps.admin.verify(actor));
  });

  app.get('/api/v1/admin/audit/export', async (c) => {
    const actor = c.get('actor');
    const params = new URL(c.req.url).searchParams;
    const result = await deps.admin.exportAudit(actor, {
      ...(params.get('artifact') ? { artifactId: params.get('artifact') as string } : {}),
      ...(params.get('action') ? { action: params.get('action') as string } : {}),
    });
    c.header('Content-Type', 'application/x-ndjson; charset=utf-8');
    c.header('Content-Disposition', `attachment; filename="curio-audit-${Date.now()}.jsonl"`);
    c.header('X-Curio-Chain-Head', result.chain_head);
    return c.body(result.jsonl);
  });

  return app;
}
