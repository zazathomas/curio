/**
 * Domain types shared by the repository, services, routes, and MCP handlers.
 * Booleans are normalized to real booleans and timestamps to epoch milliseconds
 * regardless of dialect.
 */

import type { Capability, InspectSummary, PatchHunk } from '@curio/shared';

export interface User {
  id: string;
  email: string;
  displayName: string | null;
  createdAt: number;
  lastSeenAt: number | null;
  isOperator: boolean;
  /** EM-2 opt-in: receive metadata-only comment notification emails. */
  commentNotifications: boolean;
  /** Durable deactivation (SCIM `active: false`); null while the account may sign in. */
  deactivatedAt: number | null;
}

/** A provider subject bound to a Curio user (AUTH-6 `external_identities`). */
export interface ExternalIdentity {
  provider: string;
  externalId: string;
  userId: string;
  email: string;
  updatedAt: number;
}

export interface UserAlias {
  email: string;
  userId: string;
  verifiedAt: number;
}

export type MagicLinkPurpose = 'signin' | 'invite' | 'alias';

export interface MagicLink {
  id: string;
  email: string;
  purpose: MagicLinkPurpose;
  artifactId: string | null;
  role: string | null;
  tokenHash: string;
  expiresAt: number;
  usedAt: number | null;
  createdBy: string | null;
  createdAt: number;
}

/** AUTH-3: the sign-in path that established a session. */
export type SessionAuthMethod = 'magic_link' | 'oidc' | 'local';

export interface Session {
  id: string;
  userId: string;
  tokenHash: string;
  createdAt: number;
  lastSeenAt: number;
  expiresAt: number;
  revokedAt: number | null;
  userAgent: string | null;
  ip: string | null;
  /** Null only for rows created before migration 0032. */
  authMethod: SessionAuthMethod | null;
}

export interface ApiToken {
  id: string;
  userId: string;
  kind: 'static' | 'oauth';
  name: string;
  prefix: string;
  tokenHash: string;
  scopes: string[];
  artifactScopeJson: string | null;
  /** Set for OAuth-issued access tokens (family revocation revokes them). */
  oauthClientId: string | null;
  createdAt: number;
  lastUsedAt: number | null;
  expiresAt: number | null;
  revokedAt: number | null;
}

export type ConnectorAuthKind = 'none' | 'bearer' | 'forward_user_jwt';

/** Operator-configured upstream MCP connector (RT-7). */
export interface Connector {
  id: string;
  name: string;
  url: string;
  authKind: ConnectorAuthKind;
  /** Name of the environment variable holding the bearer secret (never the secret). */
  authSecretRef: string | null;
  allowedTools: string[];
  enabled: boolean;
  createdAt: number;
  updatedAt: number;
}

export type PendingActionKind = 'share' | 'public_link' | 'delete' | 'capability';
export type PendingActionResolution = 'approved' | 'denied' | 'expired';

export interface PendingAction {
  id: string;
  kind: PendingActionKind;
  artifactId: string | null;
  payload: Record<string, unknown>;
  code: string;
  requestedBy: string;
  tokenId: string | null;
  expiresAt: number;
  resolvedAt: number | null;
  resolvedBy: string | null;
  resolution: PendingActionResolution | null;
}

/**
 * Optional 24-hour idempotency row for one principal/operation/key. `reference_json` holds the
 * minimal ids/slugs/versions needed to rebuild a response; `input_hash` covers the normalized
 * operation, target and payload so the same key with different input fails with 409.
 */
export interface IdempotencyRecord {
  principalId: string;
  operation: string;
  key: string;
  inputHash: string;
  target: string | null;
  referenceJson: string;
  createdAt: number;
  expiresAt: number;
}

export interface Artifact {
  id: string;
  slug: string;
  ownerId: string;
  type: string;
  title: string;
  icon: string | null;
  description: string | null;
  capabilities: Capability[];
  /** Declared `"<connector>/<tool>"` view-time connector tools (RT-7). */
  connectorTools: string[];
  storageMode: 'shared' | 'personal' | null;
  public: boolean;
  agentShareLock: boolean;
  sessionId: string | null;
  forkedFrom: string | null;
  folderId: string | null;
  forkingDisabled: boolean;
  /** CM-8: retention automation must never soft-delete or purge a held artifact. */
  legalHold: boolean;
  legalHoldReason: string | null;
  /** RD-3: public artifact may be framed by EMBED_FRAME_ANCESTORS origins. */
  embedEnabled: boolean;
  publicNoticeEnabled: boolean;
  focusModeDefault: boolean;
  /** M24: agent curio_patch/curio_update calls become staged proposals. */
  agentProposalLock: boolean;
  /** M27: discoverable as an organization template (`scope: "templates"`). */
  isTemplate: boolean;
  templateCategory: string | null;
  /** 'workspace' = readable by all signed-in users/agents; 'shared' = ACL-only. */
  templateVisibility: 'workspace' | 'shared';
  /** Per-artifact version cap (null = default 10, explicit 1..20, ceiling 20). */
  maxVersions: number | null;
  currentVersion: number;
  createdAt: number;
  updatedAt: number;
  expiresAt: number | null;
  deletedAt: number | null;
  purgeAfter: number | null;
}

export type GroupSource = 'local' | 'scim' | 'plugin' | 'oidc';

/** Local, SCIM, plugin-asserted, or OIDC-claimed group used as a grant principal (AC-7). */
export interface Group {
  id: string;
  name: string;
  externalId: string | null;
  source: GroupSource;
  createdAt: number;
  updatedAt: number;
}

export interface GroupMember {
  groupId: string;
  userId: string;
  addedAt: number;
}

export interface ScimToken {
  id: string;
  name: string;
  prefix: string;
  tokenHash: string;
  createdBy: string | null;
  createdAt: number;
  lastUsedAt: number | null;
  revokedAt: number | null;
}

/** Folder = optional ACL container (AC-7). */
export interface Folder {
  id: string;
  name: string;
  parentId: string | null;
  ownerId: string;
  createdAt: number;
}

/** A grant on a folder that every artifact inside it inherits (AC-7). */
export interface FolderGrant {
  id: string;
  folderId: string;
  principalKind: string;
  principal: string;
  role: string;
  status: GrantStatus;
  invitedBy: string | null;
  invitedAt: number;
  expiresAt: number | null;
}

export type StorageNamespace = 'shared' | 'personal';

/** One KV record in a per-artifact storage namespace (ST-2). */
export interface StorageRecord {
  artifactId: string;
  namespace: StorageNamespace;
  /** `''` for shared records, the user id for personal records. */
  ownerId: string;
  key: string;
  valueJson: string;
  byteSize: number;
  updatedAt: number;
}

export interface ArtifactTagRow {
  artifactId: string;
  tag: string;
  createdAt: number;
}

export interface ArtifactVersion {
  id: string;
  artifactId: string;
  version: number;
  title: string;
  type: string;
  language: string | null;
  content: string | null;
  files: Record<string, string> | null;
  compiledJs: string | null;
  contentSha256: string;
  byteSize: number;
  capabilities: Capability[];
  changeNote: string | null;
  createdBy: string | null;
  createdVia: string;
  sessionId: string | null;
  createdAt: number;
}

export interface Comment {
  id: string;
  artifactId: string;
  anchorKind: string | null;
  anchorJson: string | null;
  version: number;
  authorId: string;
  authorVia: 'web' | 'agent';
  agentName: string | null;
  parentId: string | null;
  body: string;
  sentToAgent: boolean;
  createdAt: number;
  resolvedAt: number | null;
}

export type GrantStatus = 'pending' | 'active' | 'revoked' | 'expired';

export type PendingEditStatus = 'open' | 'resolved' | 'dismissed';

/* ---------------------- Phase 4: edit proposals (M24) ---------------------- */

export type EditProposalStatus = 'open' | 'merged' | 'rejected' | 'superseded';

/** How a proposal explicitly links to its predecessor (0037). */
export type ProposalLinkKind =
  /** A new proposal that replaces the predecessor with changed content. */
  | 'revision'
  /** The predecessor's original hunks, applied again against a newer version. */
  | 'reapply';

/** One staged, reviewable change to an artifact (M24 `edit_proposals`). */
export interface EditProposal {
  id: string;
  artifactId: string;
  baseVersion: number;
  title: string;
  summary: string | null;
  content: string | null;
  files: Record<string, string> | null;
  compiledJs: string | null;
  contentSha256: string;
  byteSize: number;
  status: EditProposalStatus;
  authorId: string;
  authorVia: string;
  createdAt: number;
  resolvedBy: string | null;
  resolvedAt: number | null;
  rejectionReason: string | null;
  mergedVersion: number | null;
  /**
   * The ordered hunks the proposal was staged from, exactly as submitted (0037). Null when it
   * was staged from `content`/`files` or predates migration 0037; such rows are never reapplied.
   */
  patches: PatchHunk[] | null;
  /** The proposal this one explicitly revises or reapplies; null for an unlinked proposal. */
  predecessorId: string | null;
  /** Set together with `predecessorId`; null for an unlinked proposal. */
  linkKind: ProposalLinkKind | null;
}

/** Result of the atomic compare-to-current reapplication insert in `Repo.insertReapplication`. */
export type ReapplicationOutcome =
  | { outcome: 'inserted'; currentVersion: number }
  /** Another writer moved the artifact past the expected version; re-read and retry. */
  | { outcome: 'version_moved'; currentVersion: number }
  /** The predecessor has no original hunks, is not superseded or stale, or lives on another artifact. */
  | { outcome: 'ineligible' }
  | { outcome: 'artifact_gone' };

/* ------------------- Phase 4: mentions & reactions (M25) ------------------- */

export interface CommentReaction {
  commentId: string;
  userId: string;
  emoji: string;
  createdAt: number;
}

export type MentionPrincipalKind = 'email' | 'group';

/** One `@mention` found in a comment body (metadata only, EM-3). */
export interface CommentMention {
  commentId: string;
  principalKind: MentionPrincipalKind;
  principal: string;
}

/* -------------------- Phase 4: templates & backlinks (M27) ----------------- */

/** One `curio://slug` / `/a/slug` reference extracted from a published version. */
export interface ArtifactLink {
  sourceArtifactId: string;
  targetSlug: string;
  createdAt: number;
}

/* ----------------- Explicit source pins (artifact_dependencies) ------------- */

/**
 * An editor-declared pin of one exact source version. Independent of the inferred backlink
 * index above: the dependent artifact states which revision of another artifact it was
 * checked against. Slugs and titles are never stored here — they are joined at read time
 * behind the viewer's own access to the source.
 */
export interface ArtifactDependency {
  id: string;
  /** The dependent artifact (where the pin is declared). */
  artifactId: string;
  sourceArtifactId: string;
  /** Exact source version the dependent was checked against. */
  sourceVersion: number;
  declaredBy: string;
  createdAt: number;
  updatedAt: number;
}

/** Outcome of the capped, transactional declare-or-re-pin in `Repo.upsertDependency`. */
export type DependencyUpsertOutcome =
  | { outcome: 'declared'; row: ArtifactDependency }
  | { outcome: 'repinned'; previousVersion: number; row: ArtifactDependency }
  | { outcome: 'limit_reached' }
  | { outcome: 'artifact_gone' };

/* --------------------- Phase 4: living refresh (M28) ---------------------- */

export type RefreshTargetKind = 'bundle_file' | 'storage_key';

export interface ArtifactRefreshSchedule {
  artifactId: string;
  connectorTool: string;
  args: Record<string, unknown>;
  targetKind: RefreshTargetKind;
  targetKey: string;
  intervalSeconds: number;
  enabled: boolean;
  lastRunAt: number | null;
  lastSuccessAt: number | null;
  lastStatus: string | null;
  lastError: string | null;
  nextRunAt: number | null;
  consecutiveFailures: number;
  createdBy: string | null;
  updatedAt: number;
}

export type AssetScanState = 'pending' | 'clean' | 'failed';

export interface OAuthClient {
  id: string;
  clientName: string;
  redirectUris: string[];
  grantTypes: string[];
  createdAt: number;
}

export interface OAuthAuthCode {
  id: string;
  clientId: string;
  userId: string;
  redirectUri: string;
  scopes: string[];
  artifactScope: string[] | null;
  codeChallenge: string;
  codeChallengeMethod: string;
  expiresAt: number;
  usedAt: number | null;
  createdAt: number;
}

export type OAuthDeviceStatus = 'pending' | 'approved' | 'denied' | 'consumed';

export interface OAuthDeviceCode {
  id: string;
  deviceCodeHash: string;
  userCode: string;
  clientId: string;
  scopes: string[];
  artifactScope: string[] | null;
  status: OAuthDeviceStatus;
  userId: string | null;
  intervalSeconds: number;
  expiresAt: number;
  approvedAt: number | null;
  consumedAt: number | null;
  createdAt: number;
}

export interface OAuthRefreshToken {
  id: string;
  familyId: string;
  userId: string;
  clientId: string;
  tokenHash: string;
  scopes: string[];
  artifactScope: string[] | null;
  replacedById: string | null;
  expiresAt: number;
  revokedAt: number | null;
  createdAt: number;
}

/** An uploaded, re-encoded, content-addressed image asset (CM-7). */
export interface ArtifactAsset {
  id: string;
  artifactId: string;
  sha256: string;
  mime: string;
  bytes: number;
  filename: string;
  scanState: AssetScanState;
  createdBy: string | null;
  createdAt: number;
}

/** A human's selection-bound request for an agent to edit part of an artifact (ED-4). */
export interface PendingEditRequest {
  id: string;
  artifactId: string;
  /** Serialized anchor (kind + fields) from `@curio/shared`'s commentAnchorSchema. */
  anchorJson: string;
  excerpt: string;
  instruction: string;
  createdBy: string;
  status: PendingEditStatus;
  createdAt: number;
  resolvedVersion: number | null;
  resolvedAt: number | null;
}

export interface Grant {
  id: string;
  artifactId: string;
  folderId: string | null;
  principalKind: string;
  principal: string;
  role: string;
  status: GrantStatus;
  invitedBy: string | null;
  invitedAt: number;
  acceptedAt: number | null;
  expiresAt: number | null;
}

export type ActorType = 'human' | 'agent' | 'system' | 'anonymous';

export interface AuditEntry {
  id: number;
  ts: number;
  actorType: ActorType;
  actorId: string | null;
  action: string;
  artifactId: string | null;
  targetEmail: string | null;
  ip: string | null;
  userAgent: string | null;
  sessionId: string | null;
  details: Record<string, unknown> | null;
  prevHash: string;
}

export interface AuditInput {
  ts: number;
  actorType: ActorType;
  actorId?: string | null;
  action: string;
  artifactId?: string | null;
  targetEmail?: string | null;
  ip?: string | null;
  userAgent?: string | null;
  sessionId?: string | null;
  details?: Record<string, unknown> | null;
}

export interface SettingRow {
  key: string;
  value: unknown;
  updatedBy: string | null;
  updatedAt: number;
}

/** Persistent presence record for an always-on agent daemon connected by a user. */
export interface ConnectedAgent {
  userId: string;
  handleLower: string;
  handle: string;
  runner: string;
  description: string | null;
  catchAll: boolean;
  tokenId: string | null;
  tokenName: string | null;
  instanceId: string | null;
  model?: string | null;
  host?: string | null;
  activeRuns?: number;
  daemonVersion?: string | null;
  firstSeenAt: number;
  lastSeenAt: number;
}

/** Persisted summary of the latest daemon run on a comment (Live agent step feed). */
export interface AgentRun {
  id: string;
  artifactId: string;
  commentId: string;
  handle: string;
  status: 'done' | 'error' | 'cancelled';
  startedAt: number;
  endedAt: number;
  durationMs: number;
  stepCount: number;
  error: string | null;
  model?: string | null;
  inputTokens?: number | null;
  outputTokens?: number | null;
  cacheReadTokens?: number | null;
}

/* ----------------- Version-specific browser checks ------------------------ */

export type BrowserCheckStatus = 'pass' | 'error' | 'inconclusive';

/** One desktop + mobile check run for one exact version, recorded by a reviewer's browser. */
export interface ArtifactCheckRun {
  id: string;
  artifactId: string;
  version: number;
  /** `error` if any viewport errored, `pass` if both passed, otherwise `inconclusive`. */
  status: BrowserCheckStatus;
  /** Server clock at submission; never supplied by the client. */
  recordedAt: number;
  recordedBy: string;
  desktop: BrowserCheckViewportOutcome;
  mobile: BrowserCheckViewportOutcome;
}

/** Sanitized per-viewport finding: an outcome plus an optional coarse error category and position. */
export interface BrowserCheckViewportOutcome {
  outcome: 'pass' | 'error' | 'inconclusive';
  error: { category: string; line: number | null; column: number | null } | null;
}

export type CheckOutcomeResolution = 'corrected_before_share' | 'uncorrected_at_share';

/**
 * Measurement row for one failed (artifact, version): how the failure was resolved — by a
 * newer passing version before the next effective share, or by a share that happened while
 * it still stood — and whether a share-then-corrected failure was fixed afterwards.
 */
export interface ArtifactCheckOutcome {
  artifactId: string;
  failedVersion: number;
  resolution: CheckOutcomeResolution;
  resolvedAt: number;
  /** The newer passing version, for either correction kind; null while uncorrected. */
  passingVersion: number | null;
  /** Set when an `uncorrected_at_share` failure later received a newer passing version. */
  correctedAfterShareAt: number | null;
}

/* --------------------- Proposal-scoped browser checks --------------------- */

/** One desktop + mobile startup check recorded on one staged proposal (never a published version). */
export interface ProposalCheckRun {
  id: string;
  proposalId: string;
  /** The proposal's artifact, denormalized so a purge and per-artifact sweeps need no join. */
  artifactId: string;
  /** `error` if any viewport errored, `pass` if both passed, otherwise `inconclusive`. */
  status: BrowserCheckStatus;
  /** Server clock at submission; never supplied by the client. */
  recordedAt: number;
  recordedBy: string;
  desktop: BrowserCheckViewportOutcome;
  mobile: BrowserCheckViewportOutcome;
}

export type ProposalCheckOutcomeKind =
  /** A failed proposal was followed by a changed, explicitly linked revision that was merged. */
  | 'corrected_by_revision'
  /** A superseded or stale proposal's original hunks were reapplied successfully. */
  | 'reapplied';

/**
 * Durable, distinct measurement row per (original proposal, kind). Written once, whichever
 * path reaches it first, so a re-run or a second reapplication never counts the same original
 * twice. Content-free: ids, an enum and a timestamp.
 */
export interface ProposalCheckOutcome {
  artifactId: string;
  /** The original proposal the outcome is counted for. */
  proposalId: string;
  kind: ProposalCheckOutcomeKind;
  resolvedAt: number;
  /** The linked successor that resolved it: the merged revision or the reapplied proposal. */
  successorId: string;
}

/* ------------------- Automated inspection summaries ---------------------- */

/** Fixed vocabulary for why an automated inspection ran. Never free-form text. */
export const INSPECTION_TRIGGERS = ['publish', 'schedule', 'manual'] as const;
export type InspectionTrigger = (typeof INSPECTION_TRIGGERS)[number];

/**
 * One sanitized automated inspection summary for an exact published
 * `(artifact, version, content_sha256)` and one capture viewport/theme/slide key. Holds only the
 * strict content-free `InspectSummary` plus enums, identifiers and server timestamps.
 */
export interface ArtifactInspectionSummary {
  artifactId: string;
  version: number;
  contentSha256: string;
  /** Derived from the summary's viewport, theme and slide; independent desktop/mobile rows. */
  viewportKey: string;
  jobId: string;
  trigger: InspectionTrigger;
  status: InspectSummary['status'];
  /** Server clock when the completed inspection summary was recorded. */
  recordedAt: number;
  /** Stored summaries expire and are swept unless their artifact is under legal hold. */
  expiresAt: number;
  summary: InspectSummary;
}

/** Short-lived expiring dedupe claim for automatic inspection scheduling. */
export interface ArtifactInspectionClaim {
  artifactId: string;
  version: number;
  contentSha256: string;
  trigger: InspectionTrigger;
  claimId: string;
  claimedAt: number;
  expiresAt: number;
}

export type InspectionSummaryUpsertOutcome =
  | { outcome: 'stored'; summary: ArtifactInspectionSummary }
  | { outcome: 'stale'; recordedAt: number }
  | { outcome: 'source_pruned' }
  | { outcome: 'hash_mismatch' }
  | { outcome: 'claim_lost' };

export type InspectionClaimOutcome =
  | { outcome: 'claimed'; claim: ArtifactInspectionClaim }
  | { outcome: 'already_claimed'; expiresAt: number }
  | { outcome: 'source_pruned' }
  | { outcome: 'hash_mismatch' };
