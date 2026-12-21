/**
 * Drizzle schema definitions for the SQLite dialect (Phase 1 + Phase 2 tables).
 * Mirrors db/migrations/sqlite/*.sql — migrations are the source of truth at runtime.
 */

import { integer, primaryKey, sqliteTable, text, uniqueIndex, index, unique } from 'drizzle-orm/sqlite-core';

export const assetBlobCandidates = sqliteTable('asset_blob_candidates', {
  sha256: text('sha256').primaryKey(),
  generation: text('generation').notNull(),
  writers: integer('writers').notNull().default(0),
  bytes: integer('bytes').notNull(),
  touchedAt: integer('touched_at').notNull(),
}, (t) => [index('asset_blob_candidates_age').on(t.touchedAt, t.sha256)]);

export const users = sqliteTable('users', {
  id: text('id').primaryKey(),
  email: text('email').notNull().unique(),
  displayName: text('display_name'),
  createdAt: integer('created_at').notNull(),
  lastSeenAt: integer('last_seen_at'),
  isOperator: integer('is_operator').notNull().default(0),
  commentNotifications: integer('comment_notifications').notNull().default(0),
  deactivatedAt: integer('deactivated_at'),
});

export const userAliases = sqliteTable(
  'user_aliases',
  {
    email: text('email').primaryKey(),
    userId: text('user_id').notNull(),
    verifiedAt: integer('verified_at').notNull(),
  },
  (table) => [index('idx_user_aliases_user').on(table.userId)],
);

export const sessions = sqliteTable(
  'sessions',
  {
    id: text('id').primaryKey(),
    userId: text('user_id').notNull(),
    tokenHash: text('token_hash').notNull().unique(),
    createdAt: integer('created_at').notNull(),
    lastSeenAt: integer('last_seen_at').notNull(),
    expiresAt: integer('expires_at').notNull(),
    revokedAt: integer('revoked_at'),
    userAgent: text('user_agent'),
    ip: text('ip'),
    /** AUTH-3: how the session was established (`magic_link`, `oidc`, `local`); null before 0032. */
    authMethod: text('auth_method'),
  },
  (table) => [index('idx_sessions_user').on(table.userId)],
);

export const magicLinks = sqliteTable(
  'magic_links',
  {
    id: text('id').primaryKey(),
    email: text('email').notNull(),
    purpose: text('purpose').notNull(),
    artifactId: text('artifact_id'),
    role: text('role'),
    tokenHash: text('token_hash').notNull().unique(),
    expiresAt: integer('expires_at').notNull(),
    usedAt: integer('used_at'),
    createdBy: text('created_by'),
    createdAt: integer('created_at').notNull(),
  },
  (table) => [index('idx_magic_links_lookup').on(table.email, table.purpose, table.artifactId)],
);

export const apiTokens = sqliteTable(
  'api_tokens',
  {
    id: text('id').primaryKey(),
    userId: text('user_id').notNull(),
    kind: text('kind').notNull().default('static'),
    name: text('name').notNull(),
    prefix: text('prefix').notNull(),
    tokenHash: text('token_hash').notNull().unique(),
    scopesJson: text('scopes_json').notNull(),
    artifactScopeJson: text('artifact_scope_json'),
    lastMcpCheckAt: integer('last_mcp_check_at'),
    createdAt: integer('created_at').notNull(),
    lastUsedAt: integer('last_used_at'),
    expiresAt: integer('expires_at'),
    revokedAt: integer('revoked_at'),
  },
  (table) => [index('idx_api_tokens_user').on(table.userId)],
);

export const pendingActions = sqliteTable(
  'pending_actions',
  {
    id: text('id').primaryKey(),
    kind: text('kind').notNull(),
    artifactId: text('artifact_id'),
    payloadJson: text('payload_json').notNull(),
    code: text('code').notNull(),
    requestedBy: text('requested_by').notNull(),
    tokenId: text('token_id'),
    expiresAt: integer('expires_at').notNull(),
    resolvedAt: integer('resolved_at'),
    resolvedBy: text('resolved_by'),
    resolution: text('resolution'),
  },
  (table) => [
    index('idx_pending_actions_requested_by').on(table.requestedBy, table.resolvedAt),
    index('idx_pending_actions_artifact').on(table.artifactId, table.resolvedAt),
  ],
);

export const artifacts = sqliteTable(
  'artifacts',
  {
    id: text('id').primaryKey(),
    slug: text('slug').notNull().unique(),
    ownerId: text('owner_id').notNull(),
    type: text('type').notNull(),
    title: text('title').notNull(),
    icon: text('icon'),
    description: text('description'),
    capabilitiesJson: text('capabilities_json').notNull().default('[]'),
    storageMode: text('storage_mode'),
    connectorToolsJson: text('connector_tools_json').notNull().default('[]'),
    legalHold: integer('legal_hold').notNull().default(0),
    legalHoldReason: text('legal_hold_reason'),
    embedEnabled: integer('embed_enabled').notNull().default(0),
    publicNoticeEnabled: integer('public_notice_enabled').notNull().default(1),
    focusModeDefault: integer('focus_mode_default').notNull().default(0),
    public: integer('public').notNull().default(0),
    agentShareLock: integer('agent_share_lock').notNull().default(0),
    sessionId: text('session_id'),
    forkedFrom: text('forked_from'),
    folderId: text('folder_id'),
    forkingDisabled: integer('forking_disabled').notNull().default(0),
    currentVersion: integer('current_version').notNull().default(1),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
    deletedAt: integer('deleted_at'),
    purgeAfter: integer('purge_after'),
  },
  (table) => [
    index('idx_artifacts_owner').on(table.ownerId, table.deletedAt, table.updatedAt),
    index('idx_artifacts_session').on(table.sessionId, table.updatedAt),
  ],
);

export const artifactVersions = sqliteTable(
  'artifact_versions',
  {
    id: text('id').primaryKey(),
    artifactId: text('artifact_id').notNull(),
    version: integer('version').notNull(),
    title: text('title').notNull(),
    type: text('type').notNull(),
    language: text('language'),
    content: text('content'),
    filesJson: text('files_json'),
    compiledJs: text('compiled_js'),
    contentSha256: text('content_sha256').notNull(),
    byteSize: integer('byte_size').notNull(),
    capabilitiesJson: text('capabilities_json').notNull().default('[]'),
    changeNote: text('change_note'),
    createdBy: text('created_by'),
    createdVia: text('created_via').notNull(),
    sessionId: text('session_id'),
    createdAt: integer('created_at').notNull(),
  },
  (table) => [uniqueIndex('uq_artifact_versions').on(table.artifactId, table.version)],
);

export const comments = sqliteTable(
  'comments',
  {
    id: text('id').primaryKey(),
    artifactId: text('artifact_id').notNull(),
    anchorKind: text('anchor_kind'),
    anchorJson: text('anchor_json'),
    version: integer('version').notNull(),
    authorId: text('author_id').notNull(),
    authorVia: text('author_via').notNull(),
    agentName: text('agent_name'),
    parentId: text('parent_id'),
    body: text('body').notNull(),
    createdAt: integer('created_at').notNull(),
    resolvedAt: integer('resolved_at'),
  },
  (table) => [index('idx_comments_artifact').on(table.artifactId, table.createdAt)],
);

export const grants = sqliteTable(
  'grants',
  {
    id: text('id').primaryKey(),
    artifactId: text('artifact_id').notNull(),
    folderId: text('folder_id'),
    principalKind: text('principal_kind').notNull().default('email'),
    principal: text('principal').notNull(),
    role: text('role').notNull(),
    status: text('status').notNull(),
    invitedBy: text('invited_by'),
    invitedAt: integer('invited_at').notNull(),
    acceptedAt: integer('accepted_at'),
    expiresAt: integer('expires_at'),
  },
  (table) => [
    uniqueIndex('uq_grants_principal').on(table.artifactId, table.principalKind, table.principal),
    index('idx_grants_principal').on(table.principal, table.status),
  ],
);

export const auditLog = sqliteTable(
  'audit_log',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    ts: integer('ts').notNull(),
    actorType: text('actor_type').notNull(),
    actorId: text('actor_id'),
    action: text('action').notNull(),
    artifactId: text('artifact_id'),
    targetEmail: text('target_email'),
    ip: text('ip'),
    userAgent: text('user_agent'),
    sessionId: text('session_id'),
    detailsJson: text('details_json'),
    prevHash: text('prev_hash').notNull(),
  },
  (table) => [index('idx_audit_log_ts').on(table.ts)],
);

export const settings = sqliteTable('settings', {
  key: text('key').primaryKey(),
  valueJson: text('value_json').notNull(),
  updatedBy: text('updated_by'),
  updatedAt: integer('updated_at').notNull(),
});

/* ----------------------- Phase 2: folders, stars, tags ----------------------- */

export const folders = sqliteTable(
  'folders',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    parentId: text('parent_id'),
    ownerId: text('owner_id').notNull(),
    createdAt: integer('created_at').notNull(),
  },
  (table) => [
    index('idx_folders_owner').on(table.ownerId, table.createdAt),
    index('idx_folders_parent').on(table.parentId),
  ],
);

export const folderGrants = sqliteTable(
  'folder_grants',
  {
    id: text('id').primaryKey(),
    folderId: text('folder_id').notNull(),
    principalKind: text('principal_kind').notNull().default('email'),
    principal: text('principal').notNull(),
    role: text('role').notNull(),
    status: text('status').notNull(),
    invitedBy: text('invited_by'),
    invitedAt: integer('invited_at').notNull(),
    expiresAt: integer('expires_at'),
  },
  (table) => [
    uniqueIndex('uq_folder_grants_principal').on(table.folderId, table.principalKind, table.principal),
    index('idx_folder_grants_principal').on(table.principal, table.status),
  ],
);

export const artifactStars = sqliteTable(
  'artifact_stars',
  {
    userId: text('user_id').notNull(),
    artifactId: text('artifact_id').notNull(),
    createdAt: integer('created_at').notNull(),
  },
  (table) => [index('idx_artifact_stars_user').on(table.userId, table.createdAt)],
);

export const artifactTags = sqliteTable(
  'artifact_tags',
  {
    artifactId: text('artifact_id').notNull(),
    tag: text('tag').notNull(),
    createdAt: integer('created_at').notNull(),
  },
  (table) => [index('idx_artifact_tags_tag').on(table.tag)],
);

/* --------------------- Phase 3: external identities -------------------- */

export const externalIdentities = sqliteTable(
  'external_identities',
  {
    provider: text('provider').notNull(),
    externalId: text('external_id').notNull(),
    userId: text('user_id').notNull(),
    email: text('email').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (table) => [index('idx_external_identities_user').on(table.userId)],
);

/* -------------------------- Phase 3: AI budgets ------------------------- */

export const aiUsageDaily = sqliteTable('ai_usage_daily', {
  userId: text('user_id').notNull(),
  dayUtc: text('day_utc').notNull(),
  tokensUsed: integer('tokens_used').notNull().default(0),
  updatedAt: integer('updated_at').notNull(),
});

/* -------------------------- Phase 3: connectors ------------------------- */

export const connectors = sqliteTable(
  'connectors',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull().unique(),
    url: text('url').notNull(),
    authKind: text('auth_kind').notNull(),
    authSecretRef: text('auth_secret_ref'),
    allowedToolsJson: text('allowed_tools_json').notNull(),
    enabled: integer('enabled').notNull().default(1),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (table) => [index('idx_connectors_enabled').on(table.enabled)],
);

/* ---------------------------- Phase 3: groups --------------------------- */

export const groups = sqliteTable(
  'groups',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull().unique(),
    externalId: text('external_id').unique(),
    source: text('source').notNull().default('local'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (table) => [index('idx_groups_source').on(table.source)],
);

export const groupMembers = sqliteTable(
  'group_members',
  {
    groupId: text('group_id').notNull(),
    userId: text('user_id').notNull(),
    addedAt: integer('added_at').notNull(),
  },
  (table) => [index('idx_group_members_user').on(table.userId)],
);

export const scimTokens = sqliteTable('scim_tokens', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  prefix: text('prefix').notNull(),
  tokenHash: text('token_hash').notNull().unique(),
  createdBy: text('created_by'),
  createdAt: integer('created_at').notNull(),
  lastUsedAt: integer('last_used_at'),
  revokedAt: integer('revoked_at'),
});

/* --------------------- Phase 4: edit proposals (M24) --------------------- */

export const editProposals = sqliteTable(
  'edit_proposals',
  {
    id: text('id').primaryKey(),
    artifactId: text('artifact_id').notNull(),
    baseVersion: integer('base_version').notNull(),
    title: text('title').notNull(),
    summary: text('summary'),
    content: text('content'),
    filesJson: text('files_json'),
    compiledJs: text('compiled_js'),
    contentSha256: text('content_sha256').notNull(),
    byteSize: integer('byte_size').notNull(),
    status: text('status').notNull().default('open'),
    authorId: text('author_id').notNull(),
    authorVia: text('author_via').notNull(),
    createdAt: integer('created_at').notNull(),
    resolvedBy: text('resolved_by'),
    resolvedAt: integer('resolved_at'),
    rejectionReason: text('rejection_reason'),
    mergedVersion: integer('merged_version'),
    /** 0037: original ordered hunks; null for content/files proposals and pre-0037 rows (never reapplied). */
    patchesJson: text('patches_json'),
    /** 0037: the proposal this one explicitly revises or reapplies, when linked. */
    predecessorId: text('predecessor_id'),
    /** 0037: `revision` or `reapply`; set together with `predecessorId`. */
    linkKind: text('link_kind'),
  },
  (table) => [
    index('idx_edit_proposals_artifact').on(table.artifactId, table.status, table.createdAt),
    index('idx_edit_proposals_predecessor').on(table.predecessorId),
  ],
);

/* ---------------- Phase 4: comment reactions & mentions (M25) ------------ */

export const commentReactions = sqliteTable('comment_reactions', {
  commentId: text('comment_id').notNull(),
  userId: text('user_id').notNull(),
  emoji: text('emoji').notNull(),
  createdAt: integer('created_at').notNull(),
});

export const commentMentions = sqliteTable('comment_mentions', {
  commentId: text('comment_id').notNull(),
  principalKind: text('principal_kind').notNull(),
  principal: text('principal').notNull(),
});

/* ------------- Personal review inbox: per-user mention dismissals ---------- */

export const inboxMentionDismissals = sqliteTable(
  'inbox_mention_dismissals',
  {
    userId: text('user_id').notNull(),
    commentId: text('comment_id').notNull(),
    dismissedAt: integer('dismissed_at').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.userId, table.commentId] }),
    index('idx_inbox_mention_dismissals_comment').on(table.commentId),
  ],
);

/* ---------------- Phase 4: templates & backlinks (M27) ------------------ */

export const artifactLinks = sqliteTable(
  'artifact_links',
  {
    sourceArtifactId: text('source_artifact_id').notNull(),
    targetSlug: text('target_slug').notNull(),
    createdAt: integer('created_at').notNull(),
  },
  (table) => [index('idx_artifact_links_target').on(table.targetSlug)],
);

/* ------------------ Phase 4: living refresh (M28) ---------------------- */

export const artifactRefreshSchedules = sqliteTable(
  'artifact_refresh_schedules',
  {
    artifactId: text('artifact_id').primaryKey(),
    connectorTool: text('connector_tool').notNull(),
    argsJson: text('args_json').notNull().default('{}'),
    targetKind: text('target_kind').notNull(),
    targetKey: text('target_key').notNull(),
    intervalSeconds: integer('interval_seconds').notNull().default(0),
    enabled: integer('enabled').notNull().default(1),
    lastRunAt: integer('last_run_at'),
    lastSuccessAt: integer('last_success_at'),
    lastStatus: text('last_status'),
    lastError: text('last_error'),
    nextRunAt: integer('next_run_at'),
    consecutiveFailures: integer('consecutive_failures').notNull().default(0),
    createdBy: text('created_by'),
    updatedAt: integer('updated_at').notNull(),
  },
  (table) => [index('idx_refresh_next_run_at').on(table.nextRunAt)],
);

/* ---------------- Always-on connected agent registry -------------------- */

export const connectedAgents = sqliteTable(
  'connected_agents',
  {
    userId: text('user_id').notNull(),
    handleLower: text('handle_lower').notNull(),
    handle: text('handle').notNull(),
    runner: text('runner').notNull(),
    description: text('description'),
    catchAll: integer('catch_all').notNull().default(0),
    tokenId: text('token_id'),
    tokenName: text('token_name'),
    instanceId: text('instance_id'),
    model: text('model'),
    host: text('host'),
    activeRuns: integer('active_runs').notNull().default(0),
    daemonVersion: text('daemon_version'),
    firstSeenAt: integer('first_seen_at').notNull(),
    lastSeenAt: integer('last_seen_at').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.userId, table.handleLower] }),
    index('idx_connected_agents_last_seen').on(table.lastSeenAt),
  ],
);

/* ---------------- Agent run summaries (Live agent step feed) ------------ */

/** Latest run summary per (comment, agent handle); the live step feed itself is ephemeral. */
export const agentRuns = sqliteTable(
  'agent_runs',
  {
    id: text('id').primaryKey(),
    artifactId: text('artifact_id').notNull(),
    commentId: text('comment_id').notNull(),
    handle: text('handle').notNull(),
    status: text('status').notNull(),
    startedAt: integer('started_at').notNull(),
    endedAt: integer('ended_at').notNull(),
    durationMs: integer('duration_ms').notNull(),
    stepCount: integer('step_count').notNull().default(0),
    error: text('error'),
    model: text('model'),
    inputTokens: integer('input_tokens'),
    outputTokens: integer('output_tokens'),
    cacheReadTokens: integer('cache_read_tokens'),
  },
  (table) => [
    uniqueIndex('idx_agent_runs_comment_handle').on(table.commentId, table.handle),
    index('idx_agent_runs_artifact').on(table.artifactId),
  ],
);

/* -------- Version-specific browser checks (desktop + mobile findings) -------- */

/** One reviewer-browser run for one exact version; `viewportsJson` holds enums and positions only. */
export const artifactCheckRuns = sqliteTable(
  'artifact_check_runs',
  {
    id: text('id').primaryKey(),
    artifactId: text('artifact_id').notNull(),
    version: integer('version').notNull(),
    status: text('status').notNull(),
    recordedAt: integer('recorded_at').notNull(),
    recordedBy: text('recorded_by').notNull(),
    viewportsJson: text('viewports_json').notNull(),
  },
  (table) => [index('idx_artifact_check_runs_version').on(table.artifactId, table.version, table.recordedAt)],
);

/** Content-free correction-before-share measurement, one row per failed (artifact, version). */
export const artifactCheckOutcomes = sqliteTable(
  'artifact_check_outcomes',
  {
    artifactId: text('artifact_id').notNull(),
    failedVersion: integer('failed_version').notNull(),
    resolution: text('resolution').notNull(),
    resolvedAt: integer('resolved_at').notNull(),
    passingVersion: integer('passing_version'),
    correctedAfterShareAt: integer('corrected_after_share_at'),
  },
  (table) => [primaryKey({ columns: [table.artifactId, table.failedVersion] })],
);

/* -------- Proposal-scoped browser checks (startup findings on one staged proposal) -------- */

/** One reviewer-browser run recorded on one staged proposal; `viewportsJson` holds enums and positions only. */
export const editProposalCheckRuns = sqliteTable(
  'edit_proposal_check_runs',
  {
    id: text('id').primaryKey(),
    proposalId: text('proposal_id').notNull(),
    artifactId: text('artifact_id').notNull(),
    status: text('status').notNull(),
    recordedAt: integer('recorded_at').notNull(),
    recordedBy: text('recorded_by').notNull(),
    viewportsJson: text('viewports_json').notNull(),
  },
  (table) => [
    index('idx_edit_proposal_check_runs_proposal').on(table.proposalId, table.recordedAt),
    index('idx_edit_proposal_check_runs_artifact').on(table.artifactId),
  ],
);

/** Content-free, distinct outcome per (original proposal, kind): corrected by a linked revision, or reapplied. */
export const editProposalCheckOutcomes = sqliteTable(
  'edit_proposal_check_outcomes',
  {
    artifactId: text('artifact_id').notNull(),
    proposalId: text('proposal_id').notNull(),
    kind: text('kind').notNull(),
    resolvedAt: integer('resolved_at').notNull(),
    successorId: text('successor_id').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.proposalId, table.kind] }),
    index('idx_edit_proposal_check_outcomes_artifact').on(table.artifactId),
  ],
);

/* ------------- Automated inspection summaries & claims (0044) ------------- */

/** One sanitized automated inspection summary per exact published version/hash and viewport key. */
export const artifactInspectionSummaries = sqliteTable(
  'artifact_inspection_summaries',
  {
    artifactId: text('artifact_id').notNull(),
    version: integer('version').notNull(),
    contentSha256: text('content_sha256').notNull(),
    viewportKey: text('viewport_key').notNull(),
    jobId: text('job_id').notNull(),
    trigger: text('trigger').notNull(),
    status: text('status').notNull(),
    recordedAt: integer('recorded_at').notNull(),
    expiresAt: integer('expires_at').notNull(),
    summaryJson: text('summary_json').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.artifactId, table.version, table.contentSha256, table.viewportKey] }),
    index('idx_artifact_inspection_summaries_version').on(table.artifactId, table.version, table.recordedAt),
    index('idx_artifact_inspection_summaries_expires').on(table.expiresAt),
  ],
);

/** Expiring dedupe claim for automatic inspection scheduling, one per exact published source. */
export const artifactInspectionClaims = sqliteTable(
  'artifact_inspection_claims',
  {
    artifactId: text('artifact_id').notNull(),
    version: integer('version').notNull(),
    contentSha256: text('content_sha256').notNull(),
    trigger: text('trigger').notNull(),
    claimId: text('claim_id').notNull(),
    claimedAt: integer('claimed_at').notNull(),
    expiresAt: integer('expires_at').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.artifactId, table.version, table.contentSha256] }),
    index('idx_artifact_inspection_claims_expires').on(table.expiresAt),
  ],
);

/* ------------- Explicit source pins (dependent → source id + version) ------------- */

/** One editor-declared pin of an exact source version; `artifactId` is the dependent. */
export const artifactDependencies = sqliteTable(
  'artifact_dependencies',
  {
    id: text('id').primaryKey(),
    artifactId: text('artifact_id').notNull(),
    sourceArtifactId: text('source_artifact_id').notNull(),
    sourceVersion: integer('source_version').notNull(),
    declaredBy: text('declared_by').notNull(),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (table) => [
    unique('uq_artifact_dependencies_pair').on(table.artifactId, table.sourceArtifactId),
    index('idx_artifact_dependencies_source').on(table.sourceArtifactId),
  ],
);

/* ------------- Optional 24-hour idempotency for retried mutations ------------- */

/** One minimal replay reference per (principal, operation, key); content-free by design. */
export const idempotencyRecords = sqliteTable(
  'idempotency_records',
  {
    principalId: text('principal_id').notNull(),
    operation: text('operation').notNull(),
    key: text('idempotency_key').notNull(),
    inputHash: text('input_hash').notNull(),
    target: text('target'),
    referenceJson: text('reference_json').notNull(),
    createdAt: integer('created_at').notNull(),
    expiresAt: integer('expires_at').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.principalId, table.operation, table.key] }),
    index('idx_idempotency_records_expires').on(table.expiresAt),
  ],
);
