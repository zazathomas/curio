/**
 * Curio server entrypoint: Host-based origin routing (BASE_URL vs RENDER_ORIGIN),
 * app wiring, and graceful shutdown.
 */

import { Hono, type Context } from 'hono';
import { serveStatic } from '@hono/node-server/serve-static';
import { fileURLToPath } from 'node:url';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { patchArtifactSchema, updateArtifactSchema, type Capability } from '@curio/shared';
import { loadConfig, type AppConfig } from './config.js';
import { createDatabase, runMigrations, type Db } from './db/index.js';
import { Repo } from './db/repo.js';
import { createLogger, type Logger } from './logger.js';
import { REQUEST_ID_HEADER, resolveRequestId, runWithRequestContext } from './requestContext.js';
import { requestBodyLimits, responseCompression } from './middleware/limits.js';
import { hostGuard, buildAppCsp } from './middleware/security.js';
import { ANONYMOUS as ANONYMOUS_ACTOR, type AppEnv } from './context.js';
import { healthRoutes, Metrics, ReadinessGate } from './routes/health.js';
import { PolicyService } from './services/policy.js';
import { EmailService } from './services/email.js';
import { AuthService } from './services/auth.js';
import { RateLimiter } from './middleware/rateLimit.js';
import { resolveActorMiddleware } from './middleware/auth.js';
import { authRoutes } from './routes/auth.js';
import { apiRoutes } from './routes/api.js';
import { eventsRoutes } from './routes/events.js';
import { renderRoutes, signedRenderRoutes } from './routes/render.js';
import { SRCDOC_HOST } from './routes/srcdocHost.js';
import { buildSrcdocCsp, loadVendorManifest, parseVendorRequest } from './services/render.js';
import { renderOriginOnly } from './middleware/security.js';
import { ArtifactService } from './services/artifacts.js';
import { Broker } from './services/broker.js';
import { ServiceError } from './services/errors.js';
import { SharingService } from './services/sharing.js';
import { CommentService } from './services/comments.js';
import { ConfirmationService, sharePayload } from './services/confirmations.js';
import { AdminService } from './services/admin.js';
import { TokenService } from './services/tokens.js';
import { FolderService } from './services/folders.js';
import { StorageService } from './services/storage.js';
import { CollabService } from './services/collab.js';
import { PendingEditService } from './services/pendingEdits.js';
import { AssetService } from './services/assets.js';
import { OAuthService } from './services/oauth.js';
import {
  ClientMetadataService,
  type ClientMetadataTransport,
  type HostResolver,
} from './services/clientMetadata.js';
import { ExportService } from './services/export.js';
import { oauthRoutes } from './routes/oauth.js';
import { adminRoutes } from './routes/admin.js';
import { mcpRoutes, type McpRouteLimits } from './routes/mcp.js';
import { AiCompleteService } from './services/aiComplete.js';
import { ConnectorService } from './services/connectors.js';
import { GroupService } from './services/groups.js';
import { ProposalService } from './services/proposals.js';
import { ActivityService } from './services/activity.js';
import { BacklinkService } from './services/backlinks.js';
import { RefreshService } from './services/refresh.js';
import { RetentionService } from './services/retention.js';
import { AgentRegistry } from './services/agentRegistry.js';
import { AgentInboxService } from './services/agentInbox.js';
import { ReviewInboxService } from './services/reviewInbox.js';
import { HandoffService } from './services/handoff.js';
import { BrowserCheckService } from './services/browserChecks.js';
import { InspectionService } from './services/inspection.js';
import { InspectionAutomation } from './services/inspectionAutomation.js';
import { DependencyService } from './services/dependencies.js';
import { createAssetStore } from './services/assetStore.js';
import { WorkLimits, type WorkLane, type WorkLaneConfig } from './services/workLimits.js';
import { runWithTranspileWorkLimit } from './services/transpile.js';
import { scimRoutes } from './routes/scim.js';
import { loadIdentityPlugin } from './auth/plugins/loader.js';
import type { CurioIdentityPlugin } from './auth/plugins/types.js';
import { IdentityService } from './services/identity.js';
import type { PeerInfo } from './auth/plugins/peer.js';
import type { ShutdownResult } from './server.js';
import type { Server } from 'node:http';

export interface AppDeps {
  config: AppConfig;
  db: Db;
  repo: Repo;
  policy: PolicyService;
  email: EmailService;
  auth: AuthService;
  identityPlugin: CurioIdentityPlugin | null;
  identity: IdentityService | null;
  artifacts: ArtifactService;
  sharing: SharingService;
  comments: CommentService;
  confirmations: ConfirmationService;
  tokens: TokenService;
  folders: FolderService;
  storage: StorageService;
  collab: CollabService;
  pendingEdits: PendingEditService;
  assets: AssetService;
  oauth: OAuthService;
  exports: ExportService;
  admin: AdminService;
  /** M28 living dashboard refresh scheduler (exposed so tests can drive a single tick). */
  refresh: RefreshService;
  retention: RetentionService;
  agents: AgentRegistry;
  /** Version-specific browser checks (desktop + mobile findings). */
  checks: BrowserCheckService;
  /** Opt-in offline visual inspection (`curio_inspect`, Phase 5). */
  inspection: InspectionService;
  /** Optional bounded automatic post-publish inspection scheduler. */
  inspectionAutomation: InspectionAutomation;
  /** Explicit, permission-checked source pins (artifact dependencies). */
  dependencies: DependencyService;
  /** Compact `curio://{slug}/handoff` projection shared by MCP reads. */
  handoff: HandoffService;
  broker: Broker;
  limiter: RateLimiter;
  logger: Logger;
  metrics: Metrics;
  /** Per-instance admission caps for exports, transpilation, AI streams and connectors. */
  workLimits: WorkLimits;
  startedAt: number;
  ownsDb: boolean;
  /** Flipped by graceful shutdown: fails `/readyz` and ends live SSE streams. */
  readiness: ReadinessGate;
}

export interface CurioApp {
  app: Hono<AppEnv>;
  deps: AppDeps;
  close: () => Promise<void>;
}

export interface ShutdownOptions {
  /** Drain budget for in-flight requests before sockets are force-closed (default 10 s). */
  drainTimeoutMs?: number;
  logger?: Logger | undefined;
}

/**
 * Graceful shutdown order: readiness fails first so load balancers stop routing here, live
 * SSE streams end themselves with a retry hint, the HTTP server drains within the budget
 * (WebSocket clients get a 1001 close), rooms flush, then services stop and the DB closes.
 */
export async function shutdownCurio(
  curio: CurioApp,
  server: Server,
  options: ShutdownOptions = {},
): Promise<ShutdownResult> {
  curio.deps.readiness.setDraining(true);
  // Same lazy boundary as the entrypoint below: building the Hono app never loads `ws`.
  const { shutdownServer } = await import('./server.js');
  const result = await shutdownServer(server, {
    timeoutMs: options.drainTimeoutMs,
    logger: options.logger,
  });
  await curio.deps.collab.close();
  await curio.close();
  return result;
}

/**
 * Static asset roots. Defaults match the monorepo layout (works in dev and in the tsc
 * build); container images set WEB_DIST_PATH / VENDOR_DIR because pnpm's deploy layout
 * does not mirror the workspace tree.
 */
const defaultWebDist = fileURLToPath(new URL('../../web/dist', import.meta.url));
const vendorDir = process.env.VENDOR_DIR ?? fileURLToPath(new URL('../vendor', import.meta.url));

/**
 * App-origin paths that resolve to the SPA shell even though they sit under a JSON-only
 * prefix. The sign-in page is a React route, so `GET /auth/signin` has to serve the app
 * bundle on direct loads and on `303` redirects from `/auth/verify` and the OIDC callback
 * (UI-2); answering it with a JSON 404 broke both. `/auth/verify` is rendered server-side
 * before the fallback runs, and the RENDER_ORIGIN guard still answers every `/auth/*`
 * request on the render host with a JSON 404.
 */
const SPA_SHELL_PATHS = new Set(['/auth/signin', '/auth/signin/']);

/**
 * Prefixes that never fall through to the SPA shell: an unknown API, auth, SCIM or
 * `/.well-known/` route must stay a JSON `404` rather than return the app's HTML (OAuth clients
 * parse well-known metadata as JSON), and a missing bundle file is a `404` too — answering
 * `index.html` with a JS or CSS content type makes the browser parse markup as code (and on
 * RENDER_ORIGIN it would hand the sandbox frame an app document).
 */
const JSON_ONLY_PREFIXES = ['/api/', '/auth/', '/scim/', '/vendor/', '/assets/', '/.well-known/'];

/** True when `pathname` should be served the SPA `index.html` by the catch-all route. */
function servesSpaShell(pathname: string): boolean {
  if (SPA_SHELL_PATHS.has(pathname)) return true;
  return !JSON_ONLY_PREFIXES.some((prefix) => pathname.startsWith(prefix)) && pathname !== '/mcp';
}

/**
 * Human-readable summary for the HL-2 capability gate: capability additions and/or
 * connector-tool expansions (RT-5, RT-7). Only the actual additions are named, and the
 * summary is clipped to the 200-character confirmation schema.
 */
function describeCapabilityChange(request: {
  added: Capability[];
  artifact: { title: string };
  addedConnectorTools?: string[] | undefined;
}): string {
  const capabilities = request.added.map((capability) => `"${capability}"`).join(', ');
  const tools = (request.addedConnectorTools ?? []).join(', ');
  const what = [capabilities, tools ? `connector tool(s) ${tools}` : ''].filter(Boolean).join(' and ');
  const summary = `Add ${what || 'privileged capabilities'} to "${request.artifact.title}" (it is already shared with other people)`;
  if (summary.length <= 200) return summary;
  // Keep the stored summary inside the 200-character confirmation schema without splitting a surrogate pair.
  let end = 199;
  const last = summary.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return `${summary.slice(0, end)}…`;
}

export interface CreateAppOptions {
  config: AppConfig;
  db?: Db | undefined;
  logger?: Logger;
  /** Test seam: synthesize the socket peer when no real socket exists (AUTH-6). */
  peerResolver?: ((c: unknown) => PeerInfo) | undefined;
  /** Test seam: per-lane admission overrides; production uses the documented defaults. */
  workLimitOverrides?: Partial<Record<WorkLane, Partial<WorkLaneConfig>>> | undefined;
  /** Test seam: MCP session/subscription bounds and sweep cadence; production uses defaults. */
  mcpLimits?: McpRouteLimits | undefined;
  /** Test seam: skip migrations for an already-migrated supplied DB (never when DATABASE_MIGRATE_URL is set). */
  skipMigrations?: boolean | undefined;
  /** Test seam: skip attaching the Postgres LISTEN/NOTIFY broker bus. */
  skipPostgresBus?: boolean | undefined;
  /** Test seam: skip the synchronous startup orphan-asset inventory sweep. */
  skipStartupOrphanSweep?: boolean | undefined;
  /** Test seam: per-artifact interactive refresh floor; production uses REFRESH_RATE_LIMIT_MS. */
  refreshRateLimitMs?: number | undefined;
  /** Test seam: CIMD host resolver; production uses dns.lookup. */
  clientMetadataResolver?: HostResolver | undefined;
  /** Test seam: CIMD HTTP transport; production uses the pinned https transport. */
  clientMetadataTransport?: ClientMetadataTransport | undefined;
  /** Test seam: CIMD cache clock; production uses Date.now. */
  clientMetadataNow?: (() => number) | undefined;
}

export async function createApp(options: CreateAppOptions): Promise<CurioApp> {
  const config = options.config;
  const logger = options.logger ?? createLogger(config.LOG_LEVEL);
  const ownsDb = options.db === undefined;
  // Resolved per app (not at import time) so tests can point WEB_DIST_PATH at a fixture.
  const webDist = process.env.WEB_DIST_PATH ?? defaultWebDist;
  // Non-dev builds serve a stable index.html; cache it per app so every navigation does not
  // touch the filesystem. Development keeps reading the file so edits appear on reload.
  let cachedSpaHtml: string | null = null;
  const loadSpaHtml = async (): Promise<string> => {
    if (config.NODE_ENV !== 'development') {
      if (cachedSpaHtml !== null) return cachedSpaHtml;
      const html = await readFile(path.join(webDist, 'index.html'), 'utf8');
      cachedSpaHtml = html;
      return html;
    }
    return readFile(path.join(webDist, 'index.html'), 'utf8');
  };
  const db =
    options.db ??
    (await createDatabase({
      sqlitePath: config.SQLITE_PATH ?? undefined,
      databaseUrl: config.DATABASE_URL ?? undefined,
    }));
  // AD-3: when a dedicated migration role is configured, DDL runs on an owner connection so
  // the runtime role can stay INSERT/SELECT-only on `audit_log`.
  if (config.databaseMigrateUrl) {
    const migrateDb = await createDatabase({ databaseUrl: config.databaseMigrateUrl });
    try {
      await runMigrations(migrateDb);
    } finally {
      await migrateDb.close();
    }
  } else if (!(options.skipMigrations && options.db !== undefined)) {
    await runMigrations(db);
  }
  if (db.dialect === 'sqlite' && config.SQLITE_STARTUP_CHECK) {
    // A structurally damaged file would otherwise serve 500s on the affected tables while
    // /readyz keeps saying ok. Fail fast with the repair path instead.
    const checkStartedAt = Date.now();
    const integrity = await db.integrityCheck();
    if (!integrity.ok) {
      await db.close().catch(() => undefined);
      throw new Error(
        `SQLite database failed PRAGMA quick_check (${integrity.detail ?? integrity.reason}). ` +
          'Stop all writers, keep a copy of the file, then rebuild it with `sqlite3 <db> ".recover" | sqlite3 <new.db>` ' +
          'and compare row counts before swapping it in. Set SQLITE_STARTUP_CHECK=false to bypass this check.',
      );
    }
    logger.info('sqlite_quick_check_ok', { duration_ms: Date.now() - checkStartedAt });
  }
  const repo = new Repo(db, db.dialect, db);
  // AUTH-6: built-in or external ESM identity plugin (validated at startup).
  const identityPlugin = await loadIdentityPlugin(config, logger);
  const identity = identityPlugin ? new IdentityService({ repo, config, logger }) : null;

  const metrics = new Metrics();
  // Bounded per-instance admission: each costly lane gets slots, a wait queue and metrics.
  const workLimits = WorkLimits.create({ metrics, overrides: options.workLimitOverrides });
  const email = new EmailService(config, logger);
  // AD-2: reconciliation notifies affected owners (SMTP, or the plugin when SMTP is off).
  const broker = new Broker();
  const policy = new PolicyService(repo, config, {
    email,
    identityPlugin,
    logger,
    baseUrl: config.baseUrl,
    broker,
  });
  await policy.seedDefaults();
  const auth = new AuthService(repo, config, email, logger, policy);
  const limiter = new RateLimiter();
  auth.setBroker(broker);
  const agents = new AgentRegistry(repo);
  const assetStore = await createAssetStore(config);
  const artifacts = new ArtifactService({
    assetStore,
    repo,
    policy,
    broker,
    logger,
    baseUrl: config.baseUrl,
    // CM-8: publish-time secret scanning (block by default).
    secretScan: { mode: config.SECRET_SCAN_MODE },
  });
  const agentInbox = new AgentInboxService({ repo, artifacts });
  // Personal review inbox: a per-request projection over mentions, proposals, and
  // confirmations; the only persisted state is a viewer's own mention dismissals.
  const reviewInbox = new ReviewInboxService({ repo });
  const sharing = new SharingService({
    repo,
    policy,
    broker,
    email,
    auth,
    logger,
    baseUrl: config.baseUrl,
    config,
  });
  // Version-specific browser checks: measurement only, wired into every effective share.
  const checks = new BrowserCheckService({ repo, policy, config, metrics, logger });
  sharing.setEffectiveShareObserver((artifact) => checks.recordEffectiveShare(artifact));
  // Explicit source pins: declared by editors, independent of the inferred backlink index.
  const dependencies = new DependencyService({ repo, policy });
  // Compact agent handoff: reuses the dependency and check services and applies the same
  // effective-role and artifact-scope predicates as the inboxes on every read.
  const handoff = new HandoffService({ repo, policy, dependencies, config });
  const comments = new CommentService({
    repo,
    policy,
    broker,
    agents,
    email,
    identityPlugin,
    logger,
    baseUrl: config.baseUrl,
    agentCommentHourlyCap: config.AGENT_COMMENT_HOURLY_CAP,
  });
  const pendingEdits = new PendingEditService({ repo, policy, broker, logger });
  // M24: staged edit proposals. The artifact service routes locked agent writes here.
  const proposals = new ProposalService({
    repo,
    policy,
    broker,
    artifacts,
    logger,
    baseUrl: config.baseUrl,
    config,
    metrics,
  });
  const activity = new ActivityService({ repo, policy });
  // M27: every publish re-indexes the artifact's outgoing `curio://` references.
  const backlinks = new BacklinkService({ repo, policy });
  artifacts.setBacklinkSyncer((source, content, files) => backlinks.sync(source, content, files));
  artifacts.setProposalRouter(async (actor, artifact, candidate) => {
    const result = await proposals.create(actor, artifact.slug, {
      base_version: candidate.baseVersion,
      ...(candidate.title ? { title: candidate.title } : {}),
      content: candidate.content ?? undefined,
      ...(candidate.files ? { files: candidate.files } : {}),
      ...(candidate.change_note ? { change_note: candidate.change_note } : {}),
    });
    return { proposalId: result.proposal.id, baseVersion: result.proposal.base_version };
  });
  const assets = new AssetService({ repo, policy, config, logger, assetStore });
  // Opt-in offline visual inspection (Phase 5). The server renders pinned snapshots and
  // delegates Chromium work to the separate hardened inspection worker over the queue.
  const inspection = new InspectionService({
    repo,
    policy,
    config,
    logger,
    artifacts,
    assets,
    vendorDir: () => process.env.VENDOR_DIR ?? vendorDir,
  });
  const inspectionAutomation = new InspectionAutomation({
    repo,
    policy,
    config,
    logger,
    inspection,
  });
  // Automatic post-publish inspection stays fire-and-forget and never affects the write result.
  artifacts.setPublishObserver((event) => inspectionAutomation.schedule(event));
  // AUTH-3: OAuth/CLI logins send the same new-session security alert as browser sessions.
  const clientMetadata = new ClientMetadataService({
    resolver: options.clientMetadataResolver,
    transport: options.clientMetadataTransport,
    now: options.clientMetadataNow,
  });
  const oauth = new OAuthService({ repo, config, logger, email, broker, limiter, clientMetadata });
  const exports = new ExportService({
    repo,
    policy,
    config,
    logger,
    artifacts,
    assetStore,
    gate: workLimits.gate('export'),
    // Read per export so VENDOR_DIR changes apply without a restart in tests.
    vendorDir: () => process.env.VENDOR_DIR ?? vendorDir,
  });
  const confirmations = new ConfirmationService({
    repo,
    policy,
    email,
    limiter,
    logger,
    baseUrl: config.baseUrl,
    elicitationClientAllowlist: config.elicitationClientAllowlist,
  });
  const tokens = new TokenService({ repo, email, logger, broker });
  const folders = new FolderService({ repo, policy, logger, broker });
  const storage = new StorageService({ repo, policy, logger });
  const collab = new CollabService({ repo, policy, broker, logger, config });
  const groups = new GroupService({ repo, broker, policy, logger });
  auth.setGroups(groups);
  const admin = new AdminService({
    repo,
    policy,
    broker,
    email,
    logger,
    baseUrl: config.baseUrl,
    groups,
    backupDir:
      config.BACKUP_DIR ??
      (config.SQLITE_PATH && config.SQLITE_PATH !== ':memory:' ? path.join(path.dirname(config.SQLITE_PATH), 'backups') : null),
  });
  const aiComplete = new AiCompleteService({ repo, policy, config, logger, metrics, gate: workLimits.gate('ai') });
  const connectors = new ConnectorService({ repo, policy, config, logger, gate: workLimits.gate('connector') });
  const retention = new RetentionService({
    repo,
    broker,
    email,
    logger,
    baseUrl: config.baseUrl,
    assetStore,
    retentionDays: config.retentionDays,
    purgeGraceDays: config.RETENTION_PURGE_GRACE_DAYS,
    policy,
    identityPlugin,
  });
  // Background sweeps only run when RETENTION_DAYS is configured (CM-8).
  retention.start();

  // Inventory only. Removing bytes requires an explicit operator request after the grace period.
  const observeOrphans = async (): Promise<void> => {
    try {
      const inventory = await assets.sweepOrphans();
      metrics.gauge('asset_orphan_candidates', inventory.eligible, 'Unreferenced journaled hashes past the grace period.');
      metrics.gauge('asset_orphan_bytes', inventory.bytes, 'Recorded size of eligible orphan candidates, in bytes.');
    } catch {
      logger.warn('asset_inventory_failed');
    }
  };
  if (!options.skipStartupOrphanSweep) await observeOrphans();
  const inventoryTimer = setInterval(() => void observeOrphans(), 3600_000);
  inventoryTimer.unref();

  // Local sign-in mail must expire even on idle installations with artifact retention disabled.
  const pruneMail = () => email.pruneLocalMessages().catch(() => logger.warn('email_sink_cleanup_failed'));
  if (!email.enabled) await pruneMail();
  const mailSweep = email.enabled ? undefined : setInterval(() => void pruneMail(), 60 * 60 * 1000);
  mailSweep?.unref();

  // M28: living dashboards refresh through the same read-only connector guard as view time.
  const refresh = new RefreshService({
    repo,
    policy,
    config,
    logger,
    artifacts,
    connectors,
    storage,
    broker,
    baseUrl: config.baseUrl,
    rateLimitMs: options.refreshRateLimitMs,
  });
  refresh.start();
  artifacts.setConnectorToolsValidator((tools) => connectors.validateDeclaredTools(tools));

  // M23: time-bounded (JIT) grants expire on a timer, closing SSE/Yjs streams within 1 s of
  // the sweep that finds them (AC-6). The sweep interval is operator-configurable.
  const jitSweep = setInterval(() => {
    void sharing.expireActiveGrants().catch((error: unknown) => {
      logger.warn('jit_grant_sweep_failed', { message: (error as Error).message });
    });
    void retention.sweepExpiredArtifacts().catch((error: unknown) => {
      logger.warn('artifact_expiry_sweep_failed', { message: (error as Error).message });
    });
    // HL-2: pending actions past their 24 h TTL are marked expired so they stop appearing as
    // approvable (approval re-checks expiry anyway; this keeps the operator view honest).
    void confirmations.expireStale().catch((error: unknown) => {
      logger.warn('pending_action_expiry_sweep_failed', { message: (error as Error).message });
    });
    // Browser-check runs are version-keyed; drop any whose version row is gone.
    void checks.pruneOrphans().catch((error: unknown) => {
      logger.warn('checks_prune_sweep_failed', { message: (error as Error).message });
    });

  }, config.JIT_GRANT_SWEEP_INTERVAL_MS);
  jitSweep.unref?.();

  // Retention is independent of the high-frequency access revocation timer.
  let sweepingInspection = false;
  const inspectionSweep = config.INSPECTION_ENABLED ? setInterval(() => {
    if (sweepingInspection) return;
    sweepingInspection = true;
    void inspection.sweepRetention().catch(() => {
      logger.warn('inspection_retention_sweep_failed', {});
    }).finally(() => { sweepingInspection = false; });
  }, 60_000) : undefined;
  inspectionSweep?.unref();

  // HL-2 gates (policy-gated agent shares, public links, delete-with-grantees,
  // privileged capabilities on a shared artifact).
  sharing.setGate(confirmations.gate);
  // Zero-SMTP delivery: route invites and HL-2 notices through the plugin when SMTP is off.
  sharing.setIdentityPlugin(identityPlugin);
  confirmations.setIdentityPlugin(identityPlugin);
  artifacts.setCapabilityGate(async (actor, request) => {
    const addedConnectorTools = request.addedConnectorTools ?? [];
    const decision = await confirmations.gate({
      actor,
      kind: 'capability',
      artifact: request.artifact,
      summary: describeCapabilityChange(request),
      payload: {
        action: request.action,
        added: request.added,
        capabilities: request.capabilities,
        connector_tools: request.connectorTools ?? null,
        added_connector_tools: addedConnectorTools,
        ...request.payload,
      },
    });
    if (!decision) return null;
    return {
      id: decision.id,
      confirmation_url: decision.confirmation_url,
      code: decision.code,
      expires_at: decision.expires_at,
    };
  });
  artifacts.setDeleteGate(async (actor, artifact) => {
    const decision = await confirmations.gate({
      actor,
      kind: 'delete',
      artifact,
      summary: `Delete "${artifact.title}" (it still has other grantees)`,
      payload: { action: 'delete', slug: artifact.slug },
    });
    if (!decision) return null;
    return {
      id: decision.id,
      confirmation_url: decision.confirmation_url,
      code: decision.code,
      expires_at: decision.expires_at,
    };
  });

  // Executors run the real action once a human approves.
  confirmations.registerExecutor('share', async (action) => {
    const { emails, groups, role, expires_in_hours, expires_at, never_expires, delivery } = sharePayload(action);
    const owner = await repo.findUserById(action.requestedBy);
    if (!owner || !action.artifactId) throw new ServiceError(400, 'invalid_request', 'Cannot resolve the share request.');
    const artifact = await repo.findArtifactById(action.artifactId);
    if (!artifact) throw new ServiceError(404, 'not_found', 'Artifact no longer exists.');
    const agentActor = {
      ...ANONYMOUS_ACTOR,
      kind: 'agent' as const,
      via: 'agent' as const,
      userId: action.requestedBy,
      email: owner.email,
      user: owner,
      tokenId: action.tokenId,
      clientName: 'agent',
    };
    // Execute as the requesting user; `skipGate` marks the approval as the gate.
    const result = await sharing.invite(
      agentActor,
      artifact.slug,
      {
        emails,
        ...(groups.length > 0 ? { groups } : {}),
        role,
        ...(expires_in_hours !== undefined ? { expires_in_hours } : {}),
        ...(expires_at !== undefined ? { expires_at } : {}),
        ...(never_expires ? { expires_at: null } : {}),
        ...(delivery !== undefined ? { delivery } : {}),
      },
      { skipGate: true },
    );
    return {
      summary: `Shared "${artifact.title}" with ${emails.join(', ')} as ${role}.`,
      details: { results: result.results },
    };
  });

  confirmations.registerExecutor('public_link', async (action) => {
    const owner = await repo.findUserById(action.requestedBy);
    const artifact = action.artifactId ? await repo.findArtifactById(action.artifactId) : undefined;
    if (!owner || !artifact) throw new ServiceError(404, 'not_found', 'Artifact no longer exists.');
    const agentActor = {
      ...ANONYMOUS_ACTOR,
      kind: 'agent' as const,
      via: 'agent' as const,
      userId: owner.id,
      email: owner.email,
      user: owner,
      tokenId: action.tokenId,
      clientName: 'agent',
    };
    await sharing.setPublic(agentActor, artifact.slug, true, { skipGate: true });
    return { summary: `Public link enabled for "${artifact.title}".` };
  });

  confirmations.registerExecutor('delete', async (action) => {
    const owner = await repo.findUserById(action.requestedBy);
    const artifact = action.artifactId ? await repo.findArtifactById(action.artifactId) : undefined;
    if (!owner || !artifact) throw new ServiceError(404, 'not_found', 'Artifact no longer exists.');
    const agentActor = {
      ...ANONYMOUS_ACTOR,
      kind: 'agent' as const,
      via: 'agent' as const,
      userId: owner.id,
      email: owner.email,
      user: owner,
      tokenId: action.tokenId,
      clientName: 'agent',
    };
    // Replay through the artifact service so the approved delete re-checks legal hold and
    // the requester's role, writes the `artifact.deleted` audit row, revokes broker access,
    // and applies the live RETENTION_PURGE_GRACE_DAYS. `skipDeleteGate` marks this approval
    // as the gate (the executor must not queue a second confirmation).
    const result = await artifacts.remove(agentActor, artifact.slug, { skipDeleteGate: true });
    if (!result.deleted) {
      throw new ServiceError(409, 'confirmation_required', 'This delete still requires human confirmation.');
    }
    const purgeNote =
      result.grace_days > 0
        ? `It can be purged after ${result.grace_days} day${result.grace_days === 1 ? '' : 's'}.`
        : 'It is eligible for purge on the next retention sweep.';
    return {
      summary: `Deleted "${artifact.title}". ${result.permanent ? '' : purgeNote}`.trim(),
      details: {
        slug: artifact.slug,
        permanent: result.permanent,
        purge_after: result.purge_after,
        grace_days: result.grace_days,
      },
    };
  });

  /** RT-5: replay the queued version write (with the new capability) after approval. */
  confirmations.registerExecutor('capability', async (action) => {
    const owner = await repo.findUserById(action.requestedBy);
    const artifact = action.artifactId ? await repo.findArtifactById(action.artifactId) : undefined;
    if (!owner || !artifact) throw new ServiceError(404, 'not_found', 'Artifact no longer exists.');
    const agentActor = {
      ...ANONYMOUS_ACTOR,
      kind: 'agent' as const,
      via: 'agent' as const,
      userId: owner.id,
      email: owner.email,
      user: owner,
      tokenId: action.tokenId,
      clientName: 'agent',
    };
    const payload = action.payload;
    const added = Array.isArray(payload.added) ? (payload.added as Capability[]) : [];
    let version: number;
    if (payload.action === 'patch') {
      const input = patchArtifactSchema.parse({
        patches: payload.patches,
        parent_version: payload.parent_version,
        change_note: payload.change_note ?? undefined,
        ...(payload.capabilities ? { capabilities: payload.capabilities } : {}),
        ...(payload.connector_tools ? { connector_tools: payload.connector_tools } : {}),
      });
      const result = await artifacts.patch(agentActor, artifact.slug, input, { skipCapabilityGate: true });
      version = result.version;
    } else {
      const input = updateArtifactSchema.parse({
        ...(payload.title ? { title: payload.title } : {}),
        ...(payload.content ? { content: payload.content } : {}),
        ...(payload.files ? { files: payload.files } : {}),
        capabilities: payload.capabilities,
        ...(payload.connector_tools ? { connector_tools: payload.connector_tools } : {}),
        parent_version: payload.parent_version,
        change_note: payload.change_note ?? undefined,
      });
      const result = await artifacts.update(agentActor, artifact.slug, input, { skipCapabilityGate: true });
      version = result.version;
    }
    return {
      summary: `Added ${added.map((capability) => `"${capability}"`).join(', ') || 'the requested capability'} to "${artifact.title}" as v${version}.`,
      details: { slug: artifact.slug, version, capabilities: payload.capabilities },
    };
  });

  // VS-5 snapshots and ED-3 agent interop: the collab room materializes immutable versions
  // through the same artifact service, and every committed version is mirrored into an
  // active room so open browsers see agent/human writes live.
  collab.setSnapshotWriter(async (artifact, snapshot) => artifacts.commitCollabSnapshot(artifact, snapshot));
  artifacts.setVersionObserver(async (artifact, version) => {
    // Version observers receive the parent row and the payload just committed on top of it.
    await collab.applyAgentVersion({ ...artifact, currentVersion: artifact.currentVersion + 1 }, version);
  });

  const deps: AppDeps = {
    config,
    db,
    repo,
    policy,
    email,
    auth,
    identityPlugin,
    identity,
    artifacts,
    sharing,
    comments,
    confirmations,
    tokens,
    folders,
    storage,
    collab,
    pendingEdits,
    assets,
    oauth,
    exports,
    admin,
    refresh,
    retention,
    agents,
    checks,
    inspection,
    inspectionAutomation,
    dependencies,
    handoff,
    broker,
    limiter,
    logger,
    metrics,
    workLimits,
    startedAt: Date.now(),
    ownsDb,
    readiness: new ReadinessGate(),
  };

  const app = new Hono<AppEnv>();
  // Request id first so every later middleware, service, log line and audit row sees it.
  app.use('*', async (c, next) => {
    const requestId = resolveRequestId(c.req.header(REQUEST_ID_HEADER));
    c.set('requestId', requestId);
    await runWithRequestContext({ requestId }, () => next());
    c.header('X-Request-Id', requestId);
  });
  // Bind this app's transpile admission to every request's async call tree (never a global).
  app.use('*', (_c, next) => runWithTranspileWorkLimit(workLimits.gate('transpile'), () => next()));
  app.use('*', hostGuard(config));
  // O-06/O-07: bounded request bodies on every JSON/form route, compressed responses.
  app.use('*', requestBodyLimits(() => policy.get()));
  app.use('*', responseCompression());

  /**
   * Origin isolation (RD-2): RENDER_ORIGIN may only reach render and vendor routes.
   * `/api/*`, `/auth/*`, and `/mcp` are never exposed there.
   */
  app.use('*', async (c, next) => {
    if (c.get('isRenderHost')) {
      const path = c.req.path;
      const allowed = path.startsWith('/r/') || path.startsWith('/vendor/') || path.startsWith('/assets/');
      if (!allowed) return c.json({ error: 'not_found' }, 404);
    }
    await next();
  });

  // Static and credential-free. Even navigated directly, the response has an opaque origin
  // and contains no artifact bytes. Do not apply this policy to any other app document.
  // Short-lived private caching lets concurrent gallery cards and subsequent artifact views
  // reuse the static shell without repeating the round trip; the inner srcdoc document still
  // carries a fresh policy CSP meta tag on every render.
  app.get('/sandbox/srcdoc-host', async (c) => {
    if (config.renderOrigin) return c.notFound();
    const renderPolicy = buildSrcdocCsp(config, await policy.get());
    c.header('Content-Security-Policy', renderPolicy + "; sandbox allow-scripts; frame-src about:; frame-ancestors " + config.baseUrl);
    c.header('X-Frame-Options', 'SAMEORIGIN');
    c.header('Referrer-Policy', 'no-referrer');
    c.header('X-Content-Type-Options', 'nosniff');
    c.header('Cache-Control', 'private, max-age=60');
    return c.html(SRCDOC_HOST);
  });

  app.use('*', resolveActorMiddleware({
    config,
    repo,
    auth,
    tokens,
    identityPlugin,
    identity,
    peerResolver: options.peerResolver,
  }));

  app.use('*', async (c, next) => {
    const start = Date.now();
    await next();
    metrics.increment('http_requests');
    if (c.res.status >= 500) metrics.increment('http_5xx');
    logger.debug('request', {
      method: c.req.method,
      path: c.req.path,
      status: c.res.status,
      duration_ms: Date.now() - start,
      render_host: c.get('isRenderHost'),
    });
  });

  // Security headers for app-origin HTML responses (never for artifact content routes).
  app.use('*', async (c, next) => {
    await next();
    if (c.get('isRenderHost')) return;
    // Asset responses set their own locked-down CSP (`default-src 'none'`); keep it.
    if (!c.res.headers.has('content-security-policy')) {
      c.header('Content-Security-Policy', buildAppCsp(config));
    }
    c.header('X-Content-Type-Options', 'nosniff');
    // Preserve explicit route-level Referrer-Policy (e.g. no-referrer on /auth/verify & /r/*).
    // Default to same-origin on the app shell so Safari/WebKit does not strip Origin to "null"
    // on same-origin HTML <form method="POST"> submissions (/oauth/authorize, /device), while
    // still sending zero Referer cross-origin.
    if (!c.res.headers.has('referrer-policy')) {
      c.header('Referrer-Policy', 'same-origin');
    }
    c.header('X-Frame-Options', 'DENY');
  });

  app.route('/', healthRoutes({
    repo,
    config,
    startedAt: deps.startedAt,
    metrics: () => metrics.snapshot(),
    admin,
    readiness: deps.readiness,
  }));
  app.route('/', authRoutes({ config, repo, auth, email, policy, limiter, logger, identityPlugin }));
  // Portable import commits directly through its own transaction (not ArtifactService mutations),
  // so observe a successful response to schedule optional automatic inspection without adding
  // any work to the import transaction or blocking the response.
  app.use('/api/v1/artifacts/import', async (c, next) => {
    await next();
    if (c.res.status !== 201) return;
    try {
      const body = (await c.res.clone().json()) as {
        slug?: unknown;
        version?: unknown;
        content_sha256?: unknown;
      };
      const actor = c.get('actor');
      if (
        typeof body?.slug === 'string' &&
        typeof body.version === 'number' &&
        typeof body.content_sha256 === 'string'
      ) {
        inspectionAutomation.schedule({
          slug: body.slug,
          version: body.version,
          contentSha256: body.content_sha256,
          actor: actor?.userId ? actor : null,
        });
      }
    } catch {
      // Observation is best-effort and must never affect the already-sent import response.
    }
  });

  app.route('/', apiRoutes({
    config,
    repo,
    auth,
    email,
    artifacts,
    sharing,
    comments,
    confirmations,
    tokens,
    folders,
    storage,
    collab,
    pendingEdits,
    assets,
    exports,
    exportGate: workLimits.gate('export'),
    policy,
    limiter,
    logger,
    agents,
    agentInbox,
    reviewInbox,
    checks,
    inspection,
    broker,
    readiness: deps.readiness,
    aiComplete,
    connectors,
    proposals,
    activity,
    backlinks,
    refresh,
    dependencies,
  }));
  app.route('/', adminRoutes({ admin, assets, connectors, groups, repo, retention }));
  app.route(
    '/',
    scimRoutes({ repo, auth, admin, groups, logger, baseUrl: config.baseUrl }),
  );
  app.route('/', oauthRoutes({ config, oauth }));
  app.route('/', mcpRoutes({
    config,
    repo,
    policy,
    artifacts,
    sharing,
    comments,
    confirmations,
    broker,
    storage,
    pendingEdits,
    exports,
    proposals,
    checks,
    inspection,
    handoff,
    logger,
  }, {
    readiness: deps.readiness,
    metrics,
    ...(options.mcpLimits ? { limits: options.mcpLimits } : {}),
  }));
  app.route('/', eventsRoutes({ repo, policy, broker, readiness: deps.readiness, keepaliveMs: config.SSE_KEEPALIVE_MS }));
  app.route('/', signedRenderRoutes({ config, repo, policy, assets }));
  app.use('/r/*', renderOriginOnly(config));
  app.route('/', renderRoutes({ config, repo, policy, assets }));

  // Vendor libraries are always served locally (works in srcdoc fallback too) (RD-4).
  const vendorManifest = loadVendorManifest(vendorDir);
  app.use('/vendor/*', async (c, next) => {
    // A page from another release (mid-upgrade) must not cache these bytes under its hash.
    if (parseVendorRequest(c.req.path, vendorManifest).version === 'other') {
      c.header('Cache-Control', 'no-store');
      return c.json({ error: 'not_found' }, 404);
    }
    await next();
  });
  app.use(
    '/vendor/*',
    serveStatic({
      root: vendorDir,
      rewriteRequestPath: (path) => parseVendorRequest(path, vendorManifest).path.replace(/^\/vendor/, ''),
      onFound: (path, c) => {
        const requested = parseVendorRequest(c.req.path, vendorManifest);
        // Hash-less library URLs change meaning on upgrade, so they are only kept briefly.
        const changesOnUpgrade =
          requested.version === 'none' && vendorManifest?.files?.[requested.path.replace('/vendor/', '')] !== undefined;
        if (path.endsWith('.woff2')) c.header('Content-Type', 'font/woff2');
        else if (path.endsWith('.woff')) c.header('Content-Type', 'font/woff');
        else if (path.endsWith('.ttf')) c.header('Content-Type', 'font/ttf');
        if (
          path.endsWith('.js') ||
          path.endsWith('.css') ||
          path.endsWith('.woff2') ||
          path.endsWith('.woff') ||
          path.endsWith('.ttf') ||
          path.endsWith('.svg')
        ) {
          c.header('Cache-Control', changesOnUpgrade ? 'public, max-age=3600' : 'public, max-age=31536000, immutable');
        }
        c.header('Cross-Origin-Resource-Policy', 'cross-origin');
        // SAFETY: /vendor/* serves only public, pinned library assets (no user content, no
        // cookies, no credentials). Sandboxed iframes have an opaque origin, so their ES
        // module fetches are cross-origin and require CORS. No Allow-Credentials header is
        // emitted, so a wildcard cannot expose per-user data to another site. Echoing a
        // fixed origin instead would break `sandbox="allow-scripts"` frames (Origin: null).
        // pi-lens-ignore: cors-wildcard -- static public vendor bundle, never credentialed
        c.header('Access-Control-Allow-Origin', '*');
        c.header('X-Content-Type-Options', 'nosniff');
      },
    }),
  );

  // Web application (WEB-1..WEB-8): static assets + SPA deep-link fallback.
  // Only our own bundle is ever served as text/html from BASE_URL.
  const serveSpaShell = async (c: Context<AppEnv>) => {
    // RENDER_ORIGIN only ever serves render documents, the vendor bundle, and build assets;
    // its catch-all must never return the app shell (RD-2).
    if (c.get('isRenderHost') || !servesSpaShell(c.req.path)) {
      return c.json({ error: 'not_found' }, 404);
    }
    try {
      const html = await loadSpaHtml();
      c.header('Content-Type', 'text/html; charset=utf-8');
      c.header('Cache-Control', 'no-store');
      return c.body(html);
    } catch {
      return c.json(
        {
          error: 'web_build_missing',
          message: 'The web app has not been built. Run `pnpm --filter @curio/web build` (or `pnpm build`).',
        },
        503,
      );
    }
  };
  // Root and the literal index path use the same cached shell rather than serveStatic's
  // uncached index.html fallback, keeping Cache-Control: no-store on every navigation.
  app.get('/', serveSpaShell);
  app.get('/index.html', serveSpaShell);
  app.use(
    '/*',
    serveStatic({
      root: webDist,
      onFound: (filePath, c) => {
        if (c.req.path === '/skills/SKILL.md' || c.req.path === '/skills/curio.zip') {
          const archive = c.req.path.endsWith('.zip');
          c.header('Content-Type', archive ? 'application/zip' : 'text/markdown; charset=utf-8');
          c.header('Content-Disposition', archive ? 'attachment; filename="curio.zip"' : 'attachment; filename="SKILL.md"');
          c.header('X-Content-Type-Options', 'nosniff');
          c.header('Cache-Control', 'no-cache');
          return;
        }
        // Content-hashed Vite chunks under `/assets/*` are immutable for 1 year.
        if (c.req.path.startsWith('/assets/')) {
          c.header('Cache-Control', 'public, max-age=31536000, immutable');
        } else if (filePath.endsWith('.svg') || filePath.endsWith('.webmanifest') || filePath.endsWith('.js')) {
          c.header('Cache-Control', 'public, max-age=3600');
        }
      },
    }),
  );
  app.get('*', serveSpaShell);

  app.notFound((c) => c.json({ error: 'not_found' }, 404));
  app.onError((err, c) => {
    if (err instanceof ServiceError) {
      // Rate limits (HL-4, AUTH-4) and retryable 503/504s answer with Retry-After alongside the JSON payload.
      const retryAfter = err.details?.retry_after;
      if ((err.status === 429 || err.status === 503 || err.status === 504) && typeof retryAfter === 'number') {
        c.header('Retry-After', String(retryAfter));
      }
      return c.json({ error: err.code, message: err.message, ...(err.details ?? {}) }, err.status as 400);
    }
    logger.error('unhandled_error', { message: err.message, path: c.req.path });
    // The id lets a user quote something an operator can grep for without exposing the stack.
    return c.json({ error: 'internal_error', request_id: c.get('requestId') }, 500);
  });

  if (!options.skipPostgresBus && db.dialect === 'postgres' && config.databaseUrl) {
    await broker.attachPostgresBus(config.databaseUrl, logger);
  }

  return {
    app,
    deps,
    close: async () => {
      retention.stop();
      refresh.stop();
      clearInterval(jitSweep);
      clearInterval(inspectionSweep);
      clearInterval(mailSweep);
      clearInterval(inventoryTimer);
      await broker.close();
      if (ownsDb) await db.close();
    },
  };
}

const isMain = process.argv[1] !== undefined && import.meta.url === `file://${process.argv[1]}`;

if (isMain) {
  const config = loadConfig();
  const logger = createLogger(config.LOG_LEVEL);
  const curio = await createApp({ config, logger });
  // Imported lazily so tests that only build the Hono app never open a socket.
  const { createCurioServer } = await import('./server.js');
  const server = createCurioServer(curio);
  server.listen(config.PORT, config.host, () => {
    logger.info('server_started', {
      url: config.baseUrl,
      port: config.PORT,
      host: config.host,
      render_origin: config.renderOrigin ?? null,
      dialect: curio.deps.db.dialect,
      auth_mode: config.AUTH_MODE,
    });
    if (config.sessionSecretEphemeral) {
      logger.warn('ephemeral_session_secret', {
        detail: 'SESSION_SECRET was auto-generated; sessions will not survive restarts.',
      });
    }
  });

  const shutdown = async (signal: string): Promise<void> => {
    logger.info('shutdown_started', { signal });
    try {
      const result = await shutdownCurio(curio, server, { logger });
      logger.info('shutdown_complete', { signal, ...result });
      process.exit(0);
    } catch (error) {
      logger.error('shutdown_failed', { signal, message: (error as Error).message });
      process.exit(1);
    }
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}
