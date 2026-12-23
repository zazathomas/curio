/**
 * Portable repository layer (AGENTS.md §3): every SQL statement for both SQLite and
 * Postgres lives here. Services and routes never build SQL.
 *
 * Queries are written with Drizzle's `sql` template so parameters are bound safely and
 * column/identifier escaping stays dialect-correct; execution goes through the Db adapter.
 */

import { createHash, randomUUID } from 'node:crypto';
import { sql, type SQL } from 'drizzle-orm';
import {
  browserCheckViewportResultSchema,
  extractArtifactPreview,
  extractThumbnailSource,
  inspectSummarySchema,
  parseScopesJson,
  proposalPatchSchema,
  resolveVersionLimit,
  selectVersionsToPrune,
  type ArtifactPreview,
  type ArtifactSort,
  type Capability,
  type InspectSummary,
  type PatchHunk,
} from '@curio/shared';
import type { Db, DbBackupResult, DbHealth, Queryable } from './index.js';
import type {
  ApiToken,
  Artifact,
  ArtifactAsset,
  ArtifactCheckOutcome,
  ArtifactCheckRun,
  ArtifactDependency,
  ArtifactInspectionSummary,
  DependencyUpsertOutcome,
  InspectionClaimOutcome,
  InspectionSummaryUpsertOutcome,
  InspectionTrigger,
  BrowserCheckViewportOutcome,
  Connector,
  EditProposal,
  EditProposalStatus,
  ExternalIdentity,
  ArtifactTagRow,
  ArtifactVersion,
  AuditEntry,
  AuditInput,
  ArtifactLink,
  ArtifactRefreshSchedule,
  Comment,
  CommentMention,
  CommentReaction,
  ConnectedAgent,
  AgentRun,
  Folder,
  FolderGrant,
  Grant,
  Group,
  GroupMember,
  IdempotencyRecord,
  ScimToken,
  GrantStatus,
  MagicLink,
  MagicLinkPurpose,
  OAuthAuthCode,
  OAuthClient,
  OAuthDeviceCode,
  OAuthRefreshToken,
  PendingAction,
  PendingActionKind,
  PendingActionResolution,
  PendingEditRequest,
  PendingEditStatus,
  ProposalCheckOutcome,
  ProposalCheckRun,
  ProposalLinkKind,
  ReapplicationOutcome,
  Session,
  SessionAuthMethod,
  SettingRow,
  StorageNamespace,
  StorageRecord,
  User,
  UserAlias,
} from './types.js';
import { INSPECTION_TRIGGERS } from './types.js';

const bool = (v: unknown): boolean => v === true || v === 1 || v === '1' || v === 't' || v === 'true';
const num = (v: unknown): number => (typeof v === 'number' ? v : Number(v));
const numOrNull = (v: unknown): number | null => (v === null || v === undefined ? null : num(v));
const strOrNull = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));
/** Stable identity of one exact `(artifact, version)` pair (artifact ids are UUIDs). */
const versionRefKey = (ref: { artifactId: string; version: number }): string => `${ref.artifactId}:${ref.version}`;

/**
 * Deduplicate exact refs in request order, and refuse a set that one statement cannot bind
 * within `MAX_VERSION_REF_LOOKUP`. Callers chunk larger sets rather than fan out.
 */
function uniqueVersionRefs(refs: readonly { artifactId: string; version: number }[]): { artifactId: string; version: number }[] {
  const unique: { artifactId: string; version: number }[] = [];
  const seen = new Set<string>();
  for (const ref of refs) {
    const key = versionRefKey(ref);
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(ref);
  }
  if (unique.length > MAX_VERSION_REF_LOOKUP) {
    throw new RangeError(
      `Exact version lookup accepts at most ${MAX_VERSION_REF_LOOKUP} pairs per call, received ${unique.length}.`,
    );
  }
  return unique;
}

/** `(artifact_id = ? AND version = ?) OR ...` for already-deduplicated exact refs. */
function exactVersionPredicates(refs: readonly { artifactId: string; version: number }[]): SQL {
  return sql.join(
    refs.map((ref) => sql`(artifact_id = ${ref.artifactId} AND version = ${ref.version})`),
    sql` OR `,
  );
}

function parseJson<T>(value: unknown, fallback: T): T {
  if (typeof value !== 'string' || value.length === 0) return fallback;
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

/** Emails are stored and compared lowercased and trimmed (AGENTS.md §4). */
function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

/**
 * Escape a user-typed fragment for LIKE with a single-backslash ESCAPE literal: backslash,
 * `%` and `_` lose their wildcard meaning, so a search for `%` or `_` never widens into
 * "every row". SQLite and Postgres both accept the clause verbatim.
 */
function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (char) => `\\${char}`);
}

function mapAlias(row: Record<string, unknown>): UserAlias {
  return {
    email: String(row.email),
    userId: String(row.user_id),
    verifiedAt: num(row.verified_at),
  };
}

function mapGroupMember(row: Record<string, unknown>): GroupMember {
  return {
    groupId: String(row.group_id),
    userId: String(row.user_id),
    addedAt: num(row.added_at),
  };
}

/** Stored viewport outcome (already sanitized at the boundary); anything unexpected reads as a bare `other` error. */
function mapViewportOutcome(value: unknown): BrowserCheckViewportOutcome {
  const parsed = browserCheckViewportResultSchema.safeParse(value);
  if (!parsed.success) {
    return { outcome: 'error', error: { category: 'other', line: null, column: null } };
  }
  const { outcome, error } = parsed.data;
  return {
    outcome,
    error: error
      ? { category: error.category, line: error.line ?? null, column: error.column ?? null }
      : null,
  };
}

/** Opaque keyset position (`created_at`, then `id`) shared by the inbox cursors. */
export interface KeysetPosition {
  at: number;
  id: string;
}

/** Candidate row of the inverted agent-inbox replay: one recent human comment (or agent hand-off) and its artifact. */
export interface RecentHumanCommentRow {
  comment: Comment;
  authorEmail: string | null;
  artifactSlug: string;
}

/** Candidate row of the inverted agent-inbox replay: one open pending edit request and its artifact. */
export interface OpenPendingEditRow {
  request: PendingEditRequest;
  authorEmail: string | null;
  artifactSlug: string;
}

/** One `@mention` row addressed to a principal, joined to its comment (inbox candidate). */
export interface MentionCandidateRow {
  commentId: string;
  principalKind: 'email' | 'group';
  principal: string;
  artifactId: string;
  createdAt: number;
}

/** One open proposal's envelope metadata (never the staged payload) for a compact handoff. */
export interface OpenProposalSummaryRow {
  id: string;
  baseVersion: number;
  title: string;
  summary: string | null;
  byteSize: number;
  createdAt: number;
  status: EditProposalStatus;
}

/** One bundle file's path and content digest; the payload itself never leaves the repository. */
export interface VersionFileManifestEntry {
  path: string;
  bytes: number;
  sha256: string;
}

/** An open proposal joined to its artifact — metadata only, never the proposed payload. */
export interface ProposalCandidateRow {
  id: string;
  artifactId: string;
  baseVersion: number;
  title: string;
  authorId: string;
  authorVia: string;
  createdAt: number;
  slug: string;
  artifactTitle: string;
  currentVersion: number;
}

export interface ArtifactListFilter {
  scope: 'mine' | 'shared' | 'public' | 'session' | 'folder' | 'templates';
  userId?: string | null;
  emails?: string[];
  sessionId?: string | null;
  query?: string | undefined;
  type?: string | undefined;
  limit?: number;
  cursor?: string | undefined;
  /** Internal bulk traversal only: never sort a long-running export by mutable activity. */
  orderById?: boolean;
  /** `scope: "folder"` target, or an additional folder restriction. */
  folderId?: string | undefined;
  /** Folders the caller reaches through folder grants (drives `shared` inheritance). */
  folderIds?: string[] | undefined;
  /** Browser library: filter before pagination, including inherited review permissions. */
  reviewFolderIds?: string[];
  reviewOwnerFolderIds?: string[];
  galleryMetadata?: boolean;
  /** Only artifacts the caller starred. */
  starredBy?: string | undefined;
  /** Only artifacts carrying this tag. */
  tag?: string | undefined;
  /** Artifact-scoped sub-token allowlist (slugs). */
  slugs?: string[] | undefined;
  /** Group principals the caller belongs to (AC-7 group grants). */
  groupIds?: string[] | undefined;
  /** `scope: "templates"` category filter (M27). */
  category?: string | undefined;
  /** False when POLICY_PUBLIC_LINKS is off, so public templates are not discoverable. */
  publicAllowed?: boolean | undefined;
  /** Attach safe, bounded, inert thumbnail previews for web gallery cards. */
  includePreview?: boolean | undefined;
  /** Zero-based row offset for page-numbered pagination (returns `total` count alongside `items`). */
  offset?: number | undefined;
  /** Server-side sort order (applied before pagination; defaults to `updated:desc`). */
  sort?: ArtifactSort | undefined;
  /** Folder role grants for `sort: "role:asc"` so folder-inherited roles rank identically to merged roles. */
  folderRoles?: ReadonlyMap<string, string> | undefined;
}

export interface ArtifactSummaryRow extends Artifact {
  ownerEmail: string;
  ownerDisplayName?: string | null;
  role: string;
  canInvite?: boolean;
  openProposals?: number;
  lastChange?: string | null;
  lastClient?: string | null;
  /** Attached by the artifact service for gallery rendering (WEB-1). */
  tags?: string[];
  starred?: boolean;
  /** Safe, bounded, inert summary preview for gallery card thumbnails. */
  preview?: ArtifactPreview | null;
  /** Web gallery live-thumbnail source (see extractThumbnailSource); same gate as `preview`. */
  thumbnailSource?: string | null;
  /** Code language for the live thumbnail's highlighting and file name. */
  thumbnailLanguage?: string | null;
}

/** One exact `(artifact, version)` pair a bulk read resolves. */
export interface VersionRef {
  artifactId: string;
  version: number;
}

/**
 * The narrow projection a bulk export needs from each pinned version: source content and
 * bundle files, never `compiled_js`, hashes or audit columns. Mirrors the payload the export
 * worker is given, so a batch read cannot widen what an export holds.
 */
export interface ExportVersionRow {
  artifactId: string;
  version: number;
  title: string;
  type: string;
  language: string | null;
  content: string | null;
  files: Record<string, string> | null;
}

/**
 * Maximum exact `(artifact, version)` pairs one lookup statement resolves. Callers chunk
 * larger sets so a single statement never grows with the size of a library.
 */
export const MAX_VERSION_REF_LOOKUP = 50;

/** One version's stored raw payload size, cheap enough to read before fetching the payload. */
export interface VersionSizeRow {
  artifactId: string;
  version: number;
  byteSize: number;
}

/** Default lifetime of an automated inspection summary before expiry cleanup may remove it. */
export const INSPECTION_SUMMARY_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/** Maximum latest capture summaries retained per exact artifact/version/hash. */
export const MAX_AUTOMATED_INSPECTION_SUMMARIES_PER_VERSION = 4;
/** Upper bound for one expiring scheduling claim. */
export const MAX_INSPECTION_CLAIM_TTL_MS = 5 * 60 * 1000;

export interface InspectionSummaryInput {
  artifactId: string;
  version: number;
  contentSha256: string;
  trigger: InspectionTrigger;
  summary: InspectSummary;
  /** Server clock when the completed inspection summary was recorded. */
  recordedAt: number;
  /** Expiry timestamp; defaults to `recordedAt + INSPECTION_SUMMARY_TTL_MS`. */
  expiresAt?: number | undefined;
  /** When supplied, the live claim must still match this id and be unexpired. */
  claimId?: string | undefined;
}

export interface InspectionClaimInput {
  artifactId: string;
  version: number;
  contentSha256: string;
  trigger: InspectionTrigger;
  now: number;
  expiresAt: number;
  claimId?: string | undefined;
}

export interface AuditFilter {
  artifactId?: string | undefined;
  actorId?: string | undefined;
  /** Case-insensitive substring filter over actor id, actor type, or the user's email. */
  actorQuery?: string | undefined;
  action?: string | undefined;
  /** Case-insensitive substring filter over `action`. */
  actionQuery?: string | undefined;
  /** Case-insensitive OR'd prefix list over `action` (e.g. `['share.', 'folder.']`). */
  actionPrefixes?: string[] | undefined;
  from?: number | undefined;
  to?: number | undefined;
  limit?: number | undefined;
  offset?: number | undefined;
  beforeId?: number | undefined;
}

export interface CommentListOptions {
  /** Page size (default 500, maximum 2000). */
  limit?: number | undefined;
  /** Opaque cursor returned as `nextCursor` by the previous page. */
  cursor?: string | undefined;
  /** `false` hides resolved comments (default `true`). */
  includeResolved?: boolean | undefined;
}

export interface CommentPage {
  items: Comment[];
  nextCursor: string | null;
}

export interface NewArtifactInput {
  id: string;
  slug: string;
  ownerId: string;
  type: string;
  title: string;
  icon?: string | null;
  description?: string | null;
  capabilities: Capability[];
  connectorTools?: string[];
  storageMode?: 'shared' | 'personal' | null;
  sessionId?: string | null;
  forkedFrom?: string | null;
  isTemplate?: boolean;
  templateCategory?: string | null;
  templateVisibility?: 'workspace' | 'shared';
  maxVersions?: number | null;
  expiresAt?: number | null;
  createdAt: number;
}

export interface NewVersionInput {
  id: string;
  artifactId: string;
  version: number;
  title: string;
  type: string;
  language?: string | null;
  content?: string | null;
  files?: Record<string, string> | null;
  compiledJs?: string | null;
  contentSha256: string;
  byteSize: number;
  capabilities: Capability[];
  changeNote?: string | null;
  createdBy?: string | null;
  createdVia: string;
  sessionId?: string | null;
  createdAt: number;
}

function mapUser(row: Record<string, unknown>): User {
  return {
    id: String(row.id),
    email: String(row.email),
    displayName: strOrNull(row.display_name),
    createdAt: num(row.created_at),
    lastSeenAt: numOrNull(row.last_seen_at),
    isOperator: bool(row.is_operator),
    commentNotifications: bool(row.comment_notifications),
    deactivatedAt: numOrNull(row.deactivated_at),
  };
}

function mapSession(row: Record<string, unknown>): Session {
  return {
    id: String(row.id),
    userId: String(row.user_id),
    tokenHash: String(row.token_hash),
    createdAt: num(row.created_at),
    lastSeenAt: num(row.last_seen_at),
    expiresAt: num(row.expires_at),
    revokedAt: numOrNull(row.revoked_at),
    userAgent: strOrNull(row.user_agent),
    ip: strOrNull(row.ip),
    authMethod: sessionAuthMethod(row.auth_method),
  };
}

/** Only the three known values map through; anything else (or NULL) reads as unknown. */
function sessionAuthMethod(value: unknown): SessionAuthMethod | null {
  return value === 'magic_link' || value === 'oidc' || value === 'local' ? value : null;
}

function mapMagicLink(row: Record<string, unknown>): MagicLink {
  return {
    id: String(row.id),
    email: String(row.email),
    purpose: String(row.purpose) as MagicLinkPurpose,
    artifactId: strOrNull(row.artifact_id),
    role: strOrNull(row.role),
    tokenHash: String(row.token_hash),
    expiresAt: num(row.expires_at),
    usedAt: numOrNull(row.used_at),
    createdBy: strOrNull(row.created_by),
    createdAt: num(row.created_at),
  };
}

function mapToken(row: Record<string, unknown>): ApiToken {
  return {
    id: String(row.id),
    userId: String(row.user_id),
    kind: row.kind === 'oauth' ? 'oauth' : 'static',
    name: String(row.name),
    prefix: String(row.prefix),
    tokenHash: String(row.token_hash),
    scopes: parseJson<string[]>(row.scopes_json, []),
    artifactScopeJson: strOrNull(row.artifact_scope_json),
    oauthClientId: strOrNull(row.oauth_client_id),
    createdAt: num(row.created_at),
    lastUsedAt: numOrNull(row.last_used_at),
    expiresAt: numOrNull(row.expires_at),
    revokedAt: numOrNull(row.revoked_at),
  };
}

function mapPendingAction(row: Record<string, unknown>): PendingAction {
  return {
    id: String(row.id),
    kind: String(row.kind) as PendingActionKind,
    artifactId: strOrNull(row.artifact_id),
    payload: parseJson<Record<string, unknown>>(row.payload_json, {}),
    code: String(row.code),
    requestedBy: String(row.requested_by),
    tokenId: strOrNull(row.token_id),
    expiresAt: num(row.expires_at),
    resolvedAt: numOrNull(row.resolved_at),
    resolvedBy: strOrNull(row.resolved_by),
    resolution: strOrNull(row.resolution) as PendingActionResolution | null,
  };
}

function mapIdempotencyRecord(row: Record<string, unknown>): IdempotencyRecord {
  return {
    principalId: String(row.principal_id),
    operation: String(row.operation),
    key: String(row.idempotency_key),
    inputHash: String(row.input_hash),
    target: strOrNull(row.target),
    referenceJson: String(row.reference_json),
    createdAt: num(row.created_at),
    expiresAt: num(row.expires_at),
  };
}

function mapArtifact(row: Record<string, unknown>): Artifact {
  return {
    id: String(row.id),
    slug: String(row.slug),
    ownerId: String(row.owner_id),
    type: String(row.type),
    title: String(row.title),
    icon: strOrNull(row.icon),
    description: strOrNull(row.description),
    capabilities: parseJson<Capability[]>(row.capabilities_json, []),
    storageMode: strOrNull(row.storage_mode) as 'shared' | 'personal' | null,
    connectorTools: parseJson<string[]>(row.connector_tools_json, []),
    public: bool(row.public),
    agentShareLock: bool(row.agent_share_lock),
    sessionId: strOrNull(row.session_id),
    forkedFrom: strOrNull(row.forked_from),
    folderId: strOrNull(row.folder_id),
    forkingDisabled: bool(row.forking_disabled),
    legalHold: bool(row.legal_hold),
    legalHoldReason: strOrNull(row.legal_hold_reason),
    embedEnabled: bool(row.embed_enabled),
    publicNoticeEnabled: bool(row.public_notice_enabled ?? true),
    focusModeDefault: bool(row.focus_mode_default),
    agentProposalLock: bool(row.agent_proposal_lock),
    isTemplate: bool(row.is_template),
    templateCategory: strOrNull(row.template_category),
    templateVisibility: row.template_visibility === 'workspace' ? 'workspace' : 'shared',
    maxVersions: numOrNull(row.max_versions),
    currentVersion: num(row.current_version),
    createdAt: num(row.created_at),
    updatedAt: num(row.updated_at),
    expiresAt: numOrNull(row.expires_at),
    deletedAt: numOrNull(row.deleted_at),
    purgeAfter: numOrNull(row.purge_after),
  };
}

function mapExternalIdentity(row: Record<string, unknown>): ExternalIdentity {
  return {
    provider: String(row.provider),
    externalId: String(row.external_id),
    userId: String(row.user_id),
    email: String(row.email),
    updatedAt: num(row.updated_at),
  };
}

function mapConnector(row: Record<string, unknown>): Connector {
  return {
    id: String(row.id),
    name: String(row.name),
    url: String(row.url),
    authKind: String(row.auth_kind) as Connector['authKind'],
    authSecretRef: strOrNull(row.auth_secret_ref),
    allowedTools: parseJson<string[]>(row.allowed_tools_json, []),
    enabled: bool(row.enabled),
    createdAt: num(row.created_at),
    updatedAt: num(row.updated_at),
  };
}

function mapGroup(row: Record<string, unknown>): Group {
  return {
    id: String(row.id),
    name: String(row.name),
    externalId: strOrNull(row.external_id),
    source: String(row.source) as Group['source'],
    createdAt: num(row.created_at),
    updatedAt: num(row.updated_at),
  };
}

function mapScimToken(row: Record<string, unknown>): ScimToken {
  return {
    id: String(row.id),
    name: String(row.name),
    prefix: String(row.prefix),
    tokenHash: String(row.token_hash),
    createdBy: strOrNull(row.created_by),
    createdAt: num(row.created_at),
    lastUsedAt: numOrNull(row.last_used_at),
    revokedAt: numOrNull(row.revoked_at),
  };
}

function mapFolder(row: Record<string, unknown>): Folder {
  return {
    id: String(row.id),
    name: String(row.name),
    parentId: strOrNull(row.parent_id),
    ownerId: String(row.owner_id),
    createdAt: num(row.created_at),
  };
}

function mapFolderGrant(row: Record<string, unknown>): FolderGrant {
  return {
    id: String(row.id),
    folderId: String(row.folder_id),
    principalKind: String(row.principal_kind),
    principal: String(row.principal),
    role: String(row.role),
    status: String(row.status) as GrantStatus,
    invitedBy: strOrNull(row.invited_by),
    invitedAt: num(row.invited_at),
    expiresAt: numOrNull(row.expires_at),
  };
}

/**
 * The 14 version columns that make up a version's metadata. `content`, `files_json` and
 * `compiled_js` are deliberately absent, so every metadata projection (single row or list)
 * reads the same columns and never pulls a large bundle's payload out of the database.
 */
const VERSION_METADATA_COLUMNS = sql`id, artifact_id, version, title, type, language, content_sha256, byte_size, capabilities_json, change_note, created_by, created_via, session_id, created_at`;

/**
 * The bulk-export projection: only the columns an exported payload carries. `compiled_js`,
 * `content_sha256` and the retention/audit columns are deliberately absent, so a library of
 * large React bundles never pulls compiled JavaScript out of the database to export source.
 */
const EXPORT_VERSION_COLUMNS = sql`artifact_id, version, title, type, language, content, files_json`;

/** The size-metadata projection: no content, files or compiled JS, so it is always cheap. */
const VERSION_SIZE_COLUMNS = sql`artifact_id, version, byte_size`;

/**
 * Version metadata without its payloads: `content`, `files` and `compiledJs` are null
 * because the row was projected without `content`, `files_json` and `compiled_js`.
 */
function mapVersionMetadata(row: Record<string, unknown>): ArtifactVersion {
  return {
    id: String(row.id),
    artifactId: String(row.artifact_id),
    version: num(row.version),
    title: String(row.title),
    type: String(row.type),
    language: strOrNull(row.language),
    content: null,
    files: null,
    compiledJs: null,
    contentSha256: String(row.content_sha256),
    byteSize: num(row.byte_size),
    capabilities: parseJson<Capability[]>(row.capabilities_json, []),
    changeNote: strOrNull(row.change_note),
    createdBy: strOrNull(row.created_by),
    createdVia: String(row.created_via),
    sessionId: strOrNull(row.session_id),
    createdAt: num(row.created_at),
  };
}

function mapVersionSize(row: Record<string, unknown>): VersionSizeRow {
  return {
    artifactId: String(row.artifact_id),
    version: num(row.version),
    byteSize: num(row.byte_size),
  };
}

function mapExportVersion(row: Record<string, unknown>): ExportVersionRow {
  return {
    artifactId: String(row.artifact_id),
    version: num(row.version),
    title: String(row.title),
    type: String(row.type),
    language: strOrNull(row.language),
    content: strOrNull(row.content),
    files:
      row.files_json === null || row.files_json === undefined
        ? null
        : parseJson<Record<string, string>>(row.files_json, {}),
  };
}

function mapVersion(row: Record<string, unknown>): ArtifactVersion {
  return {
    ...mapVersionMetadata(row),
    content: strOrNull(row.content),
    files: row.files_json === null || row.files_json === undefined ? null : parseJson<Record<string, string>>(row.files_json, {}),
    compiledJs: strOrNull(row.compiled_js),
  };
}

function mapComment(row: Record<string, unknown>): Comment {
  return {
    id: String(row.id),
    artifactId: String(row.artifact_id),
    anchorKind: strOrNull(row.anchor_kind),
    anchorJson: strOrNull(row.anchor_json),
    version: num(row.version),
    authorId: String(row.author_id),
    authorVia: String(row.author_via) as 'web' | 'agent',
    agentName: strOrNull(row.agent_name),
    parentId: strOrNull(row.parent_id),
    body: String(row.body),
    sentToAgent: bool(row.sent_to_agent),
    createdAt: num(row.created_at),
    resolvedAt: numOrNull(row.resolved_at),
  };
}

function mapGrant(row: Record<string, unknown>): Grant {  return {
    id: String(row.id),
    artifactId: String(row.artifact_id),
    folderId: strOrNull(row.folder_id),
    principalKind: String(row.principal_kind),
    principal: String(row.principal),
    role: String(row.role),
    status: String(row.status) as GrantStatus,
    invitedBy: strOrNull(row.invited_by),
    invitedAt: num(row.invited_at),
    acceptedAt: numOrNull(row.accepted_at),
    expiresAt: numOrNull(row.expires_at),
  };
}

/** Only the two known link kinds map through; anything else (or NULL) reads as unlinked. */
function proposalLinkKind(value: unknown): ProposalLinkKind | null {
  return value === 'revision' || value === 'reapply' ? value : null;
}

/**
 * Stored hunks are re-validated on read. Anything unexpected — missing, malformed, not an
 * array of `{file?, search, replace}` — reads as "no original hunks", which is never reapplied.
 */
function mapPatches(value: unknown): PatchHunk[] | null {
  if (typeof value !== 'string' || value.length === 0) return null;
  const parsed = proposalPatchSchema.array().safeParse(parseJson<unknown>(value, null));
  return parsed.success && parsed.data.length > 0 ? parsed.data : null;
}

function mapProposal(row: Record<string, unknown>): EditProposal {
  return {
    id: String(row.id),
    artifactId: String(row.artifact_id),
    baseVersion: num(row.base_version),
    title: String(row.title),
    summary: strOrNull(row.summary),
    content: strOrNull(row.content),
    files:
      row.files_json === null || row.files_json === undefined
        ? null
        : parseJson<Record<string, string>>(row.files_json, {}),
    compiledJs: strOrNull(row.compiled_js),
    contentSha256: String(row.content_sha256),
    byteSize: num(row.byte_size),
    status: String(row.status) as EditProposal['status'],
    authorId: String(row.author_id),
    authorVia: String(row.author_via),
    createdAt: num(row.created_at),
    resolvedBy: strOrNull(row.resolved_by),
    resolvedAt: numOrNull(row.resolved_at),
    rejectionReason: strOrNull(row.rejection_reason),
    mergedVersion: numOrNull(row.merged_version),
    patches: mapPatches(row.patches_json),
    predecessorId: strOrNull(row.predecessor_id),
    linkKind: proposalLinkKind(row.link_kind),
  };
}

function mapAudit(row: Record<string, unknown>): AuditEntry {
  return {
    id: num(row.id),
    ts: num(row.ts),
    actorType: String(row.actor_type) as AuditEntry['actorType'],
    actorId: strOrNull(row.actor_id),
    action: String(row.action),
    artifactId: strOrNull(row.artifact_id),
    targetEmail: strOrNull(row.target_email),
    ip: strOrNull(row.ip),
    userAgent: strOrNull(row.user_agent),
    sessionId: strOrNull(row.session_id),
    details: row.details_json === null || row.details_json === undefined ? null : parseJson<Record<string, unknown>>(row.details_json, {}),
    prevHash: String(row.prev_hash),
  };
}

export function encodeCursor(updatedAt: number, id: string): string {
  return Buffer.from(JSON.stringify({ u: updatedAt, i: id }), 'utf8').toString('base64url');
}

export function decodeCursor(cursor: string): { updatedAt: number; id: string } | null {
  try {
    const parsed: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (
      typeof parsed === 'object' &&
      parsed !== null &&
      typeof (parsed as { u: unknown }).u === 'number' &&
      typeof (parsed as { i: unknown }).i === 'string'
    ) {
      return { updatedAt: (parsed as { u: number }).u, id: (parsed as { i: string }).i };
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Strictly-after predicate for a `(createdAt, id)` keyset, newest first: rows older than
 * the position, or created in the same millisecond with a greater id (ids sort descending).
 */
function keysetClause(after: KeysetPosition | null | undefined, atColumn: SQL, idColumn: SQL): SQL {
  if (!after) return sql``;
  return sql`AND (${atColumn} < ${after.at} OR (${atColumn} = ${after.at} AND ${idColumn} < ${after.id}))`;
}

function roleRankNum(role: string): number {
  if (role === 'owner') return 5;
  if (role === 'co_owner') return 4;
  if (role === 'editor') return 3;
  if (role === 'contributor') return 2;
  return 1;
}

/** Dialect-portable `ORDER BY` expression for `listArtifacts`. */
function artifactOrderBy(filter: ArtifactListFilter, grantRank: SQL): SQL {
  if (filter.orderById) return sql`a.id DESC`;
  switch (filter.sort) {
    case 'updated:asc':
      return sql`a.updated_at ASC, a.id ASC`;
    case 'title:asc':
      return sql`LOWER(a.title) ASC, a.title ASC, a.id ASC`;
    case 'title:desc':
      return sql`LOWER(a.title) DESC, a.title DESC, a.id DESC`;
    case 'type:asc':
      return sql`CASE a.type
        WHEN 'application/vnd.curio.board+json' THEN 'board'
        WHEN 'application/vnd.curio.code' THEN 'code'
        WHEN 'text/csv' THEN 'csv'
        WHEN 'application/vnd.excalidraw+json' THEN 'excalidraw'
        WHEN 'text/html' THEN 'html'
        WHEN 'application/json' THEN 'json'
        WHEN 'text/markdown' THEN 'markdown'
        WHEN 'application/vnd.curio.mermaid' THEN 'mermaid'
        WHEN 'application/vnd.curio.react' THEN 'react'
        WHEN 'application/vnd.curio.slides' THEN 'slides'
        WHEN 'image/svg+xml' THEN 'svg'
        WHEN 'text/plain' THEN 'text'
        ELSE LOWER(a.type)
      END ASC, LOWER(a.title) ASC, a.id ASC`;
    case 'version:desc':
      return sql`a.current_version DESC, a.updated_at DESC, a.id DESC`;
    case 'owner:asc':
      return sql`LOWER(u.email) ASC, a.updated_at DESC, a.id DESC`;
    case 'role:asc': {
      if (!filter.userId) return sql`a.updated_at DESC, a.id DESC`;
      const folderEntries = filter.folderRoles ? [...filter.folderRoles.entries()] : [];
      const folderRank =
        folderEntries.length > 0
          ? sql`CASE a.folder_id ${sql.join(
              folderEntries.map(([id, role]) => sql`WHEN ${id} THEN ${roleRankNum(role)}`),
              sql` `,
            )} ELSE 0 END`
          : sql`0`;
      const directOrViewer = sql`COALESCE(${grantRank}, 1)`;
      const effectiveRank = sql`CASE WHEN a.owner_id = ${filter.userId} THEN 5
        ELSE (CASE WHEN ${directOrViewer} >= ${folderRank} THEN ${directOrViewer} ELSE ${folderRank} END)
      END`;
      return sql`${effectiveRank} DESC, a.updated_at DESC, a.id DESC`;
    }
    case 'updated:desc':
    default:
      return sql`a.updated_at DESC, a.id DESC`;
  }
}

/** `WHERE` body shared by every audit_log read path so filters behave identically. */
function auditClauses(filter: AuditFilter): SQL {
  const clauses = [sql`1 = 1`];
  if (filter.artifactId) clauses.push(sql`artifact_id = ${filter.artifactId}`);
  if (filter.actorId) clauses.push(sql`actor_id = ${filter.actorId}`);
  const actorNeedle = filter.actorQuery?.trim().toLowerCase();
  if (actorNeedle) {
    const like = `%${escapeLike(actorNeedle)}%`;
    clauses.push(
      sql`(LOWER(COALESCE(actor_id, '')) LIKE ${like} ESCAPE '\\' OR LOWER(actor_type) LIKE ${like} ESCAPE '\\' OR EXISTS (SELECT 1 FROM users u WHERE u.id = audit_log.actor_id AND LOWER(u.email) LIKE ${like} ESCAPE '\\'))`,
    );
  }
  if (filter.action) clauses.push(sql`action = ${filter.action}`);
  const actionNeedle = filter.actionQuery?.trim().toLowerCase();
  if (actionNeedle) {
    const like = `%${escapeLike(actionNeedle)}%`;
    clauses.push(sql`LOWER(action) LIKE ${like} ESCAPE '\\'`);
  }
  const prefixes = (filter.actionPrefixes ?? []).map((p) => p.trim().toLowerCase()).filter(Boolean);
  if (prefixes.length > 0) {
    const prefixClauses = prefixes.map((prefix) => {
      const like = `${escapeLike(prefix)}%`;
      return sql`LOWER(action) LIKE ${like} ESCAPE '\\'`;
    });
    clauses.push(sql`(${sql.join(prefixClauses, sql` OR `)})`);
  }
  if (filter.from !== undefined) clauses.push(sql`ts >= ${filter.from}`);
  if (filter.to !== undefined) clauses.push(sql`ts <= ${filter.to}`);
  if (filter.beforeId !== undefined) clauses.push(sql`id < ${filter.beforeId}`);
  return sql.join(clauses, sql` AND `);
}

/**
 * Hooks into the version-commit transaction. A proposal merge uses them to claim its retry key,
 * resolve the proposal and store the replay reference atomically with the version, under the same
 * artifact row lock every publish takes. Hooks run inside the transaction and must only use `tx`.
 */
export interface VersionCommitHook {
  /**
   * Runs after the artifact row is locked and before the parent comparison. Return `false` to
   * abort the commit without writing anything; throwing rolls the transaction back with the error.
   */
  beforeInsert?(tx: Repo, currentVersion: number): Promise<boolean>;
  /** Runs after the version row and live artifact row are written; throwing rolls them back. */
  afterInsert?(tx: Repo, version: number): Promise<void>;
}

/** Bound on protected version rows read in one prune transaction (pins / open proposals). */
const MAX_VERSION_PROTECTION_LOOKUP = 500;

export interface RollingPruneOutcome {
  /** Deleted version numbers, oldest first. */
  deleted: number[];
  /** True when a legal hold blocked deletion (the transaction made no changes). */
  held: boolean;
}

export type MaxVersionUpdateOutcome =
  | { outcome: 'artifact_gone' }
  | { outcome: 'legal_hold'; legalHoldReason: string | null; targetLimit: number }
  | {
      outcome: 'truncation_required';
      currentCount: number;
      targetLimit: number;
      versionsToRemove: number[];
    }
  | { outcome: 'updated'; effectiveLimit: number; truncatedVersions: number[] };

export class Repo {
  constructor(
    readonly query: Queryable,
    readonly dialect: 'sqlite' | 'postgres',
    private readonly dbHandle?: Db,
  ) {}

  /** Run work in a serialized transaction (SQLite uses BEGIN IMMEDIATE). */
  transaction<T>(fn: (tx: Repo) => Promise<T>, options?: { immediate?: boolean }): Promise<T> {
    const handle = this.dbHandle;
    if (!handle) {
      throw new Error('Nested transactions are not supported; reuse the active transaction handle.');
    }
    return handle.transaction((tx) => fn(new Repo(tx, this.dialect)), options);
  }

  /* ------------------------------- users ------------------------------- */

  async insertUser(user: User): Promise<void> {
    await this.query.run(sql`INSERT INTO users (id, email, display_name, created_at, last_seen_at, is_operator, comment_notifications)
      VALUES (${user.id}, ${user.email}, ${user.displayName}, ${user.createdAt}, ${user.lastSeenAt}, ${user.isOperator}, ${user.commentNotifications})`);
  }

  /** EM-2/WEB-6: the user's notification preferences. */
  async userPreferences(userId: string): Promise<{ comment_notifications: boolean } | undefined> {
    const row = await this.query.get<Record<string, unknown>>(
      sql`SELECT comment_notifications FROM users WHERE id = ${userId}`,
    );
    if (!row) return undefined;
    return { comment_notifications: bool(row.comment_notifications) };
  }

  async setUserPreferences(
    userId: string,
    prefs: { comment_notifications?: boolean | undefined },
  ): Promise<{ comment_notifications: boolean } | undefined> {
    if (prefs.comment_notifications !== undefined) {
      await this.query.run(
        sql`UPDATE users SET comment_notifications = ${prefs.comment_notifications} WHERE id = ${userId}`,
      );
    }
    return this.userPreferences(userId);
  }

  /** Batch user lookup by IDs (avoids N+1 queries). */
  async findUsersByIds(ids: string[]): Promise<User[]> {
    const unique = [...new Set(ids)];
    if (unique.length === 0) return [];
    const idList = sql.join(
      unique.map((id) => sql`${id}`),
      sql`, `,
    );
    const rows = await this.query.all<Record<string, unknown>>(
      sql`SELECT * FROM users WHERE id IN (${idList})`,
    );
    return rows.map(mapUser);
  }

  async findUserById(id: string): Promise<User | undefined> {
    const row = await this.query.get<Record<string, unknown>>(sql`SELECT * FROM users WHERE id = ${id}`);
    return row ? mapUser(row) : undefined;
  }

  /** Primary-email lookup. Addresses are stored lowercased, so input is normalized the same way. */
  async findUserByEmail(email: string): Promise<User | undefined> {
    const row = await this.query.get<Record<string, unknown>>(
      sql`SELECT * FROM users WHERE email = ${normalizeEmail(email)}`,
    );
    return row ? mapUser(row) : undefined;
  }

  /** Resolve a user by primary email or any verified alias (AUTH-5). */
  async findUserByAnyEmail(email: string): Promise<User | undefined> {
    return this.findUsersByAnyEmails([email]).then((users) => users[0]);
  }

  /** Batched `findUserByAnyEmail`: primary matches win, verified aliases fill the gaps. */
  async findUsersByAnyEmails(emails: string[]): Promise<User[]> {
    const unique = [...new Set(emails.map(normalizeEmail))];
    if (unique.length === 0) return [];
    const emailList = sql.join(
      unique.map((email) => sql`${email}`),
      sql`, `,
    );
    const found = new Map<string, User>();
    const seenIds = new Set<string>();
    for (const row of await this.query.all<Record<string, unknown>>(
      sql`SELECT * FROM users WHERE email IN (${emailList})`,
    )) {
      const user = mapUser(row);
      found.set(user.email, user);
      seenIds.add(user.id);
    }
    const missing = unique.filter((email) => !found.has(email));
    if (missing.length > 0) {
      const missingList = sql.join(
        missing.map((email) => sql`${email}`),
        sql`, `,
      );
      for (const row of await this.query.all<Record<string, unknown>>(
        sql`SELECT u.*, a.email AS alias_email FROM users u JOIN user_aliases a ON a.user_id = u.id WHERE a.email IN (${missingList})`,
      )) {
        const user = mapUser(row);
        if (seenIds.has(user.id)) continue;
        seenIds.add(user.id);
        found.set(String(row.alias_email), user);
      }
    }
    return unique.flatMap((email) => found.get(email) ?? []);
  }

  async updateUserLastSeen(id: string, ts: number): Promise<void> {
    await this.query.run(sql`UPDATE users SET last_seen_at = ${ts} WHERE id = ${id}`);
  }

  async updateUserEmail(id: string, email: string): Promise<void> {
    await this.query.run(sql`UPDATE users SET email = ${email.trim().toLowerCase()} WHERE id = ${id}`);
  }

  async updateUserDisplayName(id: string, displayName: string | null): Promise<void> {
    await this.query.run(sql`UPDATE users SET display_name = ${displayName} WHERE id = ${id}`);
  }

  async setUserOperator(id: string, isOperator: boolean): Promise<void> {
    await this.query.run(sql`UPDATE users SET is_operator = ${isOperator} WHERE id = ${id}`);
  }

  /**
   * Durable deactivation (SCIM `active: false`): every sign-in path refuses a user whose
   * `deactivated_at` is set, so revoking sessions and tokens is not undone by the next OIDC
   * assertion or magic link. `null` reactivates the account.
   */
  async setUserDeactivatedAt(userId: string, timestamp: number | null): Promise<void> {
    await this.query.run(sql`UPDATE users SET deactivated_at = ${timestamp} WHERE id = ${userId}`);
  }

  /* -------------------------- external identities -------------------------- */

  async findExternalIdentity(provider: string, externalId: string): Promise<ExternalIdentity | undefined> {
    const row = await this.query.get<Record<string, unknown>>(
      sql`SELECT * FROM external_identities WHERE provider = ${provider} AND external_id = ${externalId}`,
    );
    return row ? mapExternalIdentity(row) : undefined;
  }

  async listExternalIdentitiesForUser(userId: string): Promise<ExternalIdentity[]> {
    const rows = await this.query.all<Record<string, unknown>>(
      sql`SELECT * FROM external_identities WHERE user_id = ${userId} ORDER BY provider ASC`,
    );
    return rows.map(mapExternalIdentity);
  }

  /** Bind (or refresh) a provider subject to a Curio user; PK is (provider, external_id). */
  async upsertExternalIdentity(identity: ExternalIdentity): Promise<void> {
    await this.query.run(
      sql`INSERT INTO external_identities (provider, external_id, user_id, email, updated_at)
        VALUES (${identity.provider}, ${identity.externalId}, ${identity.userId}, ${identity.email}, ${identity.updatedAt})
        ON CONFLICT (provider, external_id) DO UPDATE SET user_id = ${identity.userId}, email = ${identity.email}, updated_at = ${identity.updatedAt}`,
    );
  }

/**
   * `limit: null` omits the clause entirely (SCIM needs every user for an accurate
   * `totalResults` and `startIndex` paging). `id` breaks `created_at` ties so pages are stable.
   */
  async listUsers(limit: number | null = 100): Promise<User[]> {
    const limitClause = limit === null ? sql`` : sql` LIMIT ${limit}`;
    const rows = await this.query.all<Record<string, unknown>>(
      sql`SELECT * FROM users ORDER BY created_at ASC, id ASC${limitClause}`,
    );
    return rows.map(mapUser);
  }

  /**
   * Operator user search: matches the primary email, display name, and verified aliases,
   * case-insensitively on both dialects (`LOWER` + `LIKE ... ESCAPE`, never `ILIKE`).
   * Exact email hits rank first, then email-prefix hits, then every other match; ties break on
   * `LOWER(email), id` so results are stable. An empty query lists users in that same order.
   */
  async searchUsers(query: string, limit: number): Promise<User[]> {
    const needle = normalizeEmail(query);
    const order = sql`ORDER BY LOWER(u.email) ASC, u.id ASC LIMIT ${limit}`;
    if (needle === '') {
      const rows = await this.query.all<Record<string, unknown>>(sql`SELECT u.* FROM users u ${order}`);
      return rows.map(mapUser);
    }
    const contains = `%${escapeLike(needle)}%`;
    const prefix = `${escapeLike(needle)}%`;
    const matches = (column: SQL) => sql`${column} LIKE ${contains} ESCAPE '\\'`;
    const rows = await this.query.all<Record<string, unknown>>(sql`
      SELECT u.* FROM users u
      WHERE ${matches(sql`LOWER(u.email)`)}
        OR ${matches(sql`LOWER(COALESCE(u.display_name, ''))`)}
        OR EXISTS (
          SELECT 1 FROM user_aliases a
          WHERE a.user_id = u.id AND ${matches(sql`LOWER(a.email)`)}
        )
      ORDER BY
        CASE
          WHEN LOWER(u.email) = ${needle} THEN 0
          WHEN LOWER(u.email) LIKE ${prefix} ESCAPE '\\' THEN 1
          ELSE 2
        END ASC,
        LOWER(u.email) ASC,
        u.id ASC
      LIMIT ${limit}`);
    return rows.map(mapUser);
  }

  async insertAlias(alias: UserAlias): Promise<void> {
    await this.query.run(sql`INSERT INTO user_aliases (email, user_id, verified_at)
      VALUES (${alias.email}, ${alias.userId}, ${alias.verifiedAt})
      ON CONFLICT (email) DO UPDATE SET user_id = ${alias.userId}, verified_at = ${alias.verifiedAt}`);
  }

  async listAliases(userId: string): Promise<UserAlias[]> {
    const rows = await this.query.all<Record<string, unknown>>(
      sql`SELECT * FROM user_aliases WHERE user_id = ${userId} ORDER BY verified_at ASC`,
    );
    return rows.map(mapAlias);
  }

  /** Verified aliases for several users at once (email fanout to group members). */
  async listAliasesForUsers(userIds: string[]): Promise<UserAlias[]> {
    const unique = [...new Set(userIds)];
    if (unique.length === 0) return [];
    const idList = sql.join(
      unique.map((id) => sql`${id}`),
      sql`, `,
    );
    const rows = await this.query.all<Record<string, unknown>>(
      sql`SELECT * FROM user_aliases WHERE user_id IN (${idList}) ORDER BY user_id ASC, verified_at ASC`,
    );
    return rows.map(mapAlias);
  }

  async deleteAlias(userId: string, email: string): Promise<number> {
    const { changes } = await this.query.run(
      sql`DELETE FROM user_aliases WHERE user_id = ${userId} AND email = ${normalizeEmail(email)}`,
    );
    return changes;
  }

  /**
   * AUTH-7: drop verified aliases whose domain became SSO-only, so a non-SSO primary
   * identity can no longer reach grants addressed to that domain. Returns one entry per
   * removed alias with the artifacts that had an active grant on it (for stream revocation).
   */
  async deleteAliasesForDomains(domains: string[]): Promise<{ userId: string; email: string; artifactIds: string[] }[]> {
    if (domains.length === 0) return [];
    const wanted = new Set(domains.map((domain) => domain.toLowerCase()));
    const rows = await this.query.all<Record<string, unknown>>(sql`SELECT * FROM user_aliases`);
    const removed: { userId: string; email: string; artifactIds: string[] }[] = [];
    for (const alias of rows.map(mapAlias)) {
      const domain = alias.email.split('@')[1] ?? '';
      if (!wanted.has(domain)) continue;
      const grants = await this.query.all<{ artifact_id: string }>(
        sql`SELECT artifact_id FROM grants WHERE principal_kind = 'email' AND principal = ${alias.email} AND status = 'active'`,
      );
      const { changes } = await this.query.run(
        sql`DELETE FROM user_aliases WHERE user_id = ${alias.userId} AND email = ${alias.email}`,
      );
      if (changes > 0) {
        removed.push({ userId: alias.userId, email: alias.email, artifactIds: grants.map((row) => String(row.artifact_id)) });
      }
    }
    return removed;
  }

  /** All emails (primary + verified aliases) owned by a user, lowercased. */
  async allEmailsForUser(userId: string): Promise<string[]> {
    const user = await this.findUserById(userId);
    const aliases = await this.listAliases(userId);
    const emails = new Set<string>();
    if (user) emails.add(user.email);
    for (const alias of aliases) emails.add(alias.email);
    return [...emails];
  }

  /* ------------------------------ sessions ----------------------------- */

  async insertSession(session: Session): Promise<void> {
    await this.query.run(sql`INSERT INTO sessions (id, user_id, token_hash, created_at, last_seen_at, expires_at, revoked_at, user_agent, ip, auth_method)
      VALUES (${session.id}, ${session.userId}, ${session.tokenHash}, ${session.createdAt}, ${session.lastSeenAt}, ${session.expiresAt}, ${session.revokedAt}, ${session.userAgent}, ${session.ip}, ${session.authMethod})`);
  }

  async findSessionByTokenHash(tokenHash: string): Promise<Session | undefined> {
    const row = await this.query.get<Record<string, unknown>>(
      sql`SELECT * FROM sessions WHERE token_hash = ${tokenHash}`,
    );
    return row ? mapSession(row) : undefined;
  }

  async findSessionById(id: string): Promise<Session | undefined> {
    const row = await this.query.get<Record<string, unknown>>(sql`SELECT * FROM sessions WHERE id = ${id}`);
    return row ? mapSession(row) : undefined;
  }

  async touchSession(id: string, ts: number): Promise<void> {
    await this.query.run(sql`UPDATE sessions SET last_seen_at = ${ts} WHERE id = ${id}`);
  }

  async revokeSession(userId: string, id: string, ts: number): Promise<number> {
    const { changes } = await this.query.run(
      sql`UPDATE sessions SET revoked_at = ${ts} WHERE id = ${id} AND user_id = ${userId} AND revoked_at IS NULL`,
    );
    return changes;
  }

  async revokeAllSessions(userId: string, ts: number): Promise<number> {
    const { changes } = await this.query.run(
      sql`UPDATE sessions SET revoked_at = ${ts} WHERE user_id = ${userId} AND revoked_at IS NULL`,
    );
    return changes;
  }

  /**
   * AUTH-7: revoke every live magic-link session belonging to a user whose primary email is
   * in one of `domains`. Domain matching happens in JS (like `expireGrantsOutsideDomains`)
   * so the query stays dialect-neutral; the candidate set is only live magic-link rows.
   */
  async revokeMagicLinkSessionsForDomains(
    domains: string[],
    ts: number,
  ): Promise<{ userId: string; email: string; sessions: number; sessionIds: string[] }[]> {
    if (domains.length === 0) return [];
    const rows = await this.query.all<{ id: string; user_id: string; email: string }>(
      sql`SELECT s.id, s.user_id, u.email FROM sessions s JOIN users u ON u.id = s.user_id
        WHERE s.auth_method = 'magic_link' AND s.revoked_at IS NULL AND s.expires_at > ${ts}`,
    );
    const wanted = new Set(domains.map((domain) => domain.toLowerCase()));
    const byUser = new Map<string, { userId: string; email: string; ids: string[] }>();
    for (const row of rows) {
      const email = String(row.email).toLowerCase();
      const domain = email.split('@')[1] ?? '';
      if (!wanted.has(domain)) continue;
      const entry = byUser.get(String(row.user_id)) ?? { userId: String(row.user_id), email, ids: [] };
      entry.ids.push(String(row.id));
      byUser.set(entry.userId, entry);
    }
    const revoked: { userId: string; email: string; sessions: number; sessionIds: string[] }[] = [];
    for (const entry of byUser.values()) {
      const sessionIds: string[] = [];
      for (const id of entry.ids) {
        const { changes } = await this.query.run(
          sql`UPDATE sessions SET revoked_at = ${ts} WHERE id = ${id} AND revoked_at IS NULL`,
        );
        if (changes > 0) sessionIds.push(id);
      }
      if (sessionIds.length > 0) {
        revoked.push({ userId: entry.userId, email: entry.email, sessions: sessionIds.length, sessionIds });
      }
    }
    return revoked;
  }

  /**
   * Live sessions only (WEB-6): revoked or already-expired rows are filtered in SQL, before the
   * `LIMIT`, so the page is never filled with dead sessions that the caller would drop.
   */
  async listActiveSessions(userId: string, now: number): Promise<Session[]> {
    const rows = await this.query.all<Record<string, unknown>>(
      sql`SELECT * FROM sessions WHERE user_id = ${userId} AND revoked_at IS NULL AND expires_at > ${now} ORDER BY last_seen_at DESC LIMIT 100`,
    );
    return rows.map(mapSession);
  }

  async listSessions(userId: string): Promise<Session[]> {
    const rows = await this.query.all<Record<string, unknown>>(
      sql`SELECT * FROM sessions WHERE user_id = ${userId} ORDER BY last_seen_at DESC LIMIT 100`,
    );
    return rows.map(mapSession);
  }

  /* ---------------------------- magic links ---------------------------- */

  async insertMagicLink(link: MagicLink): Promise<void> {
    await this.query.run(sql`INSERT INTO magic_links (id, email, purpose, artifact_id, role, token_hash, expires_at, used_at, created_by, created_at)
      VALUES (${link.id}, ${link.email}, ${link.purpose}, ${link.artifactId}, ${link.role}, ${link.tokenHash}, ${link.expiresAt}, ${link.usedAt}, ${link.createdBy}, ${link.createdAt})`);
  }

  async findMagicLinkByTokenHash(tokenHash: string): Promise<MagicLink | undefined> {
    const row = await this.query.get<Record<string, unknown>>(
      sql`SELECT * FROM magic_links WHERE token_hash = ${tokenHash}`,
    );
    return row ? mapMagicLink(row) : undefined;
  }

  async findMagicLinkById(id: string): Promise<MagicLink | undefined> {
    const row = await this.query.get<Record<string, unknown>>(sql`SELECT * FROM magic_links WHERE id = ${id}`);
    return row ? mapMagicLink(row) : undefined;
  }

  /** Newest link invalidates older unexpired links for the same (email, purpose, artifact). */
  async invalidateMagicLinks(email: string, purpose: string, artifactId: string | null, ts: number): Promise<void> {
    if (artifactId === null) {
      await this.query.run(sql`UPDATE magic_links SET used_at = ${ts}
        WHERE email = ${email} AND purpose = ${purpose} AND used_at IS NULL AND artifact_id IS NULL`);
      return;
    }
    await this.query.run(sql`UPDATE magic_links SET used_at = ${ts}
      WHERE email = ${email} AND purpose = ${purpose} AND used_at IS NULL AND artifact_id = ${artifactId}`);
  }

  /** Atomic single-use redemption; returns true only for the winner. */
  async redeemMagicLink(tokenHash: string, now: number): Promise<boolean> {
    const { changes } = await this.query.run(sql`UPDATE magic_links SET used_at = ${now}
      WHERE token_hash = ${tokenHash} AND used_at IS NULL AND expires_at > ${now}`);
    return changes === 1;
  }

  async countMagicLinksSince(email: string, purpose: string, since: number): Promise<number> {
    const row = await this.query.get<Record<string, unknown>>(
      sql`SELECT COUNT(*) AS count FROM magic_links WHERE email = ${email} AND purpose = ${purpose} AND created_at >= ${since}`,
    );
    return row ? num(row.count) : 0;
  }

  async countMagicLinksForArtifactSince(artifactId: string, since: number): Promise<number> {
    const row = await this.query.get<Record<string, unknown>>(
      sql`SELECT COUNT(*) AS count FROM magic_links WHERE artifact_id = ${artifactId} AND created_at >= ${since}`,
    );
    return row ? num(row.count) : 0;
  }

  /* ----------------------------- API tokens ---------------------------- */

  async insertToken(token: ApiToken): Promise<void> {
    await this.query.run(sql`INSERT INTO api_tokens (id, user_id, kind, name, prefix, token_hash, scopes_json, artifact_scope_json, oauth_client_id, created_at, last_used_at, expires_at, revoked_at)
      VALUES (${token.id}, ${token.userId}, ${token.kind}, ${token.name}, ${token.prefix}, ${token.tokenHash}, ${JSON.stringify(token.scopes)}, ${token.artifactScopeJson}, ${token.oauthClientId}, ${token.createdAt}, ${token.lastUsedAt}, ${token.expiresAt}, ${token.revokedAt})`);
  }

  async findTokenByHash(tokenHash: string): Promise<ApiToken | undefined> {
    const row = await this.query.get<Record<string, unknown>>(
      sql`SELECT * FROM api_tokens WHERE token_hash = ${tokenHash}`,
    );
    return row ? mapToken(row) : undefined;
  }

  async findTokenById(id: string): Promise<ApiToken | undefined> {
    const row = await this.query.get<Record<string, unknown>>(sql`SELECT * FROM api_tokens WHERE id = ${id}`);
    return row ? mapToken(row) : undefined;
  }

  async touchToken(id: string, ts: number): Promise<void> {
    await this.query.run(sql`UPDATE api_tokens SET last_used_at = ${ts} WHERE id = ${id}`);
  }

  async recordMcpCheck(userId: string, tokenId: string, now: number): Promise<void> {
    await this.query.run(sql`UPDATE api_tokens SET last_mcp_check_at = ${now}
      WHERE id = ${tokenId} AND user_id = ${userId} AND revoked_at IS NULL
        AND (expires_at IS NULL OR expires_at > ${now})`);
  }

  async mcpConnection(userId: string, now: number) {
    // OAuth may be authorized on another token. Keep publishing rights tied to the
    // exact credential that passed the most recent check, never a union of grants.
    const row = await this.query.get<Record<string, unknown>>(sql`SELECT
        MAX(CASE WHEN kind = 'oauth' THEN 1 ELSE 0 END) OVER () AS oauth_active,
        kind, last_mcp_check_at, scopes_json, artifact_scope_json
      FROM api_tokens WHERE user_id = ${userId} AND revoked_at IS NULL
        AND (expires_at IS NULL OR expires_at > ${now})
      ORDER BY last_mcp_check_at DESC NULLS LAST, id LIMIT 1`);
    return {
      oauthAuthorized: Number(row?.oauth_active) === 1,
      checkedAt: numOrNull(row?.last_mcp_check_at),
      method: row?.kind === 'oauth' ? 'oauth' : 'static',
      scopes: parseScopesJson(strOrNull(row?.scopes_json)),
      restricted: row?.artifact_scope_json != null,
    };
  }

  async listTokens(userId: string): Promise<ApiToken[]> {
    const rows = await this.query.all<Record<string, unknown>>(
      sql`SELECT * FROM api_tokens WHERE user_id = ${userId} ORDER BY created_at DESC LIMIT 100`,
    );
    return rows.map(mapToken);
  }

  async revokeToken(userId: string, id: string, ts: number): Promise<ApiToken | undefined> {
    const token = await this.findTokenById(id);
    if (!token || token.userId !== userId) return undefined;
    await this.query.run(
      sql`UPDATE api_tokens SET revoked_at = ${ts} WHERE id = ${id} AND user_id = ${userId} AND revoked_at IS NULL`,
    );
    return token;
  }

  async revokeAllTokens(userId: string, ts: number): Promise<number> {
    const { changes } = await this.query.run(
      sql`UPDATE api_tokens SET revoked_at = ${ts} WHERE user_id = ${userId} AND revoked_at IS NULL`,
    );
    return changes;
  }

  /* ------------------------------ oauth -------------------------------- */

  private static mapOAuthClient(row: Record<string, unknown>): OAuthClient {
    return {
      id: String(row.id),
      clientName: String(row.client_name),
      redirectUris: parseJson<string[]>(row.redirect_uris_json, []),
      grantTypes: parseJson<string[]>(row.grant_types_json, []),
      createdAt: num(row.created_at),
    };
  }

  private static mapAuthCode(row: Record<string, unknown>): OAuthAuthCode {
    return {
      id: String(row.id),
      clientId: String(row.client_id),
      userId: String(row.user_id),
      redirectUri: String(row.redirect_uri),
      scopes: parseJson<string[]>(row.scopes_json, []),
      artifactScope: parseJson<string[] | null>(row.artifact_scope_json, null),
      codeChallenge: String(row.code_challenge),
      codeChallengeMethod: String(row.code_challenge_method),
      expiresAt: num(row.expires_at),
      usedAt: numOrNull(row.used_at),
      createdAt: num(row.created_at),
    };
  }

  private static mapDeviceCode(row: Record<string, unknown>): OAuthDeviceCode {
    return {
      id: String(row.id),
      deviceCodeHash: String(row.device_code_hash),
      userCode: String(row.user_code),
      clientId: String(row.client_id),
      scopes: parseJson<string[]>(row.scopes_json, []),
      artifactScope: parseJson<string[] | null>(row.artifact_scope_json, null),
      status: String(row.status) as OAuthDeviceCode['status'],
      userId: strOrNull(row.user_id),
      intervalSeconds: num(row.interval_seconds),
      expiresAt: num(row.expires_at),
      approvedAt: numOrNull(row.approved_at),
      consumedAt: numOrNull(row.consumed_at),
      createdAt: num(row.created_at),
    };
  }

  private static mapRefreshToken(row: Record<string, unknown>): OAuthRefreshToken {
    return {
      id: String(row.id),
      familyId: String(row.family_id),
      userId: String(row.user_id),
      clientId: String(row.client_id),
      tokenHash: String(row.token_hash),
      scopes: parseJson<string[]>(row.scopes_json, []),
      artifactScope: parseJson<string[] | null>(row.artifact_scope_json, null),
      replacedById: strOrNull(row.replaced_by_id),
      expiresAt: num(row.expires_at),
      revokedAt: numOrNull(row.revoked_at),
      createdAt: num(row.created_at),
    };
  }

  async insertOAuthClient(client: OAuthClient): Promise<void> {
    await this.query.run(sql`INSERT INTO oauth_clients (id, client_name, redirect_uris_json, grant_types_json, created_at)
      VALUES (${client.id}, ${client.clientName}, ${JSON.stringify(client.redirectUris)}, ${JSON.stringify(client.grantTypes)}, ${client.createdAt})`);
  }

  /** CIMD: the approved document replaces the previous snapshot for the same client_id URL. */
  async upsertOAuthClient(client: OAuthClient): Promise<void> {
    await this.query.run(sql`INSERT INTO oauth_clients (id, client_name, redirect_uris_json, grant_types_json, created_at)
      VALUES (${client.id}, ${client.clientName}, ${JSON.stringify(client.redirectUris)}, ${JSON.stringify(client.grantTypes)}, ${client.createdAt})
      ON CONFLICT (id) DO UPDATE SET
        client_name = excluded.client_name,
        redirect_uris_json = excluded.redirect_uris_json,
        grant_types_json = excluded.grant_types_json`);
  }

  async findOAuthClient(id: string): Promise<OAuthClient | undefined> {
    const row = await this.query.get<Record<string, unknown>>(sql`SELECT * FROM oauth_clients WHERE id = ${id}`);
    return row ? Repo.mapOAuthClient(row) : undefined;
  }

  async insertAuthCode(code: OAuthAuthCode): Promise<void> {
    await this.query.run(sql`INSERT INTO oauth_auth_codes
      (id, client_id, user_id, redirect_uri, scopes_json, artifact_scope_json, code_challenge, code_challenge_method, expires_at, used_at, created_at)
      VALUES (${code.id}, ${code.clientId}, ${code.userId}, ${code.redirectUri}, ${JSON.stringify(code.scopes)}, ${code.artifactScope ? JSON.stringify(code.artifactScope) : null}, ${code.codeChallenge}, ${code.codeChallengeMethod}, ${code.expiresAt}, ${code.usedAt}, ${code.createdAt})`);
  }

  async findAuthCode(id: string): Promise<OAuthAuthCode | undefined> {
    const row = await this.query.get<Record<string, unknown>>(sql`SELECT * FROM oauth_auth_codes WHERE id = ${id}`);
    return row ? Repo.mapAuthCode(row) : undefined;
  }

  /** Atomic single-use redemption of an authorization code. */
  async consumeAuthCode(id: string, now: number): Promise<boolean> {
    const { changes } = await this.query.run(sql`UPDATE oauth_auth_codes SET used_at = ${now}
      WHERE id = ${id} AND used_at IS NULL AND expires_at > ${now}`);
    return changes === 1;
  }

  async insertDeviceCode(code: OAuthDeviceCode): Promise<void> {
    await this.query.run(sql`INSERT INTO oauth_device_codes
      (id, device_code_hash, user_code, client_id, scopes_json, artifact_scope_json, status, user_id, interval_seconds, expires_at, approved_at, consumed_at, created_at)
      VALUES (${code.id}, ${code.deviceCodeHash}, ${code.userCode}, ${code.clientId}, ${JSON.stringify(code.scopes)}, ${code.artifactScope ? JSON.stringify(code.artifactScope) : null}, ${code.status}, ${code.userId}, ${code.intervalSeconds}, ${code.expiresAt}, ${code.approvedAt}, ${code.consumedAt}, ${code.createdAt})`);
  }

  async findDeviceCodeByHash(hash: string): Promise<OAuthDeviceCode | undefined> {
    const row = await this.query.get<Record<string, unknown>>(
      sql`SELECT * FROM oauth_device_codes WHERE device_code_hash = ${hash}`,
    );
    return row ? Repo.mapDeviceCode(row) : undefined;
  }

  async findDeviceCodeByUserCode(userCode: string): Promise<OAuthDeviceCode | undefined> {
    const row = await this.query.get<Record<string, unknown>>(
      sql`SELECT * FROM oauth_device_codes WHERE user_code = ${userCode}`,
    );
    return row ? Repo.mapDeviceCode(row) : undefined;
  }

  async decideDeviceCode(
    id: string,
    status: 'approved' | 'denied',
    userId: string,
    now: number,
  ): Promise<boolean> {
    const { changes } = await this.query.run(sql`UPDATE oauth_device_codes
      SET status = ${status}, user_id = ${userId}, approved_at = ${now}
      WHERE id = ${id} AND status = 'pending' AND expires_at > ${now}`);
    return changes === 1;
  }

  async consumeDeviceCode(id: string, now: number): Promise<boolean> {
    const { changes } = await this.query.run(sql`UPDATE oauth_device_codes
      SET status = 'consumed', consumed_at = ${now}
      WHERE id = ${id} AND status = 'approved' AND consumed_at IS NULL`);
    return changes === 1;
  }

  async insertRefreshToken(token: OAuthRefreshToken): Promise<void> {
    await this.query.run(sql`INSERT INTO oauth_refresh_tokens
      (id, family_id, user_id, client_id, token_hash, scopes_json, artifact_scope_json, replaced_by_id, expires_at, revoked_at, created_at)
      VALUES (${token.id}, ${token.familyId}, ${token.userId}, ${token.clientId}, ${token.tokenHash}, ${JSON.stringify(token.scopes)}, ${token.artifactScope ? JSON.stringify(token.artifactScope) : null}, ${token.replacedById}, ${token.expiresAt}, ${token.revokedAt}, ${token.createdAt})`);
  }

  async findRefreshTokenByHash(hash: string): Promise<OAuthRefreshToken | undefined> {
    const row = await this.query.get<Record<string, unknown>>(
      sql`SELECT * FROM oauth_refresh_tokens WHERE token_hash = ${hash}`,
    );
    return row ? Repo.mapRefreshToken(row) : undefined;
  }

  async markRefreshTokenReplaced(id: string, replacedById: string, now: number): Promise<void> {
    await this.query.run(sql`UPDATE oauth_refresh_tokens SET replaced_by_id = ${replacedById}, revoked_at = ${now}
      WHERE id = ${id} AND replaced_by_id IS NULL`);
  }

  /** Reuse detection: revoke every refresh token in a family. */
  async revokeRefreshFamily(familyId: string, now: number): Promise<number> {
    const { changes } = await this.query.run(sql`UPDATE oauth_refresh_tokens SET revoked_at = ${now}
      WHERE family_id = ${familyId} AND revoked_at IS NULL`);
    return changes;
  }

  /** Revoke access tokens minted for one OAuth client (family reuse response). */
  async revokeOAuthAccessTokens(userId: string, clientId: string, now: number): Promise<number> {
    const { changes } = await this.query.run(sql`UPDATE api_tokens SET revoked_at = ${now}
      WHERE user_id = ${userId} AND oauth_client_id = ${clientId} AND revoked_at IS NULL`);
    return changes;
  }

  /* --------------------------- pending actions -------------------------- */

  async insertPendingAction(action: PendingAction): Promise<void> {
    await this.query.run(sql`INSERT INTO pending_actions (id, kind, artifact_id, payload_json, code, requested_by, token_id, expires_at, resolved_at, resolved_by, resolution)
      VALUES (${action.id}, ${action.kind}, ${action.artifactId}, ${JSON.stringify(action.payload)}, ${action.code}, ${action.requestedBy}, ${action.tokenId}, ${action.expiresAt}, ${action.resolvedAt}, ${action.resolvedBy}, ${action.resolution})`);
  }

  async findPendingActionById(id: string): Promise<PendingAction | undefined> {
    const row = await this.query.get<Record<string, unknown>>(
      sql`SELECT * FROM pending_actions WHERE id = ${id}`,
    );
    return row ? mapPendingAction(row) : undefined;
  }

  async listPendingActionsForUser(userId: string, includeResolved = false): Promise<PendingAction[]> {
    const rows = includeResolved
      ? await this.query.all<Record<string, unknown>>(
          sql`SELECT * FROM pending_actions WHERE requested_by = ${userId} ORDER BY expires_at DESC LIMIT 100`,
        )
      : await this.query.all<Record<string, unknown>>(
          sql`SELECT * FROM pending_actions WHERE requested_by = ${userId} AND resolved_at IS NULL ORDER BY expires_at DESC LIMIT 100`,
        );
    return rows.map(mapPendingAction);
  }

  async countOpenPendingActions(filter: { requestedBy?: string; artifactId?: string; kind?: string; since?: number }): Promise<number> {
    const clauses = [sql`resolved_at IS NULL`];
    if (filter.requestedBy) clauses.push(sql`requested_by = ${filter.requestedBy}`);
    if (filter.artifactId) clauses.push(sql`artifact_id = ${filter.artifactId}`);
    if (filter.kind) clauses.push(sql`kind = ${filter.kind}`);
    if (filter.since !== undefined) clauses.push(sql`expires_at >= ${filter.since}`);
    const row = await this.query.get<Record<string, unknown>>(
      sql`SELECT COUNT(*) AS count FROM pending_actions WHERE ${sql.join(clauses, sql` AND `)}`,
    );
    return row ? num(row.count) : 0;
  }

  /** Atomic resolution; only the first caller wins. */
  async resolvePendingAction(
    id: string,
    resolution: PendingActionResolution,
    resolvedBy: string,
    ts: number,
  ): Promise<boolean> {
    const { changes } = await this.query.run(sql`UPDATE pending_actions
      SET resolved_at = ${ts}, resolved_by = ${resolvedBy}, resolution = ${resolution}
      WHERE id = ${id} AND resolved_at IS NULL`);
    return changes === 1;
  }

  async expirePendingActions(now: number): Promise<number> {
    const { changes } = await this.query.run(sql`UPDATE pending_actions
      SET resolved_at = ${now}, resolution = 'expired'
      WHERE resolved_at IS NULL AND expires_at <= ${now}`);
    return changes;
  }

  /* ----------------------------- artifacts ----------------------------- */

  async insertArtifact(input: NewArtifactInput): Promise<void> {
    const isTemplate = input.isTemplate === true;
    const templateCategory = isTemplate ? (input.templateCategory ?? null) : null;
    const templateVisibility = isTemplate ? (input.templateVisibility ?? 'shared') : 'shared';
    await this.query.run(sql`INSERT INTO artifacts (id, slug, owner_id, type, title, icon, description, capabilities_json, connector_tools_json, storage_mode, public, agent_share_lock, session_id, forked_from, is_template, template_category, template_visibility, max_versions, current_version, created_at, updated_at, expires_at, deleted_at, purge_after)
      VALUES (${input.id}, ${input.slug}, ${input.ownerId}, ${input.type}, ${input.title}, ${input.icon ?? null}, ${input.description ?? null}, ${JSON.stringify(input.capabilities)}, ${JSON.stringify(input.connectorTools ?? [])}, ${input.storageMode ?? null}, ${false}, ${false}, ${input.sessionId ?? null}, ${input.forkedFrom ?? null}, ${isTemplate}, ${templateCategory}, ${templateVisibility}, ${input.maxVersions ?? null}, ${1}, ${input.createdAt}, ${input.createdAt}, ${input.expiresAt ?? null}, ${null}, ${null})`);
  }

  async findArtifactBySlug(slug: string, options: { includeDeleted?: boolean } = {}): Promise<Artifact | undefined> {
    const row = options.includeDeleted
      ? await this.query.get<Record<string, unknown>>(sql`SELECT * FROM artifacts WHERE slug = ${slug}`)
      : await this.query.get<Record<string, unknown>>(
          sql`SELECT * FROM artifacts WHERE slug = ${slug} AND deleted_at IS NULL`,
        );
    return row ? mapArtifact(row) : undefined;
  }

  async findArtifactById(id: string, options: { includeDeleted?: boolean } = {}): Promise<Artifact | undefined> {
    const row = options.includeDeleted
      ? await this.query.get<Record<string, unknown>>(sql`SELECT * FROM artifacts WHERE id = ${id}`)
      : await this.query.get<Record<string, unknown>>(
          sql`SELECT * FROM artifacts WHERE id = ${id} AND deleted_at IS NULL`,
        );
    return row ? mapArtifact(row) : undefined;
  }

  async findArtifactBySlugAnyState(slug: string): Promise<Artifact | undefined> {
    return this.findArtifactBySlug(slug, { includeDeleted: true });
  }

  async updateArtifactMeta(
    id: string,
    patch: { title?: string; icon?: string | null; description?: string | null; capabilities?: Capability[]; updatedAt: number },
  ): Promise<void> {
    if (patch.title !== undefined) await this.query.run(sql`UPDATE artifacts SET title = ${patch.title} WHERE id = ${id}`);
    if (patch.icon !== undefined) await this.query.run(sql`UPDATE artifacts SET icon = ${patch.icon} WHERE id = ${id}`);
    if (patch.description !== undefined) {
      await this.query.run(sql`UPDATE artifacts SET description = ${patch.description} WHERE id = ${id}`);
    }
    if (patch.capabilities !== undefined) {
      await this.query.run(
        sql`UPDATE artifacts SET capabilities_json = ${JSON.stringify(patch.capabilities)} WHERE id = ${id}`,
      );
    }
    await this.query.run(sql`UPDATE artifacts SET updated_at = ${patch.updatedAt} WHERE id = ${id}`);
  }

  /** Publish a new version atomically with optimistic locking (VS-3). */
  async commitVersion(
    artifactId: string,
    expectedParent: number | null,
    version: NewVersionInput,
    hook?: VersionCommitHook,
  ): Promise<boolean> {
    return this.transaction(async (tx) => {
      const lockClause = this.dialect === 'postgres' ? sql` FOR UPDATE` : sql``;
      const current = await tx.query.get<Record<string, unknown>>(
        sql`SELECT current_version FROM artifacts WHERE id = ${artifactId} AND deleted_at IS NULL${lockClause}`,
      );
      if (!current) return false;
      const currentVersion = num(current.current_version);
      if (hook?.beforeInsert && !(await hook.beforeInsert(tx, currentVersion))) return false;
      if (expectedParent !== null && expectedParent !== currentVersion) return false;
      await tx.insertVersion(version);
      await tx.query.run(
        sql`UPDATE artifacts SET current_version = ${version.version}, updated_at = ${version.createdAt}, title = ${version.title}, capabilities_json = ${JSON.stringify(version.capabilities)} WHERE id = ${artifactId}`,
      );
      await hook?.afterInsert?.(tx, version.version);
      return true;
    });
  }

  async setArtifactStorageMode(
    id: string,
    storageMode: 'shared' | 'personal' | null,
    updatedAt: number,
  ): Promise<void> {
    await this.query.run(
      sql`UPDATE artifacts SET storage_mode = ${storageMode}, updated_at = ${updatedAt} WHERE id = ${id}`,
    );
  }

  async softDeleteArtifact(id: string, deletedAt: number, purgeAfter: number): Promise<boolean> {
    const { changes } = await this.query.run(
      sql`UPDATE artifacts SET deleted_at = ${deletedAt}, purge_after = ${purgeAfter}, updated_at = ${deletedAt} WHERE id = ${id} AND deleted_at IS NULL`,
    );
    return changes === 1;
  }

  async restoreArtifact(id: string, updatedAt: number): Promise<void> {
    await this.query.run(
      sql`UPDATE artifacts SET deleted_at = ${null}, purge_after = ${null}, updated_at = ${updatedAt} WHERE id = ${id}`,
    );
  }

  /** CM-8 legal hold: blocks retention soft-delete/purge and manual deletion. */
  async setArtifactLegalHold(id: string, held: boolean, reason: string | null, updatedAt: number): Promise<void> {
    await this.query.run(
      sql`UPDATE artifacts SET legal_hold = ${held}, legal_hold_reason = ${reason}, updated_at = ${updatedAt} WHERE id = ${id}`,
    );
  }

  /** Artifacts past the retention window that are still live and not held (CM-8). */
  async listRetentionCandidates(cutoff: number, limit = 200): Promise<Artifact[]> {
    const rows = await this.query.all<Record<string, unknown>>(
      sql`SELECT * FROM artifacts WHERE deleted_at IS NULL AND legal_hold = ${false}
        AND updated_at < ${cutoff} ORDER BY updated_at ASC LIMIT ${limit}`,
    );
    return rows.map(mapArtifact);
  }

  /** Soft-deleted artifacts whose purge grace expired (held rows are excluded). */
  async listPurgeCandidates(now: number, limit = 200): Promise<Artifact[]> {
    const rows = await this.query.all<Record<string, unknown>>(
      sql`SELECT * FROM artifacts WHERE deleted_at IS NOT NULL AND legal_hold = ${false}
        AND purge_after IS NOT NULL AND purge_after <= ${now} ORDER BY deleted_at ASC LIMIT ${limit}`,
    );
    return rows.map(mapArtifact);
  }

  /**
   * Hard-delete one artifact and everything that hangs off it. Child rows go first so the
   * operation is safe on dialects without ON DELETE CASCADE on every FK.
   * Returns `true` only if this caller claimed and deleted the row (`changes === 1`).
   */
  async purgeArtifact(id: string): Promise<boolean> {
    return (await this.purgeArtifactWithBlobs(id)) !== null;
  }

  /** Return only hashes whose references were removed by the winning purge. */
  async purgeArtifactWithBlobs(id: string): Promise<string[] | null> {
    return this.transaction(async (tx) => {
      const lockClause = this.dialect === 'postgres' ? sql` FOR UPDATE` : sql``;
      const existing = await tx.query.get<Record<string, unknown>>(
        sql`SELECT id FROM artifacts WHERE id = ${id} AND legal_hold = ${false}${lockClause}`,
      );
      if (!existing) return null;
      await tx.query.run(sql`DELETE FROM artifact_storage WHERE artifact_id = ${id}`);
      // Enqueue instead of unlinking between another writer's blob stage and row commit.
      const assets = await tx.listAssets(id);
      for (const asset of assets.sort((a, b) => a.sha256.localeCompare(b.sha256))) {
        await tx.queueAssetRemoval(asset.sha256, asset.bytes);
      }
      await tx.query.run(sql`DELETE FROM artifact_assets WHERE artifact_id = ${id}`);
      await tx.query.run(
        sql`DELETE FROM comment_reactions WHERE comment_id IN (SELECT id FROM comments WHERE artifact_id = ${id})`,
      );
      await tx.query.run(
        sql`DELETE FROM comment_mentions WHERE comment_id IN (SELECT id FROM comments WHERE artifact_id = ${id})`,
      );
      await tx.query.run(
        sql`DELETE FROM inbox_mention_dismissals WHERE comment_id IN (SELECT id FROM comments WHERE artifact_id = ${id})`,
      );
      // Run summaries reference both the artifact and its comments; remove them before either row.
      await tx.query.run(sql`DELETE FROM agent_runs WHERE artifact_id = ${id}`);
      await tx.query.run(sql`DELETE FROM artifact_check_runs WHERE artifact_id = ${id}`);
      await tx.query.run(sql`DELETE FROM artifact_check_outcomes WHERE artifact_id = ${id}`);
      await tx.query.run(sql`DELETE FROM edit_proposal_check_runs WHERE artifact_id = ${id}`);
      await tx.query.run(sql`DELETE FROM edit_proposal_check_outcomes WHERE artifact_id = ${id}`);
      await tx.query.run(sql`DELETE FROM artifact_inspection_summaries WHERE artifact_id = ${id}`);
      await tx.query.run(sql`DELETE FROM artifact_inspection_claims WHERE artifact_id = ${id}`);
      // Source pins hang off both endpoints of the edge: drop rows where this artifact is the
      // dependent or the pinned source, so a purge never leaves a dangling id behind.
      await tx.query.run(
        sql`DELETE FROM artifact_dependencies WHERE artifact_id = ${id} OR source_artifact_id = ${id}`,
      );
      await tx.query.run(sql`DELETE FROM comments WHERE artifact_id = ${id}`);
      await tx.query.run(sql`DELETE FROM pending_edit_requests WHERE artifact_id = ${id}`);
      await tx.query.run(sql`DELETE FROM collab_state WHERE artifact_id = ${id}`);
      await tx.query.run(sql`DELETE FROM artifact_stars WHERE artifact_id = ${id}`);
      await tx.query.run(sql`DELETE FROM artifact_tags WHERE artifact_id = ${id}`);
      await tx.query.run(sql`DELETE FROM grants WHERE artifact_id = ${id}`);
      await tx.query.run(sql`DELETE FROM artifact_refresh_schedules WHERE artifact_id = ${id}`);
      await tx.query.run(sql`DELETE FROM edit_proposals WHERE artifact_id = ${id}`);
      await tx.query.run(sql`DELETE FROM artifact_links WHERE source_artifact_id = ${id}`);
      await tx.query.run(sql`DELETE FROM artifact_versions WHERE artifact_id = ${id}`);
      const { changes } = await tx.query.run(sql`DELETE FROM artifacts WHERE id = ${id}`);
      return changes === 1 ? assets.map((asset) => asset.sha256) : null;
    });
  }

  async listHeldArtifacts(limit = 200): Promise<Artifact[]> {
    const rows = await this.query.all<Record<string, unknown>>(
      sql`SELECT * FROM artifacts WHERE legal_hold = ${true} ORDER BY updated_at DESC LIMIT ${limit}`,
    );
    return rows.map(mapArtifact);
  }

  async listDeletedArtifacts(limit = 200): Promise<Artifact[]> {
    const rows = await this.query.all<Record<string, unknown>>(
      sql`SELECT * FROM artifacts WHERE deleted_at IS NOT NULL ORDER BY deleted_at ASC LIMIT ${limit}`,
    );
    return rows.map(mapArtifact);
  }

  /** RD-3 embed toggle; cleared together with the public link (AD-2). */
  async setArtifactEmbedEnabled(id: string, enabled: boolean, updatedAt: number): Promise<void> {
    await this.query.run(
      sql`UPDATE artifacts SET embed_enabled = ${enabled}, updated_at = ${updatedAt} WHERE id = ${id}`,
    );
  }

  async setArtifactPublicNoticeEnabled(id: string, enabled: boolean, updatedAt: number): Promise<void> {
    await this.query.run(
      sql`UPDATE artifacts SET public_notice_enabled = ${enabled}, updated_at = ${updatedAt} WHERE id = ${id}`,
    );
  }

  async setArtifactFocusModeDefault(id: string, enabled: boolean, updatedAt: number): Promise<void> {
    await this.query.run(
      sql`UPDATE artifacts SET focus_mode_default = ${enabled}, updated_at = ${updatedAt} WHERE id = ${id}`,
    );
  }

  async setArtifactPublic(id: string, isPublic: boolean, updatedAt: number): Promise<void> {
    await this.query.run(
      sql`UPDATE artifacts SET public = ${isPublic}, updated_at = ${updatedAt} WHERE id = ${id}`,
    );
  }

  async setArtifactShareLock(id: string, locked: boolean, updatedAt: number): Promise<void> {
    await this.query.run(
      sql`UPDATE artifacts SET agent_share_lock = ${locked}, updated_at = ${updatedAt} WHERE id = ${id}`,
    );
  }

  async transferArtifact(id: string, ownerId: string, updatedAt: number): Promise<void> {
    await this.query.run(
      sql`UPDATE artifacts SET owner_id = ${ownerId}, updated_at = ${updatedAt} WHERE id = ${id}`,
    );
  }

  async listPublicArtifacts(): Promise<Artifact[]> {
    const rows = await this.query.all<Record<string, unknown>>(
      sql`SELECT * FROM artifacts WHERE public = ${true} AND deleted_at IS NULL ORDER BY updated_at DESC`,
    );
    return rows.map(mapArtifact);
  }

  async listArtifactsForOwner(ownerId: string): Promise<Artifact[]> {
    const rows = await this.query.all<Record<string, unknown>>(
      sql`SELECT * FROM artifacts WHERE owner_id = ${ownerId} AND deleted_at IS NULL ORDER BY updated_at DESC`,
    );
    return rows.map(mapArtifact);
  }

  async listAllNonDeletedSlugs(): Promise<{ id: string; slug: string }[]> {
    const rows = await this.query.all<Record<string, unknown>>(
      sql`SELECT id, slug FROM artifacts WHERE deleted_at IS NULL`,
    );
    return rows.map((row) => ({ id: String(row.id), slug: String(row.slug) }));
  }

  /**
   * Gallery listing with scope, full-text-ish search, type filter, and keyset pagination (LC-4).
   * Joins the current version so search covers text content and bundle file contents.
   */
  /**
   * Gallery listing with scope, full-text-ish search, type/folder/star/tag filters, and
   * keyset pagination (LC-4, AC-7, WEB-1). Joins the current version so search covers text
   * content and bundle file contents.
   */
  async listArtifacts(filter: ArtifactListFilter): Promise<{ items: ArtifactSummaryRow[]; nextCursor: string | null; total?: number }> {
    const limit = Math.min(Math.max(filter.limit ?? 20, 1), 100);
    const now = Date.now();
    const hasQuery = Boolean(filter.query && filter.query.trim().length > 0);
    const clauses = [
      sql`a.deleted_at IS NULL`,
      sql`(a.expires_at IS NULL OR a.expires_at > ${now} OR a.legal_hold = ${true})`,
    ];
    const needsVersionJoin = Boolean(hasQuery || filter.galleryMetadata || filter.includePreview);
    const joins = needsVersionJoin
      ? sql`LEFT JOIN artifact_versions v ON v.artifact_id = a.id AND v.version = a.current_version JOIN users u ON u.id = a.owner_id`
      : sql`JOIN users u ON u.id = a.owner_id`;
    let grantRank = sql`NULL`;

    if (filter.scope === 'mine') {
      if (!filter.userId) return { items: [], nextCursor: null };
      clauses.push(sql`a.owner_id = ${filter.userId}`);
    } else if (filter.scope === 'public') {
      clauses.push(sql`a.public = ${true}`);
    } else if (filter.scope === 'session') {
      if (!filter.sessionId) return { items: [], nextCursor: null };
      clauses.push(sql`a.session_id = ${filter.sessionId}`);
      if (filter.userId) clauses.push(sql`a.owner_id = ${filter.userId}`);
    } else if (filter.scope === 'folder') {
      if (!filter.folderId) return { items: [], nextCursor: null };
      clauses.push(sql`a.folder_id = ${filter.folderId}`);
    } else if (filter.scope === 'templates') {
      // M27: templates the caller can read — owned, shared with them, or public.
      clauses.push(sql`a.is_template = ${true}`);
      const visible: SQL[] = [];
      if (filter.publicAllowed !== false) visible.push(sql`a.public = ${true}`);
      if (filter.userId) {
        visible.push(sql`a.owner_id = ${filter.userId}`);
        visible.push(sql`a.template_visibility = ${'workspace'}`);
        const emails = filter.emails ?? [];
        const groupIds = filter.groupIds ?? [];
        if (emails.length > 0 || groupIds.length > 0) {
          const principalClauses = sql.join(
            [
              ...emails.map((email) => sql`(g.principal = ${email} AND g.principal_kind = 'email')`),
              ...groupIds.map((id) => sql`(g.principal = ${id} AND g.principal_kind = 'group')`),
            ],
            sql` OR `,
          );
          visible.push(
            sql`EXISTS (SELECT 1 FROM grants g WHERE g.artifact_id = a.id AND g.status = 'active' AND (g.expires_at IS NULL OR g.expires_at > ${now}) AND (${principalClauses}))`,
          );
        }
        const folderIds = filter.folderIds ?? [];
        if (folderIds.length > 0) {
          const idClauses = sql.join(
            folderIds.map((id) => sql`${id}`),
            sql`, `,
          );
          visible.push(sql`a.folder_id IN (${idClauses})`);
        }
      }
      if (visible.length === 0) return { items: [], nextCursor: null };
      clauses.push(sql`(${sql.join(visible, sql` OR `)})`);
      if (filter.category) clauses.push(sql`a.template_category = ${filter.category}`);
    } else {
      const emails = filter.emails ?? [];
      if (!filter.userId) return { items: [], nextCursor: null };
      const folderIds = filter.folderIds ?? [];
      const groupIds = filter.groupIds ?? [];
      const accessClauses: SQL[] = [];
      if (emails.length > 0 || groupIds.length > 0) {
        const emailClauses = sql.join(
          [
            ...emails.map((email) => sql`(g.principal = ${email} AND g.principal_kind = 'email')`),
            ...groupIds.map((id) => sql`(g.principal = ${id} AND g.principal_kind = 'group')`),
          ],
          sql` OR `,
        );
        accessClauses.push(
          sql`EXISTS (SELECT 1 FROM grants g WHERE g.artifact_id = a.id AND g.status = 'active' AND (g.expires_at IS NULL OR g.expires_at > ${now}) AND (${emailClauses}))`,
        );
      }
      if (folderIds.length > 0) {
        const idClauses = sql.join(
          folderIds.map((id) => sql`${id}`),
          sql`, `,
        );
        accessClauses.push(sql`a.folder_id IN (${idClauses})`);
      }
      if (accessClauses.length === 0) return { items: [], nextCursor: null };
      clauses.push(sql`(${sql.join(accessClauses, sql` OR `)})`);
      clauses.push(sql`a.owner_id <> ${filter.userId}`);
    }

    if (
      filter.userId &&
      (filter.scope === 'shared' || filter.scope === 'folder' || filter.scope === 'templates')
    ) {
      const emails = filter.emails ?? [];
      const groupIds = filter.groupIds ?? [];
      if (emails.length > 0 || groupIds.length > 0) {
        const roleClauses = sql.join(
          [
            ...emails.map(
              (email) => sql`(g2.principal = ${email} AND g2.principal_kind = 'email' AND g2.status = 'active' AND (g2.expires_at IS NULL OR g2.expires_at > ${now}))`,
            ),
            ...groupIds.map(
              (id) => sql`(g2.principal = ${id} AND g2.principal_kind = 'group' AND g2.status = 'active' AND (g2.expires_at IS NULL OR g2.expires_at > ${now}))`,
            ),
          ],
          sql` OR `,
        );
        grantRank = sql`(SELECT MAX(CASE g2.role WHEN 'owner' THEN 5 WHEN 'co_owner' THEN 4 WHEN 'editor' THEN 3 WHEN 'contributor' THEN 2 ELSE 1 END)
          FROM grants g2 WHERE g2.artifact_id = a.id AND (${roleClauses}))`;
      }
    }

    const openCount = sql`(SELECT COUNT(*) FROM edit_proposals ep WHERE ep.artifact_id = a.id AND ep.status = 'open')`;
    if (filter.reviewFolderIds) {
      if (!filter.userId || !filter.galleryMetadata) return { items: [], nextCursor: null };
      const inherited = (ids: string[]) => ids.length
        ? sql`a.folder_id IN (${sql.join(ids.map((id) => sql`${id}`), sql`, `)})`
        : sql`FALSE`;
      clauses.push(sql`a.public = ${false} AND ${openCount} > 0 AND (
        a.owner_id = ${filter.userId} OR ${grantRank} >= 4 OR ${inherited(filter.reviewOwnerFolderIds ?? [])}
        OR (a.agent_proposal_lock = ${false} AND (${grantRank} >= 3 OR ${inherited(filter.reviewFolderIds)}))
      )`);
    }
    if (filter.type) clauses.push(sql`a.type = ${filter.type}`);
    if (filter.slugs) {
      if (filter.slugs.length === 0) return { items: [], nextCursor: null };
      const slugClauses = sql.join(
        filter.slugs.map((slug) => sql`${slug}`),
        sql`, `,
      );
      clauses.push(sql`a.slug IN (${slugClauses})`);
    }
    if (filter.folderId && filter.scope !== 'folder') clauses.push(sql`a.folder_id = ${filter.folderId}`);
    if (filter.tag) {
      clauses.push(
        sql`EXISTS (SELECT 1 FROM artifact_tags t WHERE t.artifact_id = a.id AND t.tag = ${filter.tag})`,
      );
    }
    if (filter.starredBy) {
      clauses.push(
        sql`EXISTS (SELECT 1 FROM artifact_stars s WHERE s.artifact_id = a.id AND s.user_id = ${filter.starredBy})`,
      );
    }

    if (hasQuery) {
      // A literal `%` or `_` in the search box must not widen into a wildcard (AC-8: no
      // over-broad reads), so the needle is escaped and matched with an explicit ESCAPE.
      const like = `%${escapeLike(filter.query!.trim().toLowerCase())}%`;
      clauses.push(
        sql`(LOWER(a.title) LIKE ${like} ESCAPE '\\' OR LOWER(COALESCE(v.content, '')) LIKE ${like} ESCAPE '\\' OR LOWER(COALESCE(v.files_json, '')) LIKE ${like} ESCAPE '\\')`,
      );
    }

    let total: number | undefined;
    if (filter.offset !== undefined) {
      const countRow = await this.query.get<{ total: unknown }>(
        sql`SELECT COUNT(*) AS total FROM artifacts a ${joins} WHERE ${sql.join(clauses, sql` AND `)}`,
      );
      total = num(countRow?.total ?? 0);
    }

    const cursor = filter.cursor ? decodeCursor(filter.cursor) : null;
    if (cursor) {
      clauses.push(
        filter.orderById
          ? sql`a.id < ${cursor.id}`
          : sql`(a.updated_at < ${cursor.updatedAt} OR (a.updated_at = ${cursor.updatedAt} AND a.id < ${cursor.id}))`,
      );
    }

    const wantPreview = Boolean(filter.includePreview);
    const metadata = sql`${
      filter.galleryMetadata
        ? sql`, ${openCount} AS open_count, substr(v.change_note, 1, 120) AS last_change, v.created_via AS last_client`
        : sql``
    }${
      wantPreview
        ? sql`, substr(v.content, 1, 65536) AS preview_source, substr(v.files_json, 1, 4096) AS preview_files, v.language AS preview_language`
        : sql``
    }`;
    const offsetClause = filter.offset !== undefined && !cursor ? sql` OFFSET ${filter.offset}` : sql``;
    const orderBy = artifactOrderBy(filter, grantRank);
    const rows = await this.query.all<Record<string, unknown>>(
      sql`SELECT a.*, u.email AS owner_email, u.display_name AS owner_display_name, ${grantRank} AS grant_rank ${metadata} FROM artifacts a ${joins}
        WHERE ${sql.join(clauses, sql` AND `)}
        ORDER BY ${orderBy}
        LIMIT ${limit + 1}${offsetClause}`,
    );

    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;
    const rankToRole = (rank: number | null): string =>
      rank === 5
        ? 'owner'
        : rank === 4
          ? 'co_owner'
          : rank === 3
            ? 'editor'
            : rank === 2
              ? 'contributor'
              : 'viewer';
    const items = page.map((row) => {
      let role = 'owner';
      if (filter.userId && String(row.owner_id) !== filter.userId) {
        const rank = row.grant_rank === null || row.grant_rank === undefined ? null : num(row.grant_rank);
        role = rank === null ? 'viewer' : rankToRole(rank);
      }
      const mapped = mapArtifact(row);
      return {
        ...mapped,
        ownerEmail: String(row.owner_email),
        ownerDisplayName: strOrNull(row.owner_display_name),
        role,
        ...(filter.galleryMetadata ? {
          openProposals: num(row.open_count),
          lastChange: strOrNull(row.last_change),
          lastClient: strOrNull(row.last_client),
        } : {}),
        ...(wantPreview ? {
          preview: extractArtifactPreview(
            mapped.type,
            mapped.title,
            strOrNull(row.preview_source),
            strOrNull(row.preview_files),
          ),
          thumbnailSource: extractThumbnailSource(mapped.type, strOrNull(row.preview_source)),
          thumbnailLanguage: strOrNull(row.preview_language),
        } : {}),
      };
    });
    const last = page[page.length - 1];
    const supportsCursor = filter.orderById || !filter.sort || filter.sort === 'updated:desc';
    return {
      items,
      nextCursor: supportsCursor && hasMore && last ? encodeCursor(num(last.updated_at), String(last.id)) : null,
      ...(total !== undefined ? { total } : {}),
    };
  }

  /* ------------------------------ folders ------------------------------ */

  async insertFolder(folder: Folder): Promise<void> {
    await this.query.run(sql`INSERT INTO folders (id, name, parent_id, owner_id, created_at)
      VALUES (${folder.id}, ${folder.name}, ${folder.parentId}, ${folder.ownerId}, ${folder.createdAt})`);
  }

  async findFolderById(id: string): Promise<Folder | undefined> {
    const row = await this.query.get<Record<string, unknown>>(sql`SELECT * FROM folders WHERE id = ${id}`);
    return row ? mapFolder(row) : undefined;
  }

  async findFoldersByIds(ids: string[]): Promise<Folder[]> {
    const unique = [...new Set(ids)];
    if (unique.length === 0) return [];
    const idList = sql.join(
      unique.map((id) => sql`${id}`),
      sql`, `,
    );
    const rows = await this.query.all<Record<string, unknown>>(
      sql`SELECT * FROM folders WHERE id IN (${idList}) ORDER BY created_at ASC`,
    );
    return rows.map(mapFolder);
  }

  /**
   * Resolve the transitive subtree (self + descendants) for a set of seed folder IDs using a
   * recursive CTE so folder ACL checks never load unrelated users' folders.
   */
  async listDescendantFolders(seedIds: string[]): Promise<Folder[]> {
    const unique = [...new Set(seedIds)];
    if (unique.length === 0) return [];
    const idList = sql.join(
      unique.map((id) => sql`${id}`),
      sql`, `,
    );
    const rows = await this.query.all<Record<string, unknown>>(
      sql`WITH RECURSIVE tree(id, name, parent_id, owner_id, created_at, depth) AS (
        SELECT id, name, parent_id, owner_id, created_at, 0 FROM folders WHERE id IN (${idList})
        UNION ALL
        SELECT f.id, f.name, f.parent_id, f.owner_id, f.created_at, t.depth + 1
        FROM folders f JOIN tree t ON f.parent_id = t.id
        WHERE t.depth < 64
      )
      SELECT DISTINCT id, name, parent_id, owner_id, created_at FROM tree ORDER BY created_at ASC`,
    );
    return rows.map(mapFolder);
  }

  async countArtifactsByFolderIds(folderIds: string[]): Promise<Map<string, number>> {
    const counts = new Map<string, number>();
    const unique = [...new Set(folderIds)];
    if (unique.length === 0) return counts;
    const idList = sql.join(
      unique.map((id) => sql`${id}`),
      sql`, `,
    );
    const rows = await this.query.all<Record<string, unknown>>(
      sql`SELECT folder_id, COUNT(*) AS count FROM artifacts
        WHERE folder_id IN (${idList}) AND deleted_at IS NULL
        GROUP BY folder_id`,
    );
    for (const row of rows) {
      counts.set(String(row.folder_id), num(row.count));
    }
    return counts;
  }

  /** Report inherited access without disclosing the folder's members or other contents. */
  async hasInheritedAccess(folderId: string, now: number): Promise<boolean> {
    const row = await this.query.get(sql`WITH RECURSIVE parents(id, parent_id) AS (
      SELECT id, parent_id FROM folders WHERE id = ${folderId}
      UNION SELECT f.id, f.parent_id FROM folders f JOIN parents p ON f.id = p.parent_id
    ) SELECT 1 FROM folder_grants g JOIN parents p ON p.id = g.folder_id
      WHERE g.status = 'active' AND (g.expires_at IS NULL OR g.expires_at > ${now}) LIMIT 1`);
    return Boolean(row);
  }

  async listFolderGrantsByFolderIds(folderIds: string[]): Promise<Map<string, FolderGrant[]>> {
    const map = new Map<string, FolderGrant[]>();
    const unique = [...new Set(folderIds)];
    if (unique.length === 0) return map;
    const idList = sql.join(
      unique.map((id) => sql`${id}`),
      sql`, `,
    );
    const rows = await this.query.all<Record<string, unknown>>(
      sql`SELECT * FROM folder_grants WHERE folder_id IN (${idList}) ORDER BY invited_at ASC`,
    );
    for (const row of rows) {
      const grant = mapFolderGrant(row);
      const list = map.get(grant.folderId);
      if (list) list.push(grant);
      else map.set(grant.folderId, [grant]);
    }
    return map;
  }

  async listFolders(): Promise<Folder[]> {
    const rows = await this.query.all<Record<string, unknown>>(sql`SELECT * FROM folders ORDER BY created_at ASC`);
    return rows.map(mapFolder);
  }

  async listFoldersForOwner(ownerId: string): Promise<Folder[]> {
    const rows = await this.query.all<Record<string, unknown>>(
      sql`SELECT * FROM folders WHERE owner_id = ${ownerId} ORDER BY created_at ASC`,
    );
    return rows.map(mapFolder);
  }

  async renameFolder(id: string, name: string): Promise<void> {
    await this.query.run(sql`UPDATE folders SET name = ${name} WHERE id = ${id}`);
  }

  async moveFolder(id: string, parentId: string | null): Promise<void> {
    await this.query.run(sql`UPDATE folders SET parent_id = ${parentId} WHERE id = ${id}`);
  }

  /** Delete a folder; artifacts inside fall back to the root library (ON DELETE SET NULL). */
  async deleteFolder(id: string): Promise<void> {
    await this.query.run(sql`UPDATE artifacts SET folder_id = ${null} WHERE folder_id = ${id}`);
    await this.query.run(sql`DELETE FROM folders WHERE id = ${id}`);
  }

  async countFolderArtifacts(folderId: string): Promise<number> {
    const row = await this.query.get<Record<string, unknown>>(
      sql`SELECT COUNT(*) AS count FROM artifacts WHERE folder_id = ${folderId} AND deleted_at IS NULL`,
    );
    return row ? num(row.count) : 0;
  }

  async setArtifactFolder(id: string, folderId: string | null, updatedAt: number): Promise<void> {
    await this.query.run(
      sql`UPDATE artifacts SET folder_id = ${folderId}, updated_at = ${updatedAt} WHERE id = ${id}`,
    );
  }

  async setArtifactForkingDisabled(id: string, disabled: boolean, updatedAt: number): Promise<void> {
    await this.query.run(
      sql`UPDATE artifacts SET forking_disabled = ${disabled}, updated_at = ${updatedAt} WHERE id = ${id}`,
    );
  }

  async upsertFolderGrant(grant: FolderGrant): Promise<void> {
    await this.query.run(sql`INSERT INTO folder_grants (id, folder_id, principal_kind, principal, role, status, invited_by, invited_at, expires_at)
      VALUES (${grant.id}, ${grant.folderId}, ${grant.principalKind}, ${grant.principal}, ${grant.role}, ${grant.status}, ${grant.invitedBy}, ${grant.invitedAt}, ${grant.expiresAt})
      ON CONFLICT (folder_id, principal_kind, principal) DO UPDATE SET
        role = ${grant.role},
        status = ${grant.status},
        invited_by = ${grant.invitedBy},
        invited_at = ${grant.invitedAt},
        expires_at = ${grant.expiresAt}`);
  }

  async listFolderGrants(folderId: string): Promise<FolderGrant[]> {
    const rows = await this.query.all<Record<string, unknown>>(
      sql`SELECT * FROM folder_grants WHERE folder_id = ${folderId} ORDER BY invited_at ASC`,
    );
    return rows.map(mapFolderGrant);
  }

  /** Every active folder grant matching one of the user's emails (AC-7, AUTH-5). */
  /** Folder grants held by any of these principals (emails and/or group ids). */
  async listFolderGrantsForPrincipals(
    emails: string[],
    groupIds: string[],
    now: number,
  ): Promise<FolderGrant[]> {
    if (emails.length === 0 && groupIds.length === 0) return [];
    const clauses = [
      ...emails.map((email) => sql`(g.principal_kind = 'email' AND g.principal = ${email})`),
      ...groupIds.map((id) => sql`(g.principal_kind = 'group' AND g.principal = ${id})`),
    ];
    const rows = await this.query.all<Record<string, unknown>>(
      sql`SELECT g.* FROM folder_grants g WHERE g.status IN ('active', 'pending')
        AND (g.expires_at IS NULL OR g.expires_at > ${now}) AND (${sql.join(clauses, sql` OR `)})`,
    );
    return rows.map(mapFolderGrant);
  }

  async listFolderGrantsForEmails(emails: string[], now: number): Promise<FolderGrant[]> {
    if (emails.length === 0) return [];
    const emailClauses = sql.join(
      emails.map((email) => sql`principal = ${email}`),
      sql` OR `,
    );
    const rows = await this.query.all<Record<string, unknown>>(
      sql`SELECT * FROM folder_grants WHERE status = 'active' AND (${emailClauses}) AND (expires_at IS NULL OR expires_at > ${now})`,
    );
    return rows.map(mapFolderGrant);
  }

  async revokeFolderGrant(
    folderId: string,
    principal: string,
    principalKind: 'email' | 'group' = 'email',
  ): Promise<boolean> {
    const { changes } = await this.query.run(
      sql`DELETE FROM folder_grants WHERE folder_id = ${folderId} AND principal_kind = ${principalKind} AND principal = ${principal}`,
    );
    return changes > 0;
  }

  /** Activate every pending folder grant addressed to one of the user's emails (AUTH-5). */
  async activateFolderGrantsForEmails(emails: string[], ts: number): Promise<FolderGrant[]> {
    if (emails.length === 0) return [];
    const emailClauses = sql.join(
      emails.map((email) => sql`principal = ${email}`),
      sql` OR `,
    );
    const pending = await this.query.all<Record<string, unknown>>(
      sql`SELECT * FROM folder_grants WHERE status = 'pending' AND (${emailClauses}) AND (expires_at IS NULL OR expires_at > ${ts})`,
    );
    const activated = pending.map(mapFolderGrant);
    if (activated.length === 0) return [];
    await this.query.run(sql`UPDATE folder_grants SET status = 'active'
      WHERE status = 'pending' AND (${emailClauses}) AND (expires_at IS NULL OR expires_at > ${ts})`);
    return activated;
  }

  /* --------------------------- stars & tags ---------------------------- */

  async addStar(userId: string, artifactId: string, ts: number): Promise<void> {
    await this.query.run(
      sql`INSERT INTO artifact_stars (user_id, artifact_id, created_at) VALUES (${userId}, ${artifactId}, ${ts})
        ON CONFLICT (user_id, artifact_id) DO NOTHING`,
    );
  }

  async removeStar(userId: string, artifactId: string): Promise<boolean> {
    const { changes } = await this.query.run(
      sql`DELETE FROM artifact_stars WHERE user_id = ${userId} AND artifact_id = ${artifactId}`,
    );
    return changes > 0;
  }

  async isStarred(userId: string, artifactId: string): Promise<boolean> {
    const row = await this.query.get<Record<string, unknown>>(
      sql`SELECT 1 AS ok FROM artifact_stars WHERE user_id = ${userId} AND artifact_id = ${artifactId}`,
    );
    return row !== undefined;
  }

  async listTags(artifactId: string): Promise<string[]> {
    const rows = await this.query.all<Record<string, unknown>>(
      sql`SELECT tag FROM artifact_tags WHERE artifact_id = ${artifactId} ORDER BY tag ASC`,
    );
    return rows.map((row) => String(row.tag));
  }

  async listTagRows(artifactIds: string[]): Promise<ArtifactTagRow[]> {
    if (artifactIds.length === 0) return [];
    const idClauses = sql.join(
      artifactIds.map((id) => sql`${id}`),
      sql`, `,
    );
    const rows = await this.query.all<Record<string, unknown>>(
      sql`SELECT * FROM artifact_tags WHERE artifact_id IN (${idClauses}) ORDER BY tag ASC`,
    );
    return rows.map((row) => ({
      artifactId: String(row.artifact_id),
      tag: String(row.tag),
      createdAt: num(row.created_at),
    }));
  }

  /** Add one tag; repeating it is a no-op. Safe to call on a transaction handle. */
  async insertTag(artifactId: string, tag: string, ts: number): Promise<void> {
    await this.query.run(
      sql`INSERT INTO artifact_tags (artifact_id, tag, created_at) VALUES (${artifactId}, ${tag}, ${ts})
        ON CONFLICT (artifact_id, tag) DO NOTHING`,
    );
  }

  /** Replace the tag set for one artifact (deduplicated, sorted, already validated). */
  async replaceTags(artifactId: string, tags: string[], ts: number): Promise<void> {
    await this.transaction(async (tx) => {
      await tx.query.run(sql`DELETE FROM artifact_tags WHERE artifact_id = ${artifactId}`);
      for (const tag of tags) {
        await tx.query.run(
          sql`INSERT INTO artifact_tags (artifact_id, tag, created_at) VALUES (${artifactId}, ${tag}, ${ts})
            ON CONFLICT (artifact_id, tag) DO NOTHING`,
        );
      }
    });
  }

  async listDistinctTags(): Promise<string[]> {
    const rows = await this.query.all<Record<string, unknown>>(
      sql`SELECT DISTINCT tag FROM artifact_tags ORDER BY tag ASC`,
    );
    return rows.map((row) => String(row.tag));
  }

  async listStarredArtifactIds(userId: string, artifactIds?: string[]): Promise<string[]> {
    if (artifactIds !== undefined) {
      const unique = [...new Set(artifactIds)];
      if (unique.length === 0) return [];
      const idList = sql.join(
        unique.map((id) => sql`${id}`),
        sql`, `,
      );
      const rows = await this.query.all<Record<string, unknown>>(
        sql`SELECT artifact_id FROM artifact_stars WHERE user_id = ${userId} AND artifact_id IN (${idList}) ORDER BY created_at DESC`,
      );
      return rows.map((row) => String(row.artifact_id));
    }
    const rows = await this.query.all<Record<string, unknown>>(
      sql`SELECT artifact_id FROM artifact_stars WHERE user_id = ${userId} ORDER BY created_at DESC`,
    );
    return rows.map((row) => String(row.artifact_id));
  }

  /* ------------------------------ versions ----------------------------- */

  async insertVersion(version: NewVersionInput): Promise<void> {
    await this.query.run(sql`INSERT INTO artifact_versions (id, artifact_id, version, title, type, language, content, files_json, compiled_js, content_sha256, byte_size, capabilities_json, change_note, created_by, created_via, session_id, created_at)
      VALUES (${version.id}, ${version.artifactId}, ${version.version}, ${version.title}, ${version.type}, ${version.language ?? null}, ${version.content ?? null}, ${version.files ? JSON.stringify(version.files) : null}, ${version.compiledJs ?? null}, ${version.contentSha256}, ${version.byteSize}, ${JSON.stringify(version.capabilities)}, ${version.changeNote ?? null}, ${version.createdBy ?? null}, ${version.createdVia}, ${version.sessionId ?? null}, ${version.createdAt})`);
  }

  /** Retention checks must not load the pinned artifact body or compiled bundle. */
  async hasVersion(artifactId: string, version: number): Promise<boolean> {
    const row = await this.query.get<{ present: number }>(
      sql`SELECT 1 AS present FROM artifact_versions WHERE artifact_id = ${artifactId} AND version = ${version}`,
    );
    return row?.present === 1;
  }

  async findVersion(artifactId: string, version: number): Promise<ArtifactVersion | undefined> {
    const row = await this.query.get<Record<string, unknown>>(
      sql`SELECT * FROM artifact_versions WHERE artifact_id = ${artifactId} AND version = ${version}`,
    );
    return row ? mapVersion(row) : undefined;
  }

  /**
   * Resolve exact `(artifact, version)` pairs in one statement instead of one round trip per
   * pair. Each pair is an ANDed predicate and the pairs are ORed together, so the query is
   * never a cross product of the artifact list and the version table; `MAX_VERSION_REF_LOOKUP`
   * bounds the parameter count and callers chunk larger sets. Rows come back in request order
   * (duplicates collapsed), and a pair with no row is simply absent.
   */
  async findVersionsByRefs(refs: readonly VersionRef[]): Promise<ExportVersionRow[]> {
    const unique = uniqueVersionRefs(refs);
    if (unique.length === 0) return [];
    const rows = await this.query.all<Record<string, unknown>>(
      sql`SELECT ${EXPORT_VERSION_COLUMNS} FROM artifact_versions
        WHERE ${exactVersionPredicates(unique)}`,
    );
    const order = new Map(unique.map((ref, index) => [versionRefKey(ref), index]));
    return rows
      .map(mapExportVersion)
      .sort(
        (left, right) =>
          (order.get(versionRefKey(left)) ?? 0) - (order.get(versionRefKey(right)) ?? 0),
      );
  }

  /**
   * The same exact-pair lookup, projected to `byte_size` only. Callers read this before
   * fetching payloads so a batch of large versions is split by its real size instead of
   * materializing every row and only then discovering it exceeds the caller's budget.
   */
  async findVersionSizes(refs: readonly VersionRef[]): Promise<VersionSizeRow[]> {
    const unique = uniqueVersionRefs(refs);
    if (unique.length === 0) return [];
    const rows = await this.query.all<Record<string, unknown>>(
      sql`SELECT ${VERSION_SIZE_COLUMNS} FROM artifact_versions
        WHERE ${exactVersionPredicates(unique)}`,
    );
    const order = new Map(unique.map((ref, index) => [versionRefKey(ref), index]));
    return rows
      .map(mapVersionSize)
      .sort(
        (left, right) =>
          (order.get(versionRefKey(left)) ?? 0) - (order.get(versionRefKey(right)) ?? 0),
      );
  }

  async findVersionById(id: string): Promise<ArtifactVersion | undefined> {
    const row = await this.query.get<Record<string, unknown>>(
      sql`SELECT * FROM artifact_versions WHERE id = ${id}`,
    );
    return row ? mapVersion(row) : undefined;
  }

  async listVersions(artifactId: string): Promise<ArtifactVersion[]> {
    const rows = await this.query.all<Record<string, unknown>>(
      sql`SELECT * FROM artifact_versions WHERE artifact_id = ${artifactId} ORDER BY version DESC`,
    );
    return rows.map(mapVersion);
  }

  async countVersions(artifactId: string): Promise<number> {
    const row = await this.query.get<Record<string, unknown>>(
      sql`SELECT COUNT(*) AS count FROM artifact_versions WHERE artifact_id = ${artifactId}`,
    );
    return num(row?.count);
  }

  /** Delete a single historical version row. Returns true if a row was removed. */
  async deleteVersion(artifactId: string, version: number): Promise<boolean> {
    // Lock the artifact row so a concurrent inspection upsert/claim cannot land after pruning.
    return this.withInspectionTransaction(async (tx) => {
      const lockClause = tx.dialect === 'postgres' ? sql` FOR UPDATE` : sql``;
      await tx.query.get(sql`SELECT id FROM artifacts WHERE id = ${artifactId}${lockClause}`);
      const { changes } = await tx.query.run(
        sql`DELETE FROM artifact_versions WHERE artifact_id = ${artifactId} AND version = ${version}`,
      );
      if (changes > 0) await tx.cleanupPrunedInspections(artifactId, [version]);
      return changes > 0;
    });
  }

  /** Called inside the prune transaction. A failed inspection statement must not
   * abort the prune (including on Postgres); the orphan sweep retries. */
  private async cleanupPrunedInspections(artifactId: string, versions: number[]): Promise<void> {
    await this.query.run(sql`SAVEPOINT inspection_cleanup`);
    try {
      // Stay below even the legacy SQLite limit of 999 bound parameters.
      for (let i = 0; i < versions.length; i += 500) {
        await this.deleteInspectionSummariesForVersions(artifactId, versions.slice(i, i + 500));
      }
    } catch {
      await this.query.run(sql`ROLLBACK TO SAVEPOINT inspection_cleanup`);
    }
    await this.query.run(sql`RELEASE SAVEPOINT inspection_cleanup`);
  }

  /** Delete oldest versions beyond `keepCount` (preserving newest versions). Returns deleted version numbers. */
  async truncateOldestVersions(artifactId: string, keepCount: number): Promise<number[]> {
    return this.withInspectionTransaction(async (tx) => {
      const lockClause = tx.dialect === 'postgres' ? sql` FOR UPDATE` : sql``;
      await tx.query.get(sql`SELECT id FROM artifacts WHERE id = ${artifactId}${lockClause}`);
      const all = await tx.query.all<{ version: number }>(
        sql`SELECT version FROM artifact_versions WHERE artifact_id = ${artifactId} ORDER BY version DESC`,
      );
      const toRemove = all.slice(keepCount).map((v) => v.version).reverse();
      const cutoff = toRemove.at(-1);
      if (cutoff === undefined) return [];
      await tx.query.run(sql`DELETE FROM artifact_versions WHERE artifact_id = ${artifactId} AND version <= ${cutoff}`);
      await tx.cleanupPrunedInspections(artifactId, toRemove);
      return toRemove;
    });
  }

  /** Delete an exact set of version rows, chunked to stay below bind-parameter limits. */
  private static async deleteVersionRows(tx: Repo, artifactId: string, versions: readonly number[]): Promise<void> {
    const unique = [...new Set(versions)].sort((left, right) => left - right);
    for (let index = 0; index < unique.length; index += 500) {
      const chunk = unique.slice(index, index + 500);
      const list = sql.join(chunk.map((version) => sql`${version}`), sql`, `);
      await tx.query.run(
        sql`DELETE FROM artifact_versions WHERE artifact_id = ${artifactId} AND version IN (${list})`,
      );
    }
  }

  /** One bounded query for the source versions of every declared pin on this artifact. */
  private static async listPinnedSourceVersions(tx: Repo, artifactId: string): Promise<number[]> {
    const rows = await tx.query.all<{ source_version: number }>(
      sql`SELECT DISTINCT source_version FROM artifact_dependencies
        WHERE source_artifact_id = ${artifactId}
        ORDER BY source_version ASC LIMIT ${MAX_VERSION_PROTECTION_LOOKUP}`,
    );
    return rows.map((row) => num(row.source_version));
  }

  /** One bounded query for the base versions of open proposals on this artifact. */
  private static async listOpenProposalBaseVersions(tx: Repo, artifactId: string): Promise<number[]> {
    const rows = await tx.query.all<{ base_version: number }>(
      sql`SELECT DISTINCT base_version FROM edit_proposals
        WHERE artifact_id = ${artifactId} AND status = 'open'
        ORDER BY base_version ASC LIMIT ${MAX_VERSION_PROTECTION_LOOKUP}`,
    );
    return rows.map((row) => num(row.base_version));
  }

  /** Pure selection fed with the locked transaction's versions and protection sets. */
  private static async selectVersionsForLimit(
    tx: Repo,
    artifactId: string,
    currentVersion: number,
    limit: number,
    versions: readonly Omit<ArtifactVersion, 'content' | 'files' | 'compiledJs'>[],
  ): Promise<number[]> {
    const pinnedVersions = await Repo.listPinnedSourceVersions(tx, artifactId);
    const openProposalBaseVersions = await Repo.listOpenProposalBaseVersions(tx, artifactId);
    return selectVersionsToPrune({
      versions: versions.map((version) => ({
        version: version.version,
        createdBy: version.createdBy,
        createdVia: version.createdVia,
        changeNote: version.changeNote,
      })),
      currentVersion,
      limit,
      pinnedVersions,
      openProposalBaseVersions,
    });
  }

  /**
   * Rolling CM-8 prune in one locked transaction: re-read the live version, limit and legal
   * hold, choose with the pure selector, then delete exactly those rows. A hold placed before
   * the transaction wins and skips deletion; a concurrent publish or protection change
   * serializes on the same artifact row lock.
   */
  async pruneVersionsToLimit(artifactId: string, policyMaxVersions: number): Promise<RollingPruneOutcome> {
    return this.withInspectionTransaction(async (tx) => {
      const lockClause = tx.dialect === 'postgres' ? sql` FOR UPDATE` : sql``;
      const artifact = await tx.query.get<Record<string, unknown>>(
        sql`SELECT id, current_version, max_versions, legal_hold FROM artifacts
          WHERE id = ${artifactId} AND deleted_at IS NULL${lockClause}`,
      );
      if (!artifact) return { deleted: [], held: false };
      if (bool(artifact.legal_hold)) return { deleted: [], held: true };
      const limit = resolveVersionLimit(numOrNull(artifact.max_versions), policyMaxVersions);
      const versions = await tx.listVersionMetadata(artifactId);
      if (versions.length <= limit) return { deleted: [], held: false };
      const selected = await Repo.selectVersionsForLimit(
        tx,
        artifactId,
        num(artifact.current_version),
        limit,
        versions,
      );
      if (selected.length === 0) return { deleted: [], held: false };
      const deleted = [...selected].sort((left, right) => left - right);
      await Repo.deleteVersionRows(tx, artifactId, deleted);
      await tx.cleanupPrunedInspections(artifactId, deleted);
      return { deleted, held: false };
    });
  }

  /**
   * Apply a new per-artifact version limit atomically. Selection, legal-hold re-check,
   * confirmation-set comparison, deletion of exactly the selected rows and the limit update
   * all happen under the artifact row lock.
   */
  async applyMaxVersionLimit(input: {
    artifactId: string;
    maxVersions: number | null;
    policyMaxVersions: number;
    truncate: boolean;
    expectedVersions?: readonly number[] | undefined;
    updatedAt: number;
  }): Promise<MaxVersionUpdateOutcome> {
    return this.withInspectionTransaction(async (tx) => {
      const lockClause = tx.dialect === 'postgres' ? sql` FOR UPDATE` : sql``;
      const artifact = await tx.query.get<Record<string, unknown>>(
        sql`SELECT id, current_version, legal_hold, legal_hold_reason FROM artifacts
          WHERE id = ${input.artifactId} AND deleted_at IS NULL${lockClause}`,
      );
      if (!artifact) return { outcome: 'artifact_gone' };
      const targetLimit = resolveVersionLimit(input.maxVersions, input.policyMaxVersions);
      const versions = await tx.listVersionMetadata(input.artifactId);
      let selected: number[] = [];
      if (versions.length > targetLimit) {
        const chosen = await Repo.selectVersionsForLimit(
          tx,
          input.artifactId,
          num(artifact.current_version),
          targetLimit,
          versions,
        );
        selected = [...chosen].sort((left, right) => left - right);
      }
      if (selected.length > 0 && bool(artifact.legal_hold)) {
        return {
          outcome: 'legal_hold',
          legalHoldReason: strOrNull(artifact.legal_hold_reason),
          targetLimit,
        };
      }
      if (selected.length > 0 && !input.truncate) {
        return {
          outcome: 'truncation_required',
          currentCount: versions.length,
          targetLimit,
          versionsToRemove: selected,
        };
      }
      if (input.expectedVersions !== undefined) {
        const expected = [...new Set(input.expectedVersions)].sort((left, right) => left - right);
        const matches =
          expected.length === selected.length && expected.every((version, index) => version === selected[index]);
        if (!matches) {
          return {
            outcome: 'truncation_required',
            currentCount: versions.length,
            targetLimit,
            versionsToRemove: selected,
          };
        }
      }
      if (selected.length > 0) {
        await Repo.deleteVersionRows(tx, input.artifactId, selected);
        await tx.cleanupPrunedInspections(input.artifactId, selected);
      }
      await tx.query.run(
        sql`UPDATE artifacts SET max_versions = ${input.maxVersions}, updated_at = ${input.updatedAt} WHERE id = ${input.artifactId}`,
      );
      return { outcome: 'updated', effectiveLimit: targetLimit, truncatedVersions: selected };
    });
  }

  /**
   * One version's metadata: identical to `findVersion` except that `content`, `files` and
   * `compiledJs` are null because `content`, `files_json` and `compiled_js` are never
   * selected. Use it when only the hash, size or envelope of a version is needed (an ETag's
   * inputs, a metadata-only API read) instead of loading a payload to discard it.
   */
  async findVersionMetadata(artifactId: string, version: number): Promise<ArtifactVersion | undefined> {
    const row = await this.query.get<Record<string, unknown>>(
      sql`SELECT ${VERSION_METADATA_COLUMNS} FROM artifact_versions WHERE artifact_id = ${artifactId} AND version = ${version}`,
    );
    return row ? mapVersionMetadata(row) : undefined;
  }

  /**
   * A bundle version's file paths, sizes and content digests without loading `content` or
   * `compiled_js`: only `files_json` is selected, and only the first `limit` sorted paths
   * are hashed. Returns null for single-content versions (whose metadata already carries the
   * hash) and undefined when the version row itself is gone. Callers get a manifest, never source.
   */
  async findVersionFileManifest(
    artifactId: string,
    version: number,
    limit = 200,
  ): Promise<VersionFileManifestEntry[] | null | undefined> {
    const row = await this.query.get<Record<string, unknown>>(
      sql`SELECT files_json FROM artifact_versions WHERE artifact_id = ${artifactId} AND version = ${version}`,
    );
    if (!row) return undefined;
    const files = parseJson<Record<string, string> | null>(row.files_json, null);
    if (!files) return null;
    const cap = Math.min(Math.max(Math.floor(limit), 1), 500);
    return Object.keys(files)
      .sort()
      .slice(0, cap)
      .map((path) => {
        const value = files[path] ?? '';
        return {
          path,
          bytes: Buffer.byteLength(value, 'utf8'),
          sha256: createHash('sha256').update(value, 'utf8').digest('hex'),
        };
      });
  }

  async listVersionMetadata(artifactId: string): Promise<Omit<ArtifactVersion, 'content' | 'files' | 'compiledJs'>[]> {
    const rows = await this.query.all<Record<string, unknown>>(
      sql`SELECT ${VERSION_METADATA_COLUMNS} FROM artifact_versions WHERE artifact_id = ${artifactId} ORDER BY version DESC`,
    );
    return rows.map(mapVersionMetadata);
  }

  /* ------------------------------ comments ----------------------------- */

  /* ---------------------------- idempotency ---------------------------- */

  async findIdempotencyRecord(
    principalId: string,
    operation: string,
    key: string,
  ): Promise<IdempotencyRecord | undefined> {
    const row = await this.query.get<Record<string, unknown>>(
      sql`SELECT * FROM idempotency_records
        WHERE principal_id = ${principalId} AND operation = ${operation} AND idempotency_key = ${key}`,
    );
    return row ? mapIdempotencyRecord(row) : undefined;
  }

  /**
   * Insert one replay record, returning false when another writer already claimed the same
   * (principal, operation, key). Callers run this inside their mutation transaction so a rollback
   * removes the record with the mutation.
   */
  async insertIdempotencyRecord(record: IdempotencyRecord): Promise<boolean> {
    const { changes } = await this.query.run(
      sql`INSERT INTO idempotency_records (principal_id, operation, idempotency_key, input_hash, target, reference_json, created_at, expires_at)
        VALUES (${record.principalId}, ${record.operation}, ${record.key}, ${record.inputHash}, ${record.target}, ${record.referenceJson}, ${record.createdAt}, ${record.expiresAt})
        ON CONFLICT (principal_id, operation, idempotency_key) DO NOTHING`,
    );
    return changes === 1;
  }

  async setIdempotencyRecordReference(
    principalId: string,
    operation: string,
    key: string,
    referenceJson: string,
  ): Promise<void> {
    await this.query.run(
      sql`UPDATE idempotency_records SET reference_json = ${referenceJson}
        WHERE principal_id = ${principalId} AND operation = ${operation} AND idempotency_key = ${key}`,
    );
  }

  async deleteIdempotencyRecord(principalId: string, operation: string, key: string): Promise<number> {
    const { changes } = await this.query.run(
      sql`DELETE FROM idempotency_records
        WHERE principal_id = ${principalId} AND operation = ${operation} AND idempotency_key = ${key}`,
    );
    return changes;
  }

  /**
   * Delete only when this row is still expired. A concurrent retry may have replaced it with a
   * fresh winner between the caller's lookup and this statement; that row must survive.
   */
  async deleteExpiredIdempotencyRecord(
    principalId: string,
    operation: string,
    key: string,
    now: number,
  ): Promise<number> {
    const { changes } = await this.query.run(
      sql`DELETE FROM idempotency_records
        WHERE principal_id = ${principalId} AND operation = ${operation} AND idempotency_key = ${key}
          AND expires_at <= ${now}`,
    );
    return changes;
  }

  /** Drop every record past its 24-hour window (opportunistic maintenance). */
  async deleteExpiredIdempotencyRecords(now: number): Promise<number> {
    const { changes } = await this.query.run(
      sql`DELETE FROM idempotency_records WHERE expires_at <= ${now}`,
    );
    return changes;
  }

  async insertComment(comment: Comment): Promise<void> {
    await this.query.run(sql`INSERT INTO comments (id, artifact_id, anchor_kind, anchor_json, version, author_id, author_via, agent_name, parent_id, body, sent_to_agent, created_at, resolved_at)
      VALUES (${comment.id}, ${comment.artifactId}, ${comment.anchorKind}, ${comment.anchorJson}, ${comment.version}, ${comment.authorId}, ${comment.authorVia}, ${comment.agentName}, ${comment.parentId}, ${comment.body}, ${comment.sentToAgent}, ${comment.createdAt}, ${comment.resolvedAt})`);
  }

  /**
   * One page of an artifact's comments in chronological order (`created_at`, then `id`).
   * `limit` defaults to 500 and is capped at 2000; `nextCursor` is null on the last page.
   */
  async listCommentsPage(
    artifactId: string,
    options: CommentListOptions = {},
  ): Promise<CommentPage> {
    const limit = Math.min(Math.max(options.limit ?? 500, 1), 2000);
    const clauses = [sql`artifact_id = ${artifactId}`];
    if (options.includeResolved === false) clauses.push(sql`resolved_at IS NULL`);
    const after = options.cursor ? decodeCursor(options.cursor) : null;
    if (after) {
      clauses.push(
        sql`(created_at > ${after.updatedAt} OR (created_at = ${after.updatedAt} AND id > ${after.id}))`,
      );
    }
    // Fetch one extra row to learn whether another page follows without a second query.
    const rows = await this.query.all<Record<string, unknown>>(
      sql`SELECT * FROM comments WHERE ${sql.join(clauses, sql` AND `)}
        ORDER BY created_at ASC, id ASC LIMIT ${limit + 1}`,
    );
    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;
    const last = page[page.length - 1];
    return {
      items: page.map(mapComment),
      nextCursor: hasMore && last ? encodeCursor(num(last.created_at), String(last.id)) : null,
    };
  }

  /** Rows of one comments page (see `listCommentsPage`); the first page when no cursor is given. */
  async listComments(artifactId: string, options: CommentListOptions = {}): Promise<Comment[]> {
    return (await this.listCommentsPage(artifactId, options)).items;
  }

  /** Replay recent human comments across a user's accessible non-public artifacts (capped at `limit`). */
  async listRecentHumanCommentsForArtifacts(
    artifactIds: string[],
    since: number,
    limit = 100,
  ): Promise<{ comment: Comment; authorEmail: string | null }[]> {
    if (artifactIds.length === 0) return [];
    const cap = Math.min(Math.max(limit, 1), 100);
    const idClauses = sql.join(
      artifactIds.map((id) => sql`${id}`),
      sql`, `,
    );
    const rows = await this.query.all<Record<string, unknown>>(
      sql`SELECT c.*, u.email AS author_email
        FROM comments c
        LEFT JOIN users u ON u.id = c.author_id
        WHERE c.artifact_id IN (${idClauses})
          AND c.author_via <> 'agent'
          AND c.created_at >= ${since}
        ORDER BY c.created_at DESC, c.id DESC
        LIMIT ${cap}`,
    );
    return rows
      .reverse()
      .map((row) => ({
        comment: mapComment(row),
        authorEmail: row.author_email === null || row.author_email === undefined ? null : String(row.author_email),
      }));
  }

  async findComment(id: string): Promise<Comment | undefined> {
    const row = await this.query.get<Record<string, unknown>>(sql`SELECT * FROM comments WHERE id = ${id}`);
    return row ? mapComment(row) : undefined;
  }

  /** Several comments by id in one query (inbox thread checks); missing ids are simply absent. */
  async findCommentsByIds(ids: string[]): Promise<Comment[]> {
    const unique = [...new Set(ids)];
    if (unique.length === 0) return [];
    const rows = await this.query.all<Record<string, unknown>>(
      sql`SELECT * FROM comments WHERE id IN (${sql.join(unique.map((id) => sql`${id}`), sql`, `)})`,
    );
    return rows.map(mapComment);
  }

  async updateCommentBody(artifactId: string, commentId: string, body: string): Promise<boolean> {
    const { changes } = await this.query.run(
      sql`UPDATE comments SET body = ${body} WHERE id = ${commentId} AND artifact_id = ${artifactId}`,
    );
    return changes > 0;
  }

  /** Delete a comment and all of its nested replies (cascades reactions/mentions). */
  async deleteCommentTree(artifactId: string, commentId: string): Promise<number> {
    // The tree walk needs every comment, so page through the artifact with the largest page size.
    const childrenByParent = new Map<string, string[]>();
    let cursor: string | undefined;
    do {
      const page = await this.listCommentsPage(artifactId, { limit: 2000, cursor });
      for (const entry of page.items) {
        if (!entry.parentId) continue;
        const list = childrenByParent.get(entry.parentId) ?? [];
        list.push(entry.id);
        childrenByParent.set(entry.parentId, list);
      }
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    // Collect in BFS order (root -> children -> grandchildren), then delete in reverse
    // (leaves first, root last) so self-referencing comments(parent_id) FKs never fail.
    const ids: string[] = [];
    const queue = [commentId];
    const seen = new Set<string>();
    while (queue.length > 0) {
      const current = queue.shift()!;
      if (seen.has(current)) continue;
      seen.add(current);
      ids.push(current);
      for (const childId of childrenByParent.get(current) ?? []) queue.push(childId);
    }
    const bottomUp = ids.reverse();
    return this.transaction(async (tx) => {
      let deleted = 0;
      // Run summaries hang off every comment in the tree, not only the root.
      await tx.query.run(
        sql`DELETE FROM agent_runs WHERE comment_id IN (${sql.join(ids.map((id) => sql`${id}`), sql`, `)})`,
      );
      // Personal inbox dismissals reference the comments about to disappear.
      await tx.query.run(
        sql`DELETE FROM inbox_mention_dismissals WHERE comment_id IN (${sql.join(ids.map((id) => sql`${id}`), sql`, `)})`,
      );
      for (const id of bottomUp) {
        await tx.query.run(sql`DELETE FROM comment_reactions WHERE comment_id = ${id}`);
        await tx.query.run(sql`DELETE FROM comment_mentions WHERE comment_id = ${id}`);
        const { changes } = await tx.query.run(
          sql`DELETE FROM comments WHERE id = ${id} AND artifact_id = ${artifactId}`,
        );
        deleted += changes;
      }
      return deleted;
    });
  }

  /* ------------------------- pending edit requests -------------------- */

  private static mapPendingEdit(row: Record<string, unknown>): PendingEditRequest {
    return {
      id: String(row.id),
      artifactId: String(row.artifact_id),
      anchorJson: String(row.anchor_json),
      excerpt: String(row.excerpt),
      instruction: String(row.instruction),
      createdBy: String(row.created_by),
      status: String(row.status) as PendingEditStatus,
      createdAt: num(row.created_at),
      resolvedVersion: numOrNull(row.resolved_version),
      resolvedAt: numOrNull(row.resolved_at),
    };
  }

  async insertPendingEdit(request: PendingEditRequest): Promise<void> {
    await this.query.run(sql`INSERT INTO pending_edit_requests
      (id, artifact_id, anchor_json, excerpt, instruction, created_by, status, created_at, resolved_version, resolved_at)
      VALUES (${request.id}, ${request.artifactId}, ${request.anchorJson}, ${request.excerpt}, ${request.instruction}, ${request.createdBy}, ${request.status}, ${request.createdAt}, ${request.resolvedVersion}, ${request.resolvedAt})`);
  }

  async findPendingEdit(id: string): Promise<PendingEditRequest | undefined> {
    const row = await this.query.get<Record<string, unknown>>(
      sql`SELECT * FROM pending_edit_requests WHERE id = ${id}`,
    );
    return row ? Repo.mapPendingEdit(row) : undefined;
  }

  async listPendingEdits(
    artifactId: string,
    status?: PendingEditStatus | undefined,
    limit = 100,
  ): Promise<PendingEditRequest[]> {
    const rows =
      status === undefined
        ? await this.query.all<Record<string, unknown>>(
            sql`SELECT * FROM pending_edit_requests WHERE artifact_id = ${artifactId} ORDER BY created_at ASC LIMIT ${limit}`,
          )
        : await this.query.all<Record<string, unknown>>(
            sql`SELECT * FROM pending_edit_requests WHERE artifact_id = ${artifactId} AND status = ${status} ORDER BY created_at ASC LIMIT ${limit}`,
          );
    return rows.map(Repo.mapPendingEdit);
  }

  /** Replay open pending edit requests across a user's accessible non-public artifacts. */
  async listOpenPendingEditsForArtifacts(
    artifactIds: string[],
    since: number,
    limit = 100,
  ): Promise<{ request: PendingEditRequest; authorEmail: string | null }[]> {
    if (artifactIds.length === 0) return [];
    const cap = Math.min(Math.max(limit, 1), 100);
    const idClauses = sql.join(
      artifactIds.map((id) => sql`${id}`),
      sql`, `,
    );
    const rows = await this.query.all<Record<string, unknown>>(
      sql`SELECT p.*, u.email AS author_email
        FROM pending_edit_requests p
        LEFT JOIN users u ON u.id = p.created_by
        WHERE p.artifact_id IN (${idClauses})
          AND p.status = 'open'
          AND p.created_at >= ${since}
        ORDER BY p.created_at DESC, p.id DESC
        LIMIT ${cap}`,
    );
    return rows
      .reverse()
      .map((row) => ({
        request: Repo.mapPendingEdit(row),
        authorEmail: row.author_email === null || row.author_email === undefined ? null : String(row.author_email),
      }));
  }

  /** Hard ceiling on one inverted replay scan per table, however large a caller asks for. */
  private static readonly INBOX_SCAN_MAX = 5000;

  /**
   * Inverted inbox replay, step one: human comments (and agent hand-offs, `sent_to_agent`) created
   * at or after `since` on live non-public artifacts, oldest first. Ranges over
   * `idx_comments_created_at`, so the cost is O(new events) and nothing walks the artifact table
   * when nothing changed. Rows are candidates only: the service still verifies the caller's
   * access to each artifact (ownership, grants, folder inheritance).
   */
  async listRecentHumanCommentsSince(since: number, limit = 500): Promise<RecentHumanCommentRow[]> {
    const cap = Math.min(Math.max(Math.floor(limit), 1), Repo.INBOX_SCAN_MAX);
    const rows = await this.query.all<Record<string, unknown>>(
      sql`SELECT c.*, u.email AS author_email, a.slug AS artifact_slug
        FROM comments c
        JOIN artifacts a ON a.id = c.artifact_id
        LEFT JOIN users u ON u.id = c.author_id
        WHERE c.created_at >= ${since}
          AND (c.author_via <> 'agent' OR c.sent_to_agent = ${true})
          AND a.deleted_at IS NULL
          AND a.public = ${false}
        ORDER BY c.created_at ASC, c.id ASC
        LIMIT ${cap}`,
    );
    return rows.map((row) => ({
      comment: mapComment(row),
      authorEmail: row.author_email === null || row.author_email === undefined ? null : String(row.author_email),
      artifactSlug: String(row.artifact_slug),
    }));
  }

  /**
   * Inverted inbox replay, step one: open pending edit requests created at or after `since` on
   * live non-public artifacts, oldest first. Ranges over
   * `idx_pending_edit_requests_status_created` (O(new events)). Candidates only; see
   * `listRecentHumanCommentsSince`.
   */
  async listOpenPendingEditsSince(since: number, limit = 500): Promise<OpenPendingEditRow[]> {
    const cap = Math.min(Math.max(Math.floor(limit), 1), Repo.INBOX_SCAN_MAX);
    const rows = await this.query.all<Record<string, unknown>>(
      sql`SELECT p.*, u.email AS author_email, a.slug AS artifact_slug
        FROM pending_edit_requests p
        JOIN artifacts a ON a.id = p.artifact_id
        LEFT JOIN users u ON u.id = p.created_by
        WHERE p.status = 'open'
          AND p.created_at >= ${since}
          AND a.deleted_at IS NULL
          AND a.public = ${false}
        ORDER BY p.created_at ASC, p.id ASC
        LIMIT ${cap}`,
    );
    return rows.map((row) => ({
      request: Repo.mapPendingEdit(row),
      authorEmail: row.author_email === null || row.author_email === undefined ? null : String(row.author_email),
      artifactSlug: String(row.artifact_slug),
    }));
  }

  async resolvePendingEdit(
    id: string,
    status: PendingEditStatus,
    resolvedVersion: number | null,
    ts: number,
  ): Promise<boolean> {
    const { changes } = await this.query.run(sql`UPDATE pending_edit_requests
      SET status = ${status}, resolved_version = ${resolvedVersion}, resolved_at = ${ts}
      WHERE id = ${id} AND status = 'open'`);
    return changes === 1;
  }

  /** Close every open request once a new version lands (ED-4 one-pass resolution). */
  async resolveOpenPendingEdits(artifactId: string, version: number, ts: number): Promise<number> {
    const { changes } = await this.query.run(sql`UPDATE pending_edit_requests
      SET status = 'resolved', resolved_version = ${version}, resolved_at = ${ts}
      WHERE artifact_id = ${artifactId} AND status = 'open'`);
    return changes;
  }

  /** Agent comment budget per artifact per hour (CO-4). */
  /**
   * Agent replies on an artifact since `since`, optionally only those attributed to one handle
   * (`agent_name`). The per-handle count is what the hourly cap applies to, so several agents
   * collaborating on one board do not share a single budget.
   */
  async countAgentCommentsSince(artifactId: string, since: number, agentName?: string | null): Promise<number> {
    const handleClause = agentName ? sql` AND agent_name = ${agentName}` : sql``;
    const row = await this.query.get<Record<string, unknown>>(
      sql`SELECT COUNT(*) AS count FROM comments WHERE artifact_id = ${artifactId} AND author_via = 'agent' AND created_at >= ${since}${handleClause}`,
    );
    return row ? num(row.count) : 0;
  }

  async resolveComment(id: string, ts: number): Promise<boolean> {
    const { changes } = await this.query.run(
      sql`UPDATE comments SET resolved_at = ${ts} WHERE id = ${id} AND resolved_at IS NULL`,
    );
    return changes === 1;
  }

  /* ------------------------------- grants ------------------------------ */

  async upsertGrant(grant: Grant): Promise<void> {
    await this.query.run(sql`INSERT INTO grants (id, artifact_id, folder_id, principal_kind, principal, role, status, invited_by, invited_at, accepted_at, expires_at)
      VALUES (${grant.id}, ${grant.artifactId}, ${grant.folderId}, ${grant.principalKind}, ${grant.principal}, ${grant.role}, ${grant.status}, ${grant.invitedBy}, ${grant.invitedAt}, ${grant.acceptedAt}, ${grant.expiresAt})
      ON CONFLICT (artifact_id, principal_kind, principal) DO UPDATE SET
        role = ${grant.role},
        status = ${grant.status},
        invited_by = ${grant.invitedBy},
        invited_at = ${grant.invitedAt},
        accepted_at = ${grant.acceptedAt},
        expires_at = ${grant.expiresAt}`);
  }

  async findGrant(
    artifactId: string,
    principal: string,
    principalKind: 'email' | 'group' = 'email',
  ): Promise<Grant | undefined> {
    const row = await this.query.get<Record<string, unknown>>(
      sql`SELECT * FROM grants WHERE artifact_id = ${artifactId} AND principal_kind = ${principalKind} AND principal = ${principal}`,
    );
    return row ? mapGrant(row) : undefined;
  }

  async listGrants(artifactId: string): Promise<Grant[]> {
    const rows = await this.query.all<Record<string, unknown>>(
      sql`SELECT * FROM grants WHERE artifact_id = ${artifactId} ORDER BY invited_at ASC`,
    );
    return rows.map(mapGrant);
  }

  async countGrants(artifactId: string, statuses: GrantStatus[] = ['active', 'pending']): Promise<number> {
    const statusClauses = sql.join(
      statuses.map((status) => sql`${status}`),
      sql`, `,
    );
    const row = await this.query.get<Record<string, unknown>>(
      sql`SELECT COUNT(*) AS count FROM grants WHERE artifact_id = ${artifactId} AND status IN (${statusClauses})`,
    );
    return row ? num(row.count) : 0;
  }

  async revokeGrant(
    artifactId: string,
    principal: string,
    ts: number,
    principalKind: 'email' | 'group' = 'email',
  ): Promise<boolean> {
    const { changes } = await this.query.run(sql`UPDATE grants SET status = 'revoked', expires_at = ${ts}
      WHERE artifact_id = ${artifactId} AND principal_kind = ${principalKind} AND principal = ${principal} AND status <> 'revoked'`);
    return changes > 0;
  }

  async updateGrantRole(artifactId: string, principal: string, role: string, ts: number): Promise<boolean> {
    const { changes } = await this.query.run(sql`UPDATE grants SET role = ${role}, invited_at = ${ts}
      WHERE artifact_id = ${artifactId} AND principal_kind = 'email' AND principal = ${principal} AND status <> 'revoked'`);
    return changes > 0;
  }

  /** Activate every pending grant addressed to any of the user's emails (AC-3, AUTH-5). */
  async activateGrantsForEmails(emails: string[], ts: number, artifactId?: string): Promise<Grant[]> {
    if (emails.length === 0) return [];
    const emailClauses = sql.join(
      emails.map((email) => sql`principal = ${email}`),
      sql` OR `,
    );
    const eligible = sql`status = 'pending' AND principal_kind = 'email' AND (${emailClauses})
      AND (expires_at IS NULL OR expires_at > ${ts})
      ${artifactId ? sql`AND artifact_id = ${artifactId}` : sql``}`;
    // Avoid taking a SQLite write lock on every refresh of Shared with me.
    if (!await this.query.get(sql`SELECT 1 FROM grants WHERE ${eligible} LIMIT 1`)) return [];
    const activated = await this.query.all<Record<string, unknown>>(
      sql`UPDATE grants SET status = 'active', accepted_at = ${ts} WHERE ${eligible} RETURNING *`,
    );
    return activated.map(mapGrant);
  }

  async expireGrantsForEmails(emails: string[], ts: number): Promise<number> {
    if (emails.length === 0) return 0;
    const emailClauses = sql.join(
      emails.map((email) => sql`principal = ${email}`),
      sql` OR `,
    );
    const { changes } = await this.query.run(
      sql`UPDATE grants SET status = 'expired' WHERE status = 'pending' AND (${emailClauses})`,
    );
    void ts;
    return changes;
  }

  /** Expire pending invites whose domain is no longer allowed (AD-2). */
  async expireGrantsOutsideDomains(allowedDomains: string[], ts: number): Promise<Grant[]> {
    const pending = await this.query.all<Record<string, unknown>>(
      sql`SELECT * FROM grants WHERE status = 'pending'`,
    );
    const expired = pending
      .map(mapGrant)
      .filter((grant) => !allowedDomains.some((domain) => grant.principal.endsWith(`@${domain}`)));
    for (const grant of expired) {
      await this.query.run(sql`UPDATE grants SET status = 'expired', expires_at = ${ts} WHERE id = ${grant.id}`);
    }
    return expired;
  }

  async expireStaleGrants(now: number): Promise<number> {
    const { changes } = await this.query.run(sql`UPDATE grants SET status = 'expired'
      WHERE status = 'pending' AND expires_at IS NOT NULL AND expires_at <= ${now}`);
    return changes;
  }

  /** M23: active/pending grants whose JIT window elapsed (drives the expiry sweeper). */
  async listDueGrants(now: number, limit = 500): Promise<Grant[]> {
    const rows = await this.query.all<Record<string, unknown>>(
      sql`SELECT * FROM grants
        WHERE status IN ('active', 'pending') AND expires_at IS NOT NULL AND expires_at <= ${now}
        ORDER BY expires_at ASC LIMIT ${limit}`,
    );
    return rows.map(mapGrant);
  }

  /** M23: flip one due grant to `expired`; false when another sweep won the race. */
  async markGrantExpired(id: string, ts: number): Promise<boolean> {
    const { changes } = await this.query.run(sql`UPDATE grants SET status = 'expired'
      WHERE id = ${id} AND status IN ('active', 'pending') AND expires_at IS NOT NULL AND expires_at <= ${ts}`);
    return changes > 0;
  }

  /* ---------------- comment reactions & mentions (M25) ---------------- */

  /** Idempotent reaction add: repeating the same emoji is a no-op, not an error. */
  async addReaction(commentId: string, userId: string, emoji: string, ts: number): Promise<boolean> {
    const { changes } = await this.query.run(sql`INSERT INTO comment_reactions (comment_id, user_id, emoji, created_at)
      VALUES (${commentId}, ${userId}, ${emoji}, ${ts})
      ON CONFLICT (comment_id, user_id, emoji) DO NOTHING`);
    return changes > 0;
  }

  async removeReaction(commentId: string, userId: string, emoji: string): Promise<boolean> {
    const { changes } = await this.query.run(sql`DELETE FROM comment_reactions
      WHERE comment_id = ${commentId} AND user_id = ${userId} AND emoji = ${emoji}`);
    return changes > 0;
  }

  /**
   * Remove every user's reaction on `commentId` whose emoji is in `emojis`; returns the number of
   * rows removed. A retry clears the ❌ failure marker and the 🚫 cancel signal regardless of who
   * placed them, so the retried thread starts from a clean state.
   */
  async clearReactionsForComment(commentId: string, emojis: string[]): Promise<number> {
    if (emojis.length === 0) return 0;
    const { changes } = await this.query.run(
      sql`DELETE FROM comment_reactions WHERE comment_id = ${commentId} AND emoji IN (${sql.join(emojis.map((emoji) => sql`${emoji}`), sql`, `)})`,
    );
    return changes;
  }

  async listReactions(commentIds: string[]): Promise<CommentReaction[]> {
    if (commentIds.length === 0) return [];
    const idList = sql.join(
      commentIds.map((id) => sql`${id}`),
      sql`, `,
    );
    const rows = await this.query.all<Record<string, unknown>>(
      sql`SELECT * FROM comment_reactions WHERE comment_id IN (${idList}) ORDER BY created_at ASC`,
    );
    return rows.map((row) => ({
      commentId: String(row.comment_id),
      userId: String(row.user_id),
      emoji: String(row.emoji),
      createdAt: num(row.created_at),
    }));
  }

  async insertMention(mention: CommentMention): Promise<void> {
    await this.query.run(sql`INSERT INTO comment_mentions (comment_id, principal_kind, principal)
      VALUES (${mention.commentId}, ${mention.principalKind}, ${mention.principal})
      ON CONFLICT (comment_id, principal_kind, principal) DO NOTHING`);
  }

  /** Atomically swap a comment's mention rows after its body is edited. */
  async replaceMentions(commentId: string, mentions: CommentMention[]): Promise<void> {
    await this.transaction(async (tx) => {
      await tx.query.run(sql`DELETE FROM comment_mentions WHERE comment_id = ${commentId}`);
      for (const mention of mentions) {
        await tx.query.run(sql`INSERT INTO comment_mentions (comment_id, principal_kind, principal)
          VALUES (${mention.commentId}, ${mention.principalKind}, ${mention.principal})`);
      }
    });
  }

  async listMentions(commentId: string): Promise<CommentMention[]> {
    const rows = await this.query.all<Record<string, unknown>>(
      sql`SELECT * FROM comment_mentions WHERE comment_id = ${commentId} ORDER BY principal ASC`,
    );
    return rows.map((row) => ({
      commentId: String(row.comment_id),
      principalKind: String(row.principal_kind) as CommentMention['principalKind'],
      principal: String(row.principal),
    }));
  }

  async listMentionsForComments(commentIds: string[]): Promise<CommentMention[]> {
    const unique = [...new Set(commentIds)];
    if (unique.length === 0) return [];
    const idList = sql.join(
      unique.map((id) => sql`${id}`),
      sql`, `,
    );
    const rows = await this.query.all<Record<string, unknown>>(
      sql`SELECT * FROM comment_mentions WHERE comment_id IN (${idList}) ORDER BY principal ASC`,
    );
    return rows.map((row) => ({
      commentId: String(row.comment_id),
      principalKind: String(row.principal_kind) as CommentMention['principalKind'],
      principal: String(row.principal),
    }));
  }

  /* --------------- personal review inbox (mention dismissals) -------------- */

  /**
   * Mentions addressed to any of the viewer's principals (lower-cased emails or group
   * ids) on live, non-public artifacts, newest first. Each row is one matching principal, so
   * a comment that addresses several of the viewer's principals appears once per principal.
   */
  async listMentionsForPrincipals(
    principals: { emails: string[]; groupIds: string[] },
    options: { limit: number; after?: KeysetPosition | null; now?: number },
  ): Promise<MentionCandidateRow[]> {
    const clauses: SQL[] = [];
    if (principals.emails.length > 0) {
      clauses.push(
        sql`(m.principal_kind = 'email' AND m.principal IN (${sql.join(principals.emails.map((email) => sql`${email}`), sql`, `)}))`,
      );
    }
    if (principals.groupIds.length > 0) {
      clauses.push(
        sql`(m.principal_kind = 'group' AND m.principal IN (${sql.join(principals.groupIds.map((id) => sql`${id}`), sql`, `)}))`,
      );
    }
    if (clauses.length === 0) return [];
    const now = options.now ?? Date.now();
    const rows = await this.query.all<Record<string, unknown>>(
      sql`SELECT m.comment_id, m.principal_kind, m.principal, c.artifact_id, c.created_at
        FROM comment_mentions m
        JOIN comments c ON c.id = m.comment_id
        JOIN artifacts a ON a.id = c.artifact_id
        WHERE (${sql.join(clauses, sql` OR `)})
          AND a.deleted_at IS NULL
          AND a.public = ${false}
          AND (a.expires_at IS NULL OR a.expires_at > ${now} OR a.legal_hold = ${true})
          ${keysetClause(options.after, sql`c.created_at`, sql`c.id`)}
        ORDER BY c.created_at DESC, c.id DESC
        LIMIT ${Math.max(options.limit, 1)}`,
    );
    return rows.map((row) => ({
      commentId: String(row.comment_id),
      principalKind: String(row.principal_kind) as 'email' | 'group',
      principal: String(row.principal),
      artifactId: String(row.artifact_id),
      createdAt: num(row.created_at),
    }));
  }

  /**
   * Open proposals on artifacts the viewer owns, holds an active direct/group grant on, or
   * reaches through a folder grant, newest first. Workspace-visible templates are readable
   * by every signed-in viewer, so they are candidates too; the service decides reviewability.
   * The viewer's own browser submissions are never reviewable for them and are excluded here.
   * Only label metadata is projected — never the proposed content.
   */
  async listOpenProposalsForPrincipals(
    principals: { userId: string; emails: string[]; groupIds: string[]; folderIds: string[] },
    options: { limit: number; after?: KeysetPosition | null; now?: number },
  ): Promise<ProposalCandidateRow[]> {
    const now = options.now ?? Date.now();
    const access: SQL[] = [sql`a.owner_id = ${principals.userId}`];
    const principalClauses: SQL[] = [
      ...principals.emails.map(
        (email) => sql`(g.principal_kind = 'email' AND g.principal = ${email})`,
      ),
      ...principals.groupIds.map(
        (id) => sql`(g.principal_kind = 'group' AND g.principal = ${id})`,
      ),
    ];
    if (principalClauses.length > 0) {
      access.push(
        sql`EXISTS (SELECT 1 FROM grants g WHERE g.artifact_id = a.id AND g.status = 'active' AND (g.expires_at IS NULL OR g.expires_at > ${now}) AND (${sql.join(principalClauses, sql` OR `)}))`,
      );
    }
    if (principals.folderIds.length > 0) {
      access.push(sql`a.folder_id IN (${sql.join(principals.folderIds.map((id) => sql`${id}`), sql`, `)})`);
    }
    access.push(sql`(a.is_template = ${true} AND a.template_visibility = ${'workspace'})`);
    const rows = await this.query.all<Record<string, unknown>>(
      sql`SELECT p.id, p.artifact_id, p.base_version, p.title, p.author_id, p.author_via, p.created_at,
                 a.slug, a.title AS artifact_title, a.current_version
        FROM edit_proposals p
        JOIN artifacts a ON a.id = p.artifact_id
        WHERE p.status = 'open'
          AND NOT (p.author_id = ${principals.userId} AND p.author_via <> 'agent')
          AND a.deleted_at IS NULL
          AND (a.expires_at IS NULL OR a.expires_at > ${now} OR a.legal_hold = ${true})
          AND (${sql.join(access, sql` OR `)})
          ${keysetClause(options.after, sql`p.created_at`, sql`p.id`)}
        ORDER BY p.created_at DESC, p.id DESC
        LIMIT ${Math.max(options.limit, 1)}`,
    );
    return rows.map((row) => ({
      id: String(row.id),
      artifactId: String(row.artifact_id),
      baseVersion: num(row.base_version),
      title: String(row.title),
      authorId: String(row.author_id),
      authorVia: String(row.author_via),
      createdAt: num(row.created_at),
      slug: String(row.slug),
      artifactTitle: String(row.artifact_title),
      currentVersion: num(row.current_version),
    }));
  }

  /**
   * Unresolved, unexpired confirmations requested by `userId`, newest first. The table has
   * no `created_at`; `expires_at` is `created_at + TTL` for every row, so it orders identically
   * and `after.at` is compared against it.
   */
  async listLivePendingActionsForUser(
    userId: string,
    options: { limit: number; after?: KeysetPosition | null; now?: number },
  ): Promise<PendingAction[]> {
    const now = options.now ?? Date.now();
    const rows = await this.query.all<Record<string, unknown>>(
      sql`SELECT * FROM pending_actions
        WHERE requested_by = ${userId}
          AND resolved_at IS NULL
          AND expires_at > ${now}
          ${keysetClause(options.after, sql`expires_at`, sql`id`)}
        ORDER BY expires_at DESC, id DESC
        LIMIT ${Math.max(options.limit, 1)}`,
    );
    return rows.map(mapPendingAction);
  }

  /** Artifacts by id in one query, in any state; callers apply their own visibility rules. */
  async listArtifactsByIds(ids: string[]): Promise<Artifact[]> {
    const unique = [...new Set(ids)];
    if (unique.length === 0) return [];
    const rows = await this.query.all<Record<string, unknown>>(
      sql`SELECT * FROM artifacts WHERE id IN (${sql.join(unique.map((id) => sql`${id}`), sql`, `)})`,
    );
    return rows.map(mapArtifact);
  }

  /** Every grant on several artifacts in one query (batched effective-role resolution). */
  async listGrantsForArtifacts(artifactIds: string[]): Promise<Grant[]> {
    const unique = [...new Set(artifactIds)];
    if (unique.length === 0) return [];
    const rows = await this.query.all<Record<string, unknown>>(
      sql`SELECT * FROM grants WHERE artifact_id IN (${sql.join(unique.map((id) => sql`${id}`), sql`, `)}) ORDER BY invited_at ASC`,
    );
    return rows.map(mapGrant);
  }

  /** Idempotent personal dismissal of one mention; true only when this call inserted the row. */
  async insertMentionDismissal(userId: string, commentId: string, ts: number): Promise<boolean> {
    const { changes } = await this.query.run(
      sql`INSERT INTO inbox_mention_dismissals (user_id, comment_id, dismissed_at)
        VALUES (${userId}, ${commentId}, ${ts})
        ON CONFLICT (user_id, comment_id) DO NOTHING`,
    );
    return changes > 0;
  }

  /** Comment ids among `commentIds` that `userId` has dismissed. */
  async listMentionDismissals(userId: string, commentIds: string[]): Promise<string[]> {
    const unique = [...new Set(commentIds)];
    if (unique.length === 0) return [];
    const rows = await this.query.all<Record<string, unknown>>(
      sql`SELECT comment_id FROM inbox_mention_dismissals
        WHERE user_id = ${userId} AND comment_id IN (${sql.join(unique.map((id) => sql`${id}`), sql`, `)})`,
    );
    return rows.map((row) => String(row.comment_id));
  }

  /* --------------- living dashboard refresh schedules (M28) --------------- */

  private static mapRefreshSchedule(row: Record<string, unknown>): ArtifactRefreshSchedule {
    return {
      artifactId: String(row.artifact_id),
      connectorTool: String(row.connector_tool),
      args: parseJson<Record<string, unknown>>(row.args_json, {}),
      targetKind: String(row.target_kind) as ArtifactRefreshSchedule['targetKind'],
      targetKey: String(row.target_key),
      intervalSeconds: num(row.interval_seconds),
      enabled: bool(row.enabled),
      lastRunAt: numOrNull(row.last_run_at),
      lastSuccessAt: numOrNull(row.last_success_at),
      lastStatus: strOrNull(row.last_status),
      lastError: strOrNull(row.last_error),
      nextRunAt: numOrNull(row.next_run_at),
      consecutiveFailures:
        row.consecutive_failures !== undefined && row.consecutive_failures !== null
          ? num(row.consecutive_failures)
          : 0,
      createdBy: strOrNull(row.created_by),
      updatedAt: num(row.updated_at),
    };
  }

  async upsertRefreshSchedule(
    schedule: Omit<ArtifactRefreshSchedule, 'nextRunAt' | 'consecutiveFailures' | 'lastSuccessAt'> & {
      lastSuccessAt?: number | null;
      nextRunAt?: number | null | undefined;
      consecutiveFailures?: number | undefined;
    },
  ): Promise<void> {
    const nextRunAt =
      schedule.nextRunAt !== undefined
        ? schedule.nextRunAt
        : schedule.intervalSeconds > 0
          ? schedule.updatedAt + schedule.intervalSeconds * 1000
          : null;
    const consecutiveFailures = schedule.consecutiveFailures ?? 0;
    const lastSuccessAt = schedule.lastSuccessAt ?? (schedule.lastStatus === 'ok' ? schedule.lastRunAt : null);
    await this.query.run(sql`INSERT INTO artifact_refresh_schedules (artifact_id, connector_tool, args_json, target_kind, target_key, interval_seconds, enabled, last_run_at, last_success_at, last_status, last_error, next_run_at, consecutive_failures, created_by, updated_at)
      VALUES (${schedule.artifactId}, ${schedule.connectorTool}, ${JSON.stringify(schedule.args)}, ${schedule.targetKind}, ${schedule.targetKey}, ${schedule.intervalSeconds}, ${schedule.enabled}, ${schedule.lastRunAt}, ${lastSuccessAt}, ${schedule.lastStatus}, ${schedule.lastError}, ${nextRunAt}, ${consecutiveFailures}, ${schedule.createdBy}, ${schedule.updatedAt})
      ON CONFLICT (artifact_id) DO UPDATE SET
        connector_tool = ${schedule.connectorTool},
        args_json = ${JSON.stringify(schedule.args)},
        target_kind = ${schedule.targetKind},
        target_key = ${schedule.targetKey},
        interval_seconds = ${schedule.intervalSeconds},
        enabled = ${schedule.enabled},
        last_run_at = ${schedule.lastRunAt},
        last_status = ${schedule.lastStatus},
        last_error = ${schedule.lastError},
        next_run_at = ${nextRunAt},
        consecutive_failures = ${consecutiveFailures},
        created_by = ${schedule.createdBy},
        updated_at = ${schedule.updatedAt}`);
  }

  async findRefreshSchedule(artifactId: string): Promise<ArtifactRefreshSchedule | undefined> {
    const row = await this.query.get<Record<string, unknown>>(
      sql`SELECT * FROM artifact_refresh_schedules WHERE artifact_id = ${artifactId}`,
    );
    return row ? Repo.mapRefreshSchedule(row) : undefined;
  }

  async listRefreshSchedules(): Promise<ArtifactRefreshSchedule[]> {
    const rows = await this.query.all<Record<string, unknown>>(
      sql`SELECT * FROM artifact_refresh_schedules ORDER BY updated_at ASC`,
    );
    return rows.map(Repo.mapRefreshSchedule);
  }

  /**
   * Atomically claim up to `limit` due refresh schedules and advance their `next_run_at`
   * lease (`now + interval_seconds * 1000`) so concurrent replicas never double-run the
   * same schedule. Postgres uses `FOR UPDATE SKIP LOCKED`; SQLite uses `BEGIN IMMEDIATE`.
   */
  async claimDueRefreshSchedules(now: number, limit = 20): Promise<ArtifactRefreshSchedule[]> {
    if (limit <= 0) return [];
    return this.transaction(
      async (tx) => {
        const lockClause = this.dialect === 'postgres' ? sql` FOR UPDATE SKIP LOCKED` : sql``;
        const rows = await tx.query.all<Record<string, unknown>>(
          sql`SELECT * FROM artifact_refresh_schedules
            WHERE enabled = ${true}
              AND interval_seconds > 0
              AND (next_run_at IS NULL OR next_run_at <= ${now})
            ORDER BY COALESCE(next_run_at, 0) ASC
            LIMIT ${limit}${lockClause}`,
        );
        const claimed = rows.map(Repo.mapRefreshSchedule);
        for (const schedule of claimed) {
          const leaseUntil = now + Math.max(schedule.intervalSeconds * 1000, 60_000);
          await tx.query.run(
            sql`UPDATE artifact_refresh_schedules
              SET next_run_at = ${leaseUntil}
              WHERE artifact_id = ${schedule.artifactId}`,
          );
          schedule.nextRunAt = leaseUntil;
        }
        return claimed;
      },
      { immediate: true },
    );
  }

  async recordRefreshRun(
    artifactId: string,
    run: {
      lastRunAt: number;
      status: string;
      error: string | null;
      updatedAt: number;
      consecutiveFailures?: number | undefined;
      nextRunAt?: number | null | undefined;
      enabled?: boolean | undefined;
    },
  ): Promise<void> {
    const sets: SQL[] = [
      sql`last_run_at = ${run.lastRunAt}`,
      sql`last_status = ${run.status}`,
      sql`last_error = ${run.error}`,
      sql`updated_at = ${run.updatedAt}`,
    ];
    if (run.status === 'ok') sets.push(sql`last_success_at = ${run.lastRunAt}`);
    if (run.consecutiveFailures !== undefined) {
      sets.push(sql`consecutive_failures = ${run.consecutiveFailures}`);
    }
    if (run.nextRunAt !== undefined) {
      sets.push(sql`next_run_at = ${run.nextRunAt}`);
    }
    if (run.enabled !== undefined) {
      sets.push(sql`enabled = ${run.enabled}`);
    }
    await this.query.run(sql`UPDATE artifact_refresh_schedules
      SET ${sql.join(sets, sql`, `)}
      WHERE artifact_id = ${artifactId}`);
  }

  async deleteRefreshSchedule(artifactId: string): Promise<boolean> {
    const { changes } = await this.query.run(
      sql`DELETE FROM artifact_refresh_schedules WHERE artifact_id = ${artifactId}`,
    );
    return changes > 0;
  }

  /* ------------------ templates & backlinks (M27) ------------------ */

  /** Update or clear an artifact's optional auto-expiry timestamp. */
  async setArtifactExpiry(id: string, expiresAt: number | null, updatedAt: number): Promise<void> {
    await this.query.run(sql`UPDATE artifacts
      SET expires_at = ${expiresAt}, updated_at = ${updatedAt}
      WHERE id = ${id}`);
  }

  /** Non-deleted artifacts whose TTL has elapsed (excluding those under legal hold). */
  async listExpiredArtifacts(now: number): Promise<Artifact[]> {
    const rows = await this.query.all<Record<string, unknown>>(
      sql`SELECT * FROM artifacts
        WHERE deleted_at IS NULL
          AND legal_hold = ${false}
          AND expires_at IS NOT NULL
          AND expires_at <= ${now}
        ORDER BY expires_at ASC
        LIMIT 200`,
    );
    return rows.map(mapArtifact);
  }

  /** M27: publish or unpublish an artifact as an organization template. */
  async setArtifactTemplate(
    id: string,
    isTemplate: boolean,
    category: string | null,
    updatedAt: number,
    visibility: 'workspace' | 'shared' = 'shared',
  ): Promise<void> {
    const effectiveVisibility = isTemplate ? visibility : 'shared';
    await this.query.run(sql`UPDATE artifacts
      SET is_template = ${isTemplate},
          template_category = ${isTemplate ? category : null},
          template_visibility = ${effectiveVisibility},
          updated_at = ${updatedAt}
      WHERE id = ${id}`);
  }

  /** Replace the outgoing `curio://` references of one artifact (M27). */
  async replaceArtifactLinks(sourceArtifactId: string, targetSlugs: string[], ts: number): Promise<void> {
    await this.transaction(async (tx) => {
      await tx.query.run(sql`DELETE FROM artifact_links WHERE source_artifact_id = ${sourceArtifactId}`);
      for (const slug of [...new Set(targetSlugs)]) {
        await tx.query.run(sql`INSERT INTO artifact_links (source_artifact_id, target_slug, created_at)
          VALUES (${sourceArtifactId}, ${slug}, ${ts})
          ON CONFLICT (source_artifact_id, target_slug) DO NOTHING`);
      }
    });
  }

  /** Source artifact ids that reference `targetSlug` (M27 backlinks). */
  async listBacklinkSources(targetSlug: string, limit = 200): Promise<ArtifactLink[]> {
    const rows = await this.query.all<Record<string, unknown>>(
      sql`SELECT * FROM artifact_links WHERE target_slug = ${targetSlug} ORDER BY created_at DESC LIMIT ${limit}`,
    );
    return rows.map((row) => ({
      sourceArtifactId: String(row.source_artifact_id),
      targetSlug: String(row.target_slug),
      createdAt: num(row.created_at),
    }));
  }

  async listOutgoingLinks(sourceArtifactId: string): Promise<ArtifactLink[]> {
    const rows = await this.query.all<Record<string, unknown>>(
      sql`SELECT * FROM artifact_links WHERE source_artifact_id = ${sourceArtifactId} ORDER BY target_slug ASC`,
    );
    return rows.map((row) => ({
      sourceArtifactId: String(row.source_artifact_id),
      targetSlug: String(row.target_slug),
      createdAt: num(row.created_at),
    }));
  }

  /* ---------------- explicit source pins (artifact_dependencies) ---------------- */

  private static mapDependency(row: Record<string, unknown>): ArtifactDependency {
    return {
      id: String(row.id),
      artifactId: String(row.artifact_id),
      sourceArtifactId: String(row.source_artifact_id),
      sourceVersion: num(row.source_version),
      declaredBy: String(row.declared_by),
      createdAt: num(row.created_at),
      updatedAt: num(row.updated_at),
    };
  }

  /** Every pin declared on one artifact, oldest declaration first. */
  async listDependencies(artifactId: string): Promise<ArtifactDependency[]> {
    const rows = await this.query.all<Record<string, unknown>>(
      sql`SELECT * FROM artifact_dependencies WHERE artifact_id = ${artifactId} ORDER BY created_at ASC, id ASC`,
    );
    return rows.map(Repo.mapDependency);
  }

  /**
   * Declare or re-pin inside one transaction that also enforces the per-artifact cap, so two
   * concurrent declarations can never both slip through a check-then-insert gap. The
   * dependent's row is locked first (`FOR UPDATE` on Postgres; SQLite writers already serialize
   * on `BEGIN IMMEDIATE`) — the same lock a version commit takes — so declarations on one
   * artifact run one at a time and the second one sees the first one's row. A re-pin never
   * counts toward the cap.
   */
  async upsertDependency(dependency: ArtifactDependency, limit: number): Promise<DependencyUpsertOutcome> {
    return this.transaction(async (tx) => {
      const lockClause = this.dialect === 'postgres' ? sql` FOR UPDATE` : sql``;
      // Lock both endpoints (in id order) so a version prune on the source serializes with a
      // pin that would protect one of its versions, without a cross-pin deadlock.
      for (const id of [...new Set([dependency.artifactId, dependency.sourceArtifactId])].sort()) {
        await tx.query.get(sql`SELECT id FROM artifacts WHERE id = ${id}${lockClause}`);
      }
      const artifact = await tx.query.get<Record<string, unknown>>(
        sql`SELECT id FROM artifacts WHERE id = ${dependency.artifactId} AND deleted_at IS NULL`,
      );
      // Soft-deleted or purged while the request was in flight: nothing left to pin onto.
      if (!artifact) return { outcome: 'artifact_gone' };
      const existing = await tx.query.get<Record<string, unknown>>(
        sql`SELECT * FROM artifact_dependencies WHERE artifact_id = ${dependency.artifactId} AND source_artifact_id = ${dependency.sourceArtifactId}`,
      );
      if (existing) {
        await tx.query.run(
          sql`UPDATE artifact_dependencies SET source_version = ${dependency.sourceVersion}, declared_by = ${dependency.declaredBy}, updated_at = ${dependency.updatedAt}
            WHERE artifact_id = ${dependency.artifactId} AND source_artifact_id = ${dependency.sourceArtifactId}`,
        );
        const previousVersion = num(existing.source_version);
        return {
          outcome: 'repinned',
          previousVersion,
          row: Repo.mapDependency({
            ...existing,
            source_version: dependency.sourceVersion,
            declared_by: dependency.declaredBy,
            updated_at: dependency.updatedAt,
          }),
        };
      }
      const countRow = await tx.query.get<Record<string, unknown>>(
        sql`SELECT COUNT(*) AS count FROM artifact_dependencies WHERE artifact_id = ${dependency.artifactId}`,
      );
      if (num(countRow?.count) >= limit) return { outcome: 'limit_reached' };
      await tx.query.run(
        sql`INSERT INTO artifact_dependencies (id, artifact_id, source_artifact_id, source_version, declared_by, created_at, updated_at)
          VALUES (${dependency.id}, ${dependency.artifactId}, ${dependency.sourceArtifactId}, ${dependency.sourceVersion}, ${dependency.declaredBy}, ${dependency.createdAt}, ${dependency.updatedAt})`,
      );
      return { outcome: 'declared', row: dependency };
    });
  }

  /** Remove the pin on one source; true only when a row was deleted. */
  async deleteDependency(artifactId: string, sourceArtifactId: string): Promise<boolean> {
    const { changes } = await this.query.run(
      sql`DELETE FROM artifact_dependencies WHERE artifact_id = ${artifactId} AND source_artifact_id = ${sourceArtifactId}`,
    );
    return changes === 1;
  }

  /* ------------------- edit proposals (M24, edit_proposals) ------------------- */

  /**
   * `linkKind` and `predecessorId` are set together or not at all: a link without both is a
   * caller bug. A missing value counts as null — drizzle drops `undefined` parameters, which
   * would silently shift every later placeholder, so nothing optional reaches SQL unnormalized.
   */
  private static assertLinked(proposal: EditProposal): void {
    if ((Repo.predecessorOf(proposal) === null) !== (Repo.linkKindOf(proposal) === null)) {
      throw new Error('A proposal link needs both a predecessor id and a link kind.');
    }
  }

  private static predecessorOf(proposal: EditProposal): string | null {
    return proposal.predecessorId ?? null;
  }

  private static linkKindOf(proposal: EditProposal): ProposalLinkKind | null {
    return proposal.linkKind ?? null;
  }

  /** Serialized original hunks, or NULL when there are none (an empty list is no patch either). */
  private static serializePatches(proposal: EditProposal): string | null {
    return proposal.patches?.length ? JSON.stringify(proposal.patches) : null;
  }

  /** One INSERT of a proposal row; shared by the plain insert and the atomic reapplication. */
  private static insertProposalRow(tx: Repo, proposal: EditProposal): Promise<{ changes: number }> {
    return tx.query.run(sql`INSERT INTO edit_proposals (id, artifact_id, base_version, title, summary, content, files_json, compiled_js, content_sha256, byte_size, status, author_id, author_via, created_at, resolved_by, resolved_at, rejection_reason, merged_version, patches_json, predecessor_id, link_kind)
      VALUES (${proposal.id}, ${proposal.artifactId}, ${proposal.baseVersion}, ${proposal.title}, ${proposal.summary}, ${proposal.content}, ${proposal.files ? JSON.stringify(proposal.files) : null}, ${proposal.compiledJs}, ${proposal.contentSha256}, ${proposal.byteSize}, ${proposal.status}, ${proposal.authorId}, ${proposal.authorVia}, ${proposal.createdAt}, ${proposal.resolvedBy}, ${proposal.resolvedAt}, ${proposal.rejectionReason}, ${proposal.mergedVersion}, ${Repo.serializePatches(proposal)}, ${Repo.predecessorOf(proposal)}, ${Repo.linkKindOf(proposal)})`);
  }

  /**
   * Insert one staged proposal. A linked proposal (revision or reapplication) must name a
   * predecessor on the same artifact: the foreign key guarantees the row exists and this check
   * keeps lineage inside one artifact, so a cross-artifact id is refused instead of stored.
   */
  async insertProposal(proposal: EditProposal): Promise<void> {
    if (this.dbHandle) return this.transaction((tx) => Repo.insertProposalIn(tx, proposal));
    return Repo.insertProposalIn(this, proposal);
  }

  /**
   * Insert under the artifact row lock so an open proposal's base version cannot be deleted by
   * a concurrent prune. Callers already inside a transaction use the active handle.
   */
  private static async insertProposalIn(tx: Repo, proposal: EditProposal): Promise<void> {
    Repo.assertLinked(proposal);
    const lockClause = tx.dialect === 'postgres' ? sql` FOR UPDATE` : sql``;
    await tx.query.get(sql`SELECT id FROM artifacts WHERE id = ${proposal.artifactId}${lockClause}`);
    const predecessorId = Repo.predecessorOf(proposal);
    if (predecessorId !== null) {
      const predecessor = await tx.query.get<Record<string, unknown>>(
        sql`SELECT artifact_id FROM edit_proposals WHERE id = ${predecessorId}`,
      );
      if (!predecessor || String(predecessor.artifact_id) !== proposal.artifactId) {
        throw new Error(`Proposal predecessor ${predecessorId} does not exist on artifact ${proposal.artifactId}.`);
      }
    }
    await Repo.insertProposalRow(tx, proposal);
  }

  /**
   * Insert a reapplication of `proposal.predecessorId` against the artifact's live version,
   * atomically. The artifact row is locked first (`FOR UPDATE` on Postgres; `BEGIN IMMEDIATE`
   * on SQLite) — the same lock a version commit takes — then the live `current_version` is
   * compared with `expectedCurrentVersion` and the predecessor is re-checked for eligibility
   * (same artifact, original hunks on record, superseded or stale). Only then is the row
   * written, so a reapplication racing a publish can never land a proposal that is already
   * stale, and a pre-0037 row (no hunks) can never be reapplied. The original is never modified.
   *
   * `active` runs the same locked compare-and-insert in a caller's transaction, so an
   * idempotency claim can commit with the reapplication instead of after it.
   */
  async insertReapplication(
    proposal: EditProposal,
    expectedCurrentVersion: number,
    active?: Repo,
  ): Promise<ReapplicationOutcome> {
    if (active) return Repo.insertReapplicationIn(active, proposal, expectedCurrentVersion, active.dialect);
    return this.transaction((tx) =>
      Repo.insertReapplicationIn(tx, proposal, expectedCurrentVersion, this.dialect),
    );
  }

  /** The locked compare-and-insert behind `insertReapplication`, runnable on a transaction. */
  private static async insertReapplicationIn(
    tx: Repo,
    proposal: EditProposal,
    expectedCurrentVersion: number,
    dialect: 'sqlite' | 'postgres',
  ): Promise<ReapplicationOutcome> {
    Repo.assertLinked(proposal);
    const predecessorId = Repo.predecessorOf(proposal);
    if (predecessorId === null || Repo.linkKindOf(proposal) !== 'reapply') {
      throw new Error('A reapplication must link its predecessor with link kind "reapply".');
    }
    // The hunks were applied to `expectedCurrentVersion`; a row based anywhere else would land stale.
    if (proposal.baseVersion !== expectedCurrentVersion) {
      throw new Error(`A reapplication based on v${proposal.baseVersion} cannot be compared against v${expectedCurrentVersion}.`);
    }
    const lockClause = dialect === 'postgres' ? sql` FOR UPDATE` : sql``;
    const artifact = await tx.query.get<Record<string, unknown>>(
      sql`SELECT current_version FROM artifacts WHERE id = ${proposal.artifactId} AND deleted_at IS NULL${lockClause}`,
    );
    if (!artifact) return { outcome: 'artifact_gone' };
    const currentVersion = num(artifact.current_version);
    if (currentVersion !== expectedCurrentVersion) return { outcome: 'version_moved', currentVersion };
    const eligible = await tx.query.get<Record<string, unknown>>(
      sql`SELECT id FROM edit_proposals WHERE id = ${predecessorId} AND artifact_id = ${proposal.artifactId} AND ${Repo.reapplicable(currentVersion)}`,
    );
    if (!eligible) return { outcome: 'ineligible' };
    await Repo.insertProposalRow(tx, proposal);
    return { outcome: 'inserted', currentVersion };
  }

  /**
   * Reapply candidates: the original hunks are on record (pre-0037 rows and content/files
   * proposals have none) and the proposal is superseded, or still open behind the live version.
   */
  private static reapplicable(currentVersion: number): SQL {
    return sql`patches_json IS NOT NULL AND (status = 'superseded' OR (status = 'open' AND base_version < ${currentVersion}))`;
  }

  /** Stale or superseded proposals that still carry their original hunks, oldest first. */
  async listReapplicableProposals(artifactId: string, currentVersion: number): Promise<EditProposal[]> {
    const rows = await this.query.all<Record<string, unknown>>(
      sql`SELECT * FROM edit_proposals WHERE artifact_id = ${artifactId} AND ${Repo.reapplicable(currentVersion)} ORDER BY created_at ASC, id ASC`,
    );
    return rows.map(mapProposal);
  }

  /** Proposals that explicitly link to `proposalId` (revisions and reapplications), oldest first. */
  async listProposalSuccessors(proposalId: string): Promise<EditProposal[]> {
    const rows = await this.query.all<Record<string, unknown>>(
      sql`SELECT * FROM edit_proposals WHERE predecessor_id = ${proposalId} ORDER BY created_at ASC, id ASC`,
    );
    return rows.map(mapProposal);
  }

  /** Authorization and provenance only: do not fetch staged files, compiled JS or patch text. */
  async findProposalPin(id: string): Promise<Pick<EditProposal, 'id' | 'artifactId' | 'baseVersion' | 'authorId' | 'contentSha256'> | undefined> {
    const row = await this.query.get<Record<string, unknown>>(
      sql`SELECT id, artifact_id, base_version, author_id, content_sha256 FROM edit_proposals WHERE id = ${id}`,
    );
    return row && {
      id: String(row.id), artifactId: String(row.artifact_id), baseVersion: num(row.base_version),
      authorId: String(row.author_id), contentSha256: String(row.content_sha256),
    };
  }

  async findProposal(id: string): Promise<EditProposal | undefined> {
    const row = await this.query.get<Record<string, unknown>>(
      sql`SELECT * FROM edit_proposals WHERE id = ${id}`,
    );
    return row ? mapProposal(row) : undefined;
  }

  async listProposals(
    artifactId: string,
    options: { statuses?: string[]; limit?: number; offset?: number } = {},
  ): Promise<EditProposal[]> {
    const limit = Math.min(Math.max(options.limit ?? 100, 1), 500);
    const offset = Math.max(options.offset ?? 0, 0);
    const statuses = options.statuses ?? [];
    const filter = this.proposalStatusFilter(statuses);
    const rows = await this.query.all<Record<string, unknown>>(
      sql`SELECT * FROM edit_proposals WHERE artifact_id = ${artifactId}${filter}
        ORDER BY created_at DESC LIMIT ${limit} OFFSET ${offset}`,
    );
    return rows.map(mapProposal);
  }

  /** Exact proposal count for a status filter (never capped, unlike `listProposals`). */
  /**
   * Envelope metadata for the open proposals on one artifact, newest first. Explicit columns
   * keep the staged content, files and compiled JS out of memory: a handoff names work to do,
   * never the payload or a diff.
   */
  async listOpenProposalSummaries(artifactId: string, limit = 50): Promise<OpenProposalSummaryRow[]> {
    const cap = Math.min(Math.max(Math.floor(limit), 1), 500);
    const rows = await this.query.all<Record<string, unknown>>(
      sql`SELECT id, base_version, title, summary, byte_size, created_at, status
        FROM edit_proposals WHERE artifact_id = ${artifactId} AND status = 'open'
        ORDER BY created_at DESC, id DESC LIMIT ${cap}`,
    );
    return rows.map((row) => ({
      id: String(row.id),
      baseVersion: num(row.base_version),
      title: String(row.title),
      summary: strOrNull(row.summary),
      byteSize: num(row.byte_size),
      createdAt: num(row.created_at),
      status: String(row.status) as EditProposalStatus,
    }));
  }

  async countProposals(artifactId: string, options: { statuses?: string[] } = {}): Promise<number> {
    const filter = this.proposalStatusFilter(options.statuses ?? []);
    const row = await this.query.get<Record<string, unknown>>(
      sql`SELECT COUNT(*) AS count FROM edit_proposals WHERE artifact_id = ${artifactId}${filter}`,
    );
    return row ? num(row.count) : 0;
  }

  private proposalStatusFilter(statuses: string[]): SQL {
    if (statuses.length === 0) return sql``;
    return sql` AND status IN (${sql.join(
      statuses.map((status) => sql`${status}`),
      sql`, `,
    )})`;
  }

  /** Resolve an open proposal exactly once (merge, reject, or supersede). */
  async resolveProposal(
    id: string,
    resolution: {
      status: 'merged' | 'rejected' | 'superseded';
      resolvedBy: string | null;
      resolvedAt: number;
      rejectionReason?: string | null;
      mergedVersion?: number | null;
    },
  ): Promise<boolean> {
    const { changes } = await this.query.run(sql`UPDATE edit_proposals
      SET status = ${resolution.status},
          resolved_by = ${resolution.resolvedBy},
          resolved_at = ${resolution.resolvedAt},
          rejection_reason = ${resolution.rejectionReason ?? null},
          merged_version = ${resolution.mergedVersion ?? null}
      WHERE id = ${id} AND status = 'open'`);
    return changes === 1;
  }

  /** Every other open proposal becomes stale once one is merged (M24). */
  async supersedeOpenProposals(artifactId: string, exceptId: string, ts: number): Promise<number> {
    const { changes } = await this.query.run(sql`UPDATE edit_proposals
      SET status = 'superseded', resolved_at = ${ts}
      WHERE artifact_id = ${artifactId} AND status = 'open' AND id <> ${exceptId}`);
    return changes;
  }

  /** M24: route every non-owner/agent edit into a staged proposal while the lock is on. */
  async setArtifactProposalLock(id: string, locked: boolean, updatedAt: number): Promise<void> {
    await this.query.run(
      sql`UPDATE artifacts SET agent_proposal_lock = ${locked}, updated_at = ${updatedAt} WHERE id = ${id}`,
    );
  }

  /** Set (or clear to the default) the per-artifact max version cap (1..ceiling). */
  async setArtifactMaxVersions(id: string, maxVersions: number | null, updatedAt: number): Promise<void> {
    await this.query.run(
      sql`UPDATE artifacts SET max_versions = ${maxVersions}, updated_at = ${updatedAt} WHERE id = ${id}`,
    );
  }

  /* ------------------------------- audit ------------------------------- */

  async latestAudit(): Promise<AuditEntry | undefined> {
    const row = await this.query.get<Record<string, unknown>>(
      sql`SELECT * FROM audit_log ORDER BY id DESC LIMIT 1`,
    );
    return row ? mapAudit(row) : undefined;
  }

  async insertAuditRaw(entry: AuditInput & { prevHash: string }): Promise<number> {
    const inserted = await this.query.get<Record<string, unknown>>(
      sql`INSERT INTO audit_log (ts, actor_type, actor_id, action, artifact_id, target_email, ip, user_agent, session_id, details_json, prev_hash)
        VALUES (${entry.ts}, ${entry.actorType}, ${entry.actorId ?? null}, ${entry.action}, ${entry.artifactId ?? null}, ${entry.targetEmail ?? null}, ${entry.ip ?? null}, ${entry.userAgent ?? null}, ${entry.sessionId ?? null}, ${entry.details ? JSON.stringify(entry.details) : null}, ${entry.prevHash})
        RETURNING id`,
    );
    return inserted ? num(inserted.id) : 0;
  }

  async findAuditById(id: number): Promise<AuditEntry | undefined> {
    const row = await this.query.get<Record<string, unknown>>(sql`SELECT * FROM audit_log WHERE id = ${id}`);
    return row ? mapAudit(row) : undefined;
  }

  async listAudit(filter: AuditFilter = {}): Promise<AuditEntry[]> {
    const limit = Math.min(Math.max(filter.limit ?? 100, 1), 1000);
    const offsetClause =
      filter.offset !== undefined && filter.beforeId === undefined && filter.offset > 0
        ? sql` OFFSET ${filter.offset}`
        : sql``;
    const rows = await this.query.all<Record<string, unknown>>(
      sql`SELECT * FROM audit_log WHERE ${auditClauses(filter)} ORDER BY id DESC LIMIT ${limit}${offsetClause}`,
    );
    return rows.map(mapAudit);
  }

  async countAudit(filter: AuditFilter = {}): Promise<number> {
    const row = await this.query.get<Record<string, unknown>>(
      sql`SELECT COUNT(*) AS count FROM audit_log WHERE ${auditClauses(filter)}`,
    );
    return row ? num(row.count) : 0;
  }

  async listAuditChain(): Promise<AuditEntry[]> {
    const rows = await this.query.all<Record<string, unknown>>(sql`SELECT * FROM audit_log ORDER BY id ASC`);
    return rows.map(mapAudit);
  }

  /** Ascending page after `afterId`, for chain walks and full-range exports (same filters as `listAudit`). */
  async listAuditAfterId(afterId: number, limit = 500, filter: AuditFilter = {}): Promise<AuditEntry[]> {
    const rows = await this.query.all<Record<string, unknown>>(
      sql`SELECT * FROM audit_log WHERE ${auditClauses(filter)} AND id > ${afterId}
        ORDER BY id ASC LIMIT ${limit}`,
    );
    return rows.map(mapAudit);
  }

  /* ------------------------------ assets ------------------------------- */

  private static mapAsset(row: Record<string, unknown>): ArtifactAsset {
    return {
      id: String(row.id),
      artifactId: String(row.artifact_id),
      sha256: String(row.sha256),
      mime: String(row.mime),
      bytes: num(row.bytes),
      filename: String(row.filename),
      scanState: String(row.scan_state) as ArtifactAsset['scanState'],
      createdBy: strOrNull(row.created_by),
      createdAt: num(row.created_at),
    };
  }

  /** SQLite's BEGIN IMMEDIATE already excludes other writers. On Postgres the owner
   * row serializes the usage read with all inserts charging the same quota. */
  async lockAssetOwner(userId: string): Promise<void> {
    if (this.dialect === 'postgres') {
      await this.query.get(sql`SELECT id FROM users WHERE id = ${userId} FOR NO KEY UPDATE`);
    }
  }

  /** Start or refresh a durable grace period BEFORE touching the store. Simultaneous
   * writers share the same generation until a collector retires it. */
  async stageAssetBlob(sha: string, bytes: number): Promise<string> {
    const row = await this.query.get<{ generation: string }>(sql`
      INSERT INTO asset_blob_candidates (sha256, generation, bytes, touched_at, writers)
      VALUES (${sha}, ${randomUUID()}, ${bytes}, ${Date.now()}, 1)
      ON CONFLICT (sha256) DO UPDATE SET touched_at = excluded.touched_at, bytes = excluded.bytes,
        writers = asset_blob_candidates.writers + 1
      RETURNING generation`);
    if (!row) throw new Error('Failed to register asset staging.');
    return row.generation;
  }

  /** Explicit deletions have no staging grace of their own. Do not disturb another writer. */
  async queueAssetRemoval(sha: string, bytes: number): Promise<void> {
    await this.query.run(sql`INSERT INTO asset_blob_candidates (sha256, generation, bytes, touched_at)
      VALUES (${sha}, ${randomUUID()}, ${bytes}, 0) ON CONFLICT (sha256) DO NOTHING`);
  }

  /** Called inside the row-insert transaction. A very late writer must never attach
   * bytes that have already been collected. Lock hashes in a consistent order. */
  async confirmStagedBlobs(staged: ReadonlyMap<string, string>): Promise<void> {
    if (!staged.size) return;
    const keys = sql.join([...staged.keys()].map((sha) => sql`${sha}`), sql`, `);
    const lock = this.dialect === 'postgres' ? sql` FOR UPDATE` : sql``;
    const rows = await this.query.all<{ sha256: string; generation: string }>(sql`
      SELECT sha256, generation FROM asset_blob_candidates WHERE sha256 IN (${keys}) ORDER BY sha256${lock}`);
    if (rows.length !== staged.size || rows.some((row) => staged.get(row.sha256) !== row.generation)) {
      throw new Error('Asset staging expired; retry the operation.');
    }
    // Only the last successful writer can retire the generation. A failed transaction
    // rolls its decrement back, leaving a durable candidate for the grace-period sweep.
    await this.query.run(sql`UPDATE asset_blob_candidates SET writers = writers - 1 WHERE sha256 IN (${keys})`);
    await this.query.run(sql`DELETE FROM asset_blob_candidates WHERE writers = 0 AND sha256 IN (${keys})`);
  }

  async lockSourceAssets(artifactId: string): Promise<{ id: string; sha256: string }[]> {
    const lock = this.dialect === 'postgres' ? sql` FOR SHARE` : sql``;
    return this.query.all(sql`SELECT id, sha256 FROM artifact_assets WHERE artifact_id = ${artifactId} ORDER BY id${lock}`);
  }

  async orphanInventory(cutoff: number): Promise<{ count: number; bytes: number }> {
    const row = await this.query.get<Record<string, unknown>>(sql`
      SELECT COUNT(*) AS count, COALESCE(SUM(bytes), 0) AS bytes FROM asset_blob_candidates c
      WHERE touched_at <= ${cutoff} AND NOT EXISTS (SELECT 1 FROM artifact_assets a WHERE a.sha256 = c.sha256)`);
    return { count: num(row?.count), bytes: num(row?.bytes) };
  }

  async orphanBatch(cutoff: number, limit: number): Promise<string[]> {
    const rows = await this.query.all<{ sha256: string }>(sql`
      SELECT sha256 FROM asset_blob_candidates c WHERE touched_at <= ${cutoff}
        AND NOT EXISTS (SELECT 1 FROM artifact_assets a WHERE a.sha256 = c.sha256)
      ORDER BY touched_at, sha256 LIMIT ${limit}`);
    return rows.map((row) => row.sha256);
  }

  /** Exclude concurrent staging upserts. Check references only after locking the candidate. */
  async claimOrphan(sha: string, cutoff: number): Promise<boolean> {
    const lock = this.dialect === 'postgres' ? sql` FOR UPDATE` : sql``;
    const row = await this.query.get(sql`SELECT generation FROM asset_blob_candidates
      WHERE sha256 = ${sha} AND touched_at <= ${cutoff}${lock}`);
    if (!row || (await this.countAssetsBySha(sha)) !== 0) return false;
    await this.query.run(sql`DELETE FROM asset_blob_candidates WHERE sha256 = ${sha}`);
    return true;
  }

  async insertAsset(asset: ArtifactAsset): Promise<void> {
    await this.query.run(sql`INSERT INTO artifact_assets (id, artifact_id, sha256, mime, bytes, filename, scan_state, created_by, created_at)
      VALUES (${asset.id}, ${asset.artifactId}, ${asset.sha256}, ${asset.mime}, ${asset.bytes}, ${asset.filename}, ${asset.scanState}, ${asset.createdBy}, ${asset.createdAt})`);
  }

  async findAssetById(id: string): Promise<ArtifactAsset | undefined> {
    const row = await this.query.get<Record<string, unknown>>(sql`SELECT * FROM artifact_assets WHERE id = ${id}`);
    return row ? Repo.mapAsset(row) : undefined;
  }

  async findAssetBySha(artifactId: string, sha256: string): Promise<ArtifactAsset | undefined> {
    const row = await this.query.get<Record<string, unknown>>(
      sql`SELECT * FROM artifact_assets WHERE artifact_id = ${artifactId} AND sha256 = ${sha256}`,
    );
    return row ? Repo.mapAsset(row) : undefined;
  }

  async listAssets(artifactId: string): Promise<ArtifactAsset[]> {
    const rows = await this.query.all<Record<string, unknown>>(
      sql`SELECT * FROM artifact_assets WHERE artifact_id = ${artifactId} ORDER BY created_at ASC`,
    );
    return rows.map(Repo.mapAsset);
  }

  async setAssetScanState(id: string, state: ArtifactAsset['scanState']): Promise<void> {
    await this.query.run(sql`UPDATE artifact_assets SET scan_state = ${state} WHERE id = ${id}`);
  }

  async deleteAsset(id: string): Promise<void> {
    await this.query.run(sql`DELETE FROM artifact_assets WHERE id = ${id}`);
  }

  /** Assets blocking external sharing (CM-7): anything that is not `clean`. */
  async countNonCleanAssets(artifactId: string): Promise<number> {
    const row = await this.query.get<Record<string, unknown>>(
      sql`SELECT COUNT(*) AS count FROM artifact_assets WHERE artifact_id = ${artifactId} AND scan_state <> 'clean'`,
    );
    return row ? num(row.count) : 0;
  }

  async countAssetsBySha(sha256: string): Promise<number> {
    const row = await this.query.get<Record<string, unknown>>(
      sql`SELECT COUNT(*) AS count FROM artifact_assets WHERE sha256 = ${sha256}`,
    );
    return row ? num(row.count) : 0;
  }

  /** Bytes uploaded by one user, for the optional per-user quota (CM-8). */
  async userAssetBytes(userId: string): Promise<number> {
    const row = await this.query.get<Record<string, unknown>>(
      sql`SELECT COALESCE(SUM(bytes), 0) AS bytes FROM artifact_assets WHERE created_by = ${userId}`,
    );
    return row ? num(row.bytes) : 0;
  }

  /** Operator storage metrics (WEB-7): total assets/bytes plus the largest uploaders. */
  async assetUsageSummary(): Promise<{
    total_assets: number;
    total_bytes: number;
    non_clean: number;
    by_user: { user_id: string | null; email: string | null; assets: number; bytes: number }[];
  }> {
    const totals = await this.query.get<Record<string, unknown>>(
      sql`SELECT COUNT(*) AS total_assets, COALESCE(SUM(bytes), 0) AS total_bytes,
        COALESCE(SUM(CASE WHEN scan_state <> 'clean' THEN 1 ELSE 0 END), 0) AS non_clean
        FROM artifact_assets`,
    );
    const rows = await this.query.all<Record<string, unknown>>(
      sql`SELECT a.created_by AS user_id, u.email AS email, COUNT(*) AS assets, COALESCE(SUM(a.bytes), 0) AS bytes
        FROM artifact_assets a LEFT JOIN users u ON u.id = a.created_by
        GROUP BY a.created_by, u.email ORDER BY bytes DESC LIMIT 10`,
    );
    return {
      total_assets: totals ? num(totals.total_assets) : 0,
      total_bytes: totals ? num(totals.total_bytes) : 0,
      non_clean: totals ? num(totals.non_clean) : 0,
      by_user: rows.map((row) => ({
        user_id: strOrNull(row.user_id),
        email: strOrNull(row.email),
        assets: num(row.assets),
        bytes: num(row.bytes),
      })),
    };
  }

  /* --------------------------- collab state ---------------------------- */

  async getCollabState(artifactId: string): Promise<Uint8Array | undefined> {
    return (await this.loadCollabState(artifactId))?.blob;
  }

  async loadCollabState(artifactId: string) {
    const row = await this.query.get<Record<string, unknown>>(
      sql`SELECT yjs_state_blob, base_version, live_content IS NOT NULL AS live FROM collab_state WHERE artifact_id = ${artifactId}`,
    );
    const value = row?.yjs_state_blob;
    const blob = typeof value === 'string' ? Buffer.from(value, 'base64') : value;
    if (!row || !(blob instanceof Uint8Array)) return undefined;
    return { blob, baseVersion: numOrNull(row.base_version), live: Boolean(row.live) };
  }

  async collabPreview(artifactId: string, version: number): Promise<string | null> {
    const row = await this.query.get<Record<string, unknown>>(sql`SELECT live_content FROM collab_state
      WHERE artifact_id = ${artifactId} AND base_version = ${version}`);
    return strOrNull(row?.live_content);
  }

  async upsertCollabState(artifactId: string, blob: Uint8Array, ts: number, baseVersion: number, live: string | null): Promise<void> {
    const buffer = Buffer.from(blob);
    await this.query.run(sql`INSERT INTO collab_state (artifact_id, yjs_state_blob, updated_at, base_version, live_content)
      VALUES (${artifactId}, ${buffer}, ${ts}, ${baseVersion}, ${live})
      ON CONFLICT (artifact_id) DO UPDATE SET yjs_state_blob = excluded.yjs_state_blob,
        updated_at = excluded.updated_at, base_version = excluded.base_version, live_content = excluded.live_content
      WHERE collab_state.base_version IS NULL OR collab_state.base_version <= excluded.base_version`);
  }

  async deleteCollabState(artifactId: string): Promise<void> {
    await this.query.run(sql`DELETE FROM collab_state WHERE artifact_id = ${artifactId}`);
  }

  /** Artifact ids filed directly in a folder (folder ACL propagation, AC-7). */
  async listArtifactIdsInFolder(folderId: string): Promise<string[]> {
    const rows = await this.query.all<Record<string, unknown>>(
      sql`SELECT id FROM artifacts WHERE folder_id = ${folderId} AND deleted_at IS NULL`,
    );
    return rows.map((row) => String(row.id));
  }

  /* ------------------------------ storage ------------------------------ */

  private static mapStorage(row: Record<string, unknown>): StorageRecord {
    return {
      artifactId: String(row.artifact_id),
      namespace: String(row.namespace) as StorageNamespace,
      ownerId: String(row.owner_id),
      key: String(row.key),
      valueJson: String(row.value_json),
      byteSize: num(row.byte_size),
      updatedAt: num(row.updated_at),
    };
  }

  async readStorage(
    artifactId: string,
    namespace: StorageNamespace,
    ownerId: string,
    key: string,
  ): Promise<StorageRecord | undefined> {
    const row = await this.query.get<Record<string, unknown>>(
      sql`SELECT * FROM artifact_storage WHERE artifact_id = ${artifactId} AND namespace = ${namespace} AND owner_id = ${ownerId} AND key = ${key}`,
    );
    return row ? Repo.mapStorage(row) : undefined;
  }

  async listStorage(
    artifactId: string,
    namespace: StorageNamespace,
    ownerId: string,
    options: { prefix?: string | undefined; limit?: number } = {},
  ): Promise<StorageRecord[]> {
    const limit = Math.min(Math.max(options.limit ?? 100, 1), 1000);
    const prefix = options.prefix ?? '';
    const rows = await this.query.all<Record<string, unknown>>(
      sql`SELECT * FROM artifact_storage
        WHERE artifact_id = ${artifactId} AND namespace = ${namespace} AND owner_id = ${ownerId}
          AND key LIKE ${`${prefix}%`}
        ORDER BY key ASC LIMIT ${limit}`,
    );
    return rows.map(Repo.mapStorage);
  }

  async storageUsage(
    artifactId: string,
    namespace: StorageNamespace,
    ownerId: string,
  ): Promise<{ keys: number; bytes: number }> {
    const row = await this.query.get<Record<string, unknown>>(
      sql`SELECT COUNT(*) AS keys, COALESCE(SUM(byte_size), 0) AS bytes FROM artifact_storage
        WHERE artifact_id = ${artifactId} AND namespace = ${namespace} AND owner_id = ${ownerId}`,
    );
    return { keys: row ? num(row.keys) : 0, bytes: row ? num(row.bytes) : 0 };
  }

  /**
   * Upsert one record with ST-5 optimistic concurrency and ST-2 quota checks inside a
   * transaction so concurrent writers cannot blow past the namespace cap.
   */
  async writeStorage(
    record: StorageRecord,
    options: { ifUpdatedAt?: number | null; maxKeys: number; maxBytes: number },
  ): Promise<
    | { ok: true; record: StorageRecord; created: boolean }
    | { ok: false; reason: 'conflict'; current: StorageRecord | undefined }
    | { ok: false; reason: 'limit_keys' | 'limit_bytes'; usage: { keys: number; bytes: number }; limit: number }
  > {
    return this.transaction(async (tx) => {
      if (this.dialect === 'postgres') {
        // Lock the parent artifact row to serialize per-artifact quota & CAS checks under READ COMMITTED.
        await tx.query.get(sql`SELECT id FROM artifacts WHERE id = ${record.artifactId} FOR UPDATE`);
      }
      const existing = await tx.readStorage(record.artifactId, record.namespace, record.ownerId, record.key);
      if (options.ifUpdatedAt !== undefined && options.ifUpdatedAt !== null) {
        if (!existing || existing.updatedAt !== options.ifUpdatedAt) {
          return { ok: false as const, reason: 'conflict' as const, current: existing };
        }
      }
      const usage = await tx.storageUsage(record.artifactId, record.namespace, record.ownerId);
      const nextBytes = usage.bytes - (existing?.byteSize ?? 0) + record.byteSize;
      if (!existing && usage.keys + 1 > options.maxKeys) {
        return {
          ok: false as const,
          reason: 'limit_keys' as const,
          usage,
          limit: options.maxKeys,
        };
      }
      if (nextBytes > options.maxBytes) {
        return {
          ok: false as const,
          reason: 'limit_bytes' as const,
          usage: { keys: usage.keys, bytes: nextBytes },
          limit: options.maxBytes,
        };
      }
      await tx.query.run(sql`INSERT INTO artifact_storage (artifact_id, namespace, owner_id, key, value_json, byte_size, updated_at)
        VALUES (${record.artifactId}, ${record.namespace}, ${record.ownerId}, ${record.key}, ${record.valueJson}, ${record.byteSize}, ${record.updatedAt})
        ON CONFLICT (artifact_id, namespace, owner_id, key) DO UPDATE SET
          value_json = ${record.valueJson},
          byte_size = ${record.byteSize},
          updated_at = ${record.updatedAt}`);
      return { ok: true as const, record, created: !existing };
    });
  }

  async deleteStorage(
    artifactId: string,
    namespace: StorageNamespace,
    ownerId: string,
    key: string,
  ): Promise<boolean> {
    const { changes } = await this.query.run(
      sql`DELETE FROM artifact_storage WHERE artifact_id = ${artifactId} AND namespace = ${namespace} AND owner_id = ${ownerId} AND key = ${key}`,
    );
    return changes > 0;
  }

  async clearStorage(artifactId: string, namespace: StorageNamespace, ownerId: string): Promise<number> {
    const { changes } = await this.query.run(
      sql`DELETE FROM artifact_storage WHERE artifact_id = ${artifactId} AND namespace = ${namespace} AND owner_id = ${ownerId}`,
    );
    return changes;
  }

  /* ------------------------------ groups ------------------------------- */

  async insertGroup(group: Group): Promise<void> {
    await this.query.run(sql`INSERT INTO groups (id, name, external_id, source, created_at, updated_at)
      VALUES (${group.id}, ${group.name}, ${group.externalId}, ${group.source}, ${group.createdAt}, ${group.updatedAt})`);
  }

  async findGroupById(id: string): Promise<Group | undefined> {
    const row = await this.query.get<Record<string, unknown>>(sql`SELECT * FROM groups WHERE id = ${id}`);
    return row ? mapGroup(row) : undefined;
  }

  async findGroupsByIds(ids: string[]): Promise<Group[]> {
    const unique = [...new Set(ids)];
    if (unique.length === 0) return [];
    const idList = sql.join(
      unique.map((id) => sql`${id}`),
      sql`, `,
    );
    const rows = await this.query.all<Record<string, unknown>>(
      sql`SELECT * FROM groups WHERE id IN (${idList})`,
    );
    return rows.map(mapGroup);
  }

  async findGroupByName(name: string): Promise<Group | undefined> {
    const row = await this.query.get<Record<string, unknown>>(
      sql`SELECT * FROM groups WHERE lower(name) = ${name.trim().toLowerCase()}`,
    );
    return row ? mapGroup(row) : undefined;
  }

  /** Batched case-insensitive group name lookup (empty/duplicate names are deduplicated). */
  async findGroupsByNames(names: string[]): Promise<Group[]> {
    const normalized = [...new Set(names.map((name) => name.trim().toLowerCase()))];
    if (normalized.length === 0) return [];
    const nameList = sql.join(
      normalized.map((name) => sql`${name}`),
      sql`, `,
    );
    const rows = await this.query.all<Record<string, unknown>>(
      sql`SELECT * FROM groups WHERE lower(name) IN (${nameList}) ORDER BY name ASC`,
    );
    return rows.map(mapGroup);
  }

  async findGroupByExternalId(externalId: string): Promise<Group | undefined> {
    const row = await this.query.get<Record<string, unknown>>(
      sql`SELECT * FROM groups WHERE external_id = ${externalId}`,
    );
    return row ? mapGroup(row) : undefined;
  }

  async listGroups(): Promise<Group[]> {
    const rows = await this.query.all<Record<string, unknown>>(sql`SELECT * FROM groups ORDER BY name ASC`);
    return rows.map(mapGroup);
  }

  async renameGroup(id: string, name: string, now: number): Promise<void> {
    await this.query.run(sql`UPDATE groups SET name = ${name}, updated_at = ${now} WHERE id = ${id}`);
  }

  async renameGroupExternalId(id: string, externalId: string | null, now: number): Promise<void> {
    await this.query.run(sql`UPDATE groups SET external_id = ${externalId}, updated_at = ${now} WHERE id = ${id}`);
  }

  async deleteGroup(id: string): Promise<boolean> {
    const { changes } = await this.query.run(sql`DELETE FROM groups WHERE id = ${id}`);
    return changes > 0;
  }

  /** `true` when the membership row was inserted; `false` when the user was already in the group. */
  async addGroupMember(member: GroupMember): Promise<boolean> {
    const { changes } = await this.query.run(
      sql`INSERT INTO group_members (group_id, user_id, added_at)
        VALUES (${member.groupId}, ${member.userId}, ${member.addedAt})
        ON CONFLICT (group_id, user_id) DO NOTHING`,
    );
    return changes > 0;
  }

  async findGroupMember(groupId: string, userId: string): Promise<GroupMember | undefined> {
    const row = await this.query.get<Record<string, unknown>>(
      sql`SELECT * FROM group_members WHERE group_id = ${groupId} AND user_id = ${userId}`,
    );
    return row ? mapGroupMember(row) : undefined;
  }

  async removeGroupMember(groupId: string, userId: string): Promise<boolean> {
    const { changes } = await this.query.run(
      sql`DELETE FROM group_members WHERE group_id = ${groupId} AND user_id = ${userId}`,
    );
    return changes > 0;
  }

  async listGroupMembers(groupId: string): Promise<GroupMember[]> {
    const rows = await this.query.all<Record<string, unknown>>(
      sql`SELECT * FROM group_members WHERE group_id = ${groupId} ORDER BY added_at ASC`,
    );
    return rows.map(mapGroupMember);
  }

  /** Members of several groups in one query (member counts and email fanout). */
  async listGroupMembersForGroups(groupIds: string[]): Promise<GroupMember[]> {
    const unique = [...new Set(groupIds)];
    if (unique.length === 0) return [];
    const idList = sql.join(
      unique.map((id) => sql`${id}`),
      sql`, `,
    );
    const rows = await this.query.all<Record<string, unknown>>(
      sql`SELECT * FROM group_members WHERE group_id IN (${idList}) ORDER BY group_id ASC, added_at ASC`,
    );
    return rows.map(mapGroupMember);
  }

  /** Groups a user belongs to (drives group grant resolution). */
  async listGroupsForUser(userId: string): Promise<Group[]> {
    const rows = await this.query.all<Record<string, unknown>>(
      sql`SELECT g.* FROM groups g JOIN group_members m ON m.group_id = g.id WHERE m.user_id = ${userId} ORDER BY g.name ASC`,
    );
    return rows.map(mapGroup);
  }

  /** Remove a user from every group (offboarding / SCIM deactivation). */
  async removeAllGroupMemberships(userId: string): Promise<number> {
    const { changes } = await this.query.run(sql`DELETE FROM group_members WHERE user_id = ${userId}`);
    return changes;
  }

  /** Active artifact + folder grants held by one group principal. */
  async listActiveGroupGrants(groupId: string, now: number): Promise<Grant[]> {
    const rows = await this.query.all<Record<string, unknown>>(
      sql`SELECT * FROM grants WHERE principal_kind = 'group' AND principal = ${groupId}
        AND status = 'active' AND (expires_at IS NULL OR expires_at > ${now})`,
    );
    return rows.map(mapGrant);
  }

  async listActiveGroupFolderGrants(groupId: string, now: number): Promise<FolderGrant[]> {
    const rows = await this.query.all<Record<string, unknown>>(
      sql`SELECT * FROM folder_grants WHERE principal_kind = 'group' AND principal = ${groupId}
        AND status = 'active' AND (expires_at IS NULL OR expires_at > ${now})`,
    );
    return rows.map(mapFolderGrant);
  }

  /* --------------------------- SCIM credentials --------------------------- */

  async insertScimToken(token: ScimToken): Promise<void> {
    await this.query.run(sql`INSERT INTO scim_tokens (id, name, prefix, token_hash, created_by, created_at, last_used_at, revoked_at)
      VALUES (${token.id}, ${token.name}, ${token.prefix}, ${token.tokenHash}, ${token.createdBy}, ${token.createdAt}, ${token.lastUsedAt}, ${token.revokedAt})`);
  }

  async findScimTokenByHash(tokenHash: string): Promise<ScimToken | undefined> {
    const row = await this.query.get<Record<string, unknown>>(
      sql`SELECT * FROM scim_tokens WHERE token_hash = ${tokenHash}`,
    );
    return row ? mapScimToken(row) : undefined;
  }

  /** Live SCIM bearer tokens only (AC-7): revoked credentials never reappear in the operator list. */
  async listScimTokens(): Promise<ScimToken[]> {
    const rows = await this.query.all<Record<string, unknown>>(
      sql`SELECT * FROM scim_tokens WHERE revoked_at IS NULL ORDER BY created_at DESC`,
    );
    return rows.map(mapScimToken);
  }

  async touchScimToken(id: string, ts: number): Promise<void> {
    await this.query.run(sql`UPDATE scim_tokens SET last_used_at = ${ts} WHERE id = ${id}`);
  }

  async revokeScimToken(id: string, ts: number): Promise<boolean> {
    const { changes } = await this.query.run(
      sql`UPDATE scim_tokens SET revoked_at = ${ts} WHERE id = ${id} AND revoked_at IS NULL`,
    );
    return changes > 0;
  }

  /* ---------------------------- connectors ----------------------------- */

  async insertConnector(connector: Connector): Promise<void> {
    await this.query.run(sql`INSERT INTO connectors (id, name, url, auth_kind, auth_secret_ref, allowed_tools_json, enabled, created_at, updated_at)
      VALUES (${connector.id}, ${connector.name}, ${connector.url}, ${connector.authKind}, ${connector.authSecretRef}, ${JSON.stringify(connector.allowedTools)}, ${connector.enabled}, ${connector.createdAt}, ${connector.updatedAt})`);
  }

  async findConnectorById(id: string): Promise<Connector | undefined> {
    const row = await this.query.get<Record<string, unknown>>(sql`SELECT * FROM connectors WHERE id = ${id}`);
    return row ? mapConnector(row) : undefined;
  }

  async findConnectorByName(name: string): Promise<Connector | undefined> {
    const row = await this.query.get<Record<string, unknown>>(sql`SELECT * FROM connectors WHERE name = ${name}`);
    return row ? mapConnector(row) : undefined;
  }

  async listConnectors(): Promise<Connector[]> {
    const rows = await this.query.all<Record<string, unknown>>(sql`SELECT * FROM connectors ORDER BY name ASC`);
    return rows.map(mapConnector);
  }

  async updateConnector(
    id: string,
    patch: Partial<Pick<Connector, 'url' | 'authKind' | 'authSecretRef' | 'allowedTools' | 'enabled'>>,
    now: number,
  ): Promise<Connector | undefined> {
    const current = await this.findConnectorById(id);
    if (!current) return undefined;
    const next: Connector = {
      ...current,
      url: patch.url ?? current.url,
      authKind: patch.authKind ?? current.authKind,
      authSecretRef: patch.authSecretRef !== undefined ? patch.authSecretRef : current.authSecretRef,
      allowedTools: patch.allowedTools ?? current.allowedTools,
      enabled: patch.enabled ?? current.enabled,
      updatedAt: now,
    };
    await this.query.run(sql`UPDATE connectors SET url = ${next.url}, auth_kind = ${next.authKind},
      auth_secret_ref = ${next.authSecretRef}, allowed_tools_json = ${JSON.stringify(next.allowedTools)},
      enabled = ${next.enabled}, updated_at = ${now} WHERE id = ${id}`);
    return next;
  }

  async deleteConnector(id: string): Promise<boolean> {
    const { changes } = await this.query.run(sql`DELETE FROM connectors WHERE id = ${id}`);
    return changes > 0;
  }

  /** Replace the declared view-time connector tools on an artifact (RT-7). */
  async setArtifactConnectorTools(id: string, tools: string[], updatedAt: number): Promise<void> {
    await this.query.run(
      sql`UPDATE artifacts SET connector_tools_json = ${JSON.stringify(tools)}, updated_at = ${updatedAt} WHERE id = ${id}`,
    );
  }

  /* ---------------------------- AI budget ------------------------------ */

  async getAiUsage(userId: string, dayUtc: string): Promise<number> {
    const row = await this.query.get<Record<string, unknown>>(
      sql`SELECT tokens_used FROM ai_usage_daily WHERE user_id = ${userId} AND day_utc = ${dayUtc}`,
    );
    return row ? num(row.tokens_used) : 0;
  }

  /**
   * Atomically reserve `tokens` against `(user_id, dayUtc)` with a hard daily cap.
   *
   * Reserving before the upstream call makes the budget a real ceiling: two concurrent
   * viewer requests can never both slip under the limit (RT-6). The caller refunds the
   * unused part once the upstream reports actual usage.
   */
  async reserveAiTokens(
    userId: string,
    dayUtc: string,
    tokens: number,
    limit: number,
    now = Date.now(),
  ): Promise<{ ok: boolean; used: number; remaining: number }> {
    return this.transaction(async (tx) => {
      await tx.query.run(
        sql`INSERT INTO ai_usage_daily (user_id, day_utc, tokens_used, updated_at)
          VALUES (${userId}, ${dayUtc}, 0, ${now}) ON CONFLICT (user_id, day_utc) DO NOTHING`,
      );
      const { changes } = await tx.query.run(
        sql`UPDATE ai_usage_daily SET tokens_used = tokens_used + ${tokens}, updated_at = ${now}
          WHERE user_id = ${userId} AND day_utc = ${dayUtc} AND tokens_used + ${tokens} <= ${limit}`,
      );
      const used = await tx.getAiUsage(userId, dayUtc);
      return { ok: changes > 0, used, remaining: Math.max(0, limit - used) };
    });
  }

  /** Add (or refund, with a negative delta) already-metered tokens. */
  async addAiTokens(userId: string, dayUtc: string, delta: number, now = Date.now()): Promise<number> {
    // SQLite's scalar MAX(a,b) is Postgres' GREATEST(a,b).
    const clamped = this.dialect === 'postgres'
      ? sql`GREATEST(0, tokens_used + ${delta})`
      : sql`MAX(0, tokens_used + ${delta})`;
    const { changes } = await this.query.run(
      sql`UPDATE ai_usage_daily SET tokens_used = ${clamped}, updated_at = ${now}
        WHERE user_id = ${userId} AND day_utc = ${dayUtc}`,
    );
    if (changes === 0) return 0;
    return this.getAiUsage(userId, dayUtc);
  }

  /* ------------------------------ settings ----------------------------- */

  async getSetting(key: string): Promise<SettingRow | undefined> {
    const row = await this.query.get<Record<string, unknown>>(sql`SELECT * FROM settings WHERE key = ${key}`);
    if (!row) return undefined;
    return {
      key: String(row.key),
      value: parseJson<unknown>(row.value_json, null),
      updatedBy: strOrNull(row.updated_by),
      updatedAt: num(row.updated_at),
    };
  }

  async setSetting(key: string, value: unknown, updatedBy: string | null, ts: number): Promise<void> {
    await this.query.run(sql`INSERT INTO settings (key, value_json, updated_by, updated_at)
      VALUES (${key}, ${JSON.stringify(value)}, ${updatedBy}, ${ts})
      ON CONFLICT (key) DO UPDATE SET value_json = ${JSON.stringify(value)}, updated_by = ${updatedBy}, updated_at = ${ts}`);
  }

  async listSettings(): Promise<SettingRow[]> {
    const rows = await this.query.all<Record<string, unknown>>(sql`SELECT * FROM settings ORDER BY key ASC`);
    return rows.map((row) => ({
      key: String(row.key),
      value: parseJson<unknown>(row.value_json, null),
      updatedBy: strOrNull(row.updated_by),
      updatedAt: num(row.updated_at),
    }));
  }

  /* ------------------ connected always-on agents ----------------------- */

  private static mapConnectedAgent(row: Record<string, unknown>): ConnectedAgent {
    return {
      userId: String(row.user_id),
      handleLower: String(row.handle_lower),
      handle: String(row.handle),
      runner: String(row.runner),
      description: strOrNull(row.description),
      catchAll: bool(row.catch_all),
      tokenId: strOrNull(row.token_id),
      tokenName: strOrNull(row.token_name),
      instanceId: strOrNull(row.instance_id),
      // Presence metadata (migration 0038); rows predating it always read with the column defaults.
      model: strOrNull(row.model),
      host: strOrNull(row.host),
      activeRuns: row.active_runs === null || row.active_runs === undefined ? 0 : num(row.active_runs),
      daemonVersion: strOrNull(row.daemon_version),
      firstSeenAt: num(row.first_seen_at),
      lastSeenAt: num(row.last_seen_at),
    };
  }

  /* ------------------------- agent run summaries ------------------------- */

  private static mapAgentRun(row: Record<string, unknown>): AgentRun {
    return {
      id: String(row.id),
      artifactId: String(row.artifact_id),
      commentId: String(row.comment_id),
      handle: String(row.handle),
      // Fail closed: a status this build does not recognize must read as a failure, never as success.
      status: row.status === 'done' ? 'done' : row.status === 'cancelled' ? 'cancelled' : 'error',
      startedAt: num(row.started_at),
      endedAt: num(row.ended_at),
      durationMs: num(row.duration_ms),
      stepCount: num(row.step_count),
      error: strOrNull(row.error),
      // Run telemetry (migration 0038): model and token counts are metadata, never a transcript.
      model: strOrNull(row.model),
      inputTokens: numOrNull(row.input_tokens),
      outputTokens: numOrNull(row.output_tokens),
      cacheReadTokens: numOrNull(row.cache_read_tokens),
    };
  }

  /** Keep only the latest run per (comment, handle); the live step feed is never stored. */
  async upsertAgentRun(run: AgentRun): Promise<void> {
    await this.query.run(
      sql`INSERT INTO agent_runs (id, artifact_id, comment_id, handle, status, started_at, ended_at, duration_ms, step_count, error, model, input_tokens, output_tokens, cache_read_tokens)
        VALUES (${run.id}, ${run.artifactId}, ${run.commentId}, ${run.handle}, ${run.status}, ${run.startedAt}, ${run.endedAt}, ${run.durationMs}, ${run.stepCount}, ${run.error}, ${run.model ?? null}, ${run.inputTokens ?? null}, ${run.outputTokens ?? null}, ${run.cacheReadTokens ?? null})
        ON CONFLICT (comment_id, handle) DO UPDATE SET
          artifact_id = ${run.artifactId},
          status = ${run.status},
          started_at = ${run.startedAt},
          ended_at = ${run.endedAt},
          duration_ms = ${run.durationMs},
          step_count = ${run.stepCount},
          error = ${run.error},
          model = ${run.model ?? null},
          input_tokens = ${run.inputTokens ?? null},
          output_tokens = ${run.outputTokens ?? null},
          cache_read_tokens = ${run.cacheReadTokens ?? null}`,
    );
  }

  async listAgentRuns(commentIds: string[]): Promise<AgentRun[]> {
    if (commentIds.length === 0) return [];
    const rows = await this.query.all<Record<string, unknown>>(
      sql`SELECT * FROM agent_runs WHERE comment_id IN (${sql.join(commentIds.map((id) => sql`${id}`), sql`, `)}) ORDER BY ended_at DESC`,
    );
    return rows.map(Repo.mapAgentRun);
  }

  async findConnectedAgent(
    userId: string,
    handleLower: string,
    options: { forUpdate?: boolean } = {},
  ): Promise<ConnectedAgent | undefined> {
    const lockClause = this.dialect === 'postgres' && options.forUpdate ? sql` FOR UPDATE` : sql``;
    const row = await this.query.get<Record<string, unknown>>(
      sql`SELECT * FROM connected_agents WHERE user_id = ${userId} AND handle_lower = ${handleLower}${lockClause}`,
    );
    return row ? Repo.mapConnectedAgent(row) : undefined;
  }

  async upsertConnectedAgent(
    agent: ConnectedAgent,
    lease?: { onlineCutoff: number; instanceId: string },
  ): Promise<boolean> {
    const whereClause = lease
      ? sql` WHERE connected_agents.last_seen_at < ${lease.onlineCutoff} OR connected_agents.instance_id IS NULL OR connected_agents.instance_id = '' OR connected_agents.instance_id = ${lease.instanceId}`
      : sql``;
    const { changes } = await this.query.run(
      sql`INSERT INTO connected_agents (user_id, handle_lower, handle, runner, description, catch_all, token_id, token_name, instance_id, first_seen_at, last_seen_at, model, host, active_runs, daemon_version)
        VALUES (${agent.userId}, ${agent.handleLower}, ${agent.handle}, ${agent.runner}, ${agent.description}, ${agent.catchAll}, ${agent.tokenId}, ${agent.tokenName}, ${agent.instanceId}, ${agent.firstSeenAt}, ${agent.lastSeenAt}, ${agent.model ?? null}, ${agent.host ?? null}, ${agent.activeRuns ?? 0}, ${agent.daemonVersion ?? null})
        ON CONFLICT (user_id, handle_lower) DO UPDATE SET
          handle = ${agent.handle},
          runner = ${agent.runner},
          description = ${agent.description},
          catch_all = ${agent.catchAll},
          token_id = ${agent.tokenId},
          token_name = ${agent.tokenName},
          instance_id = ${agent.instanceId},
          first_seen_at = ${agent.firstSeenAt},
          last_seen_at = ${agent.lastSeenAt},
          model = ${agent.model ?? null},
          host = ${agent.host ?? null},
          active_runs = ${agent.activeRuns ?? 0},
          daemon_version = ${agent.daemonVersion ?? null}${whereClause}`,
    );
    return changes > 0;
  }

  async deleteConnectedAgent(
    userId: string,
    handleLower: string,
    instanceId?: string | null,
  ): Promise<boolean> {
    const { changes } = instanceId
      ? await this.query.run(
          sql`DELETE FROM connected_agents
            WHERE user_id = ${userId}
              AND handle_lower = ${handleLower}
              AND (instance_id IS NULL OR instance_id = '' OR instance_id = ${instanceId})`,
        )
      : await this.query.run(
          sql`DELETE FROM connected_agents
            WHERE user_id = ${userId}
              AND handle_lower = ${handleLower}`,
        );
    return changes > 0;
  }

  async listConnectedAgentsForUser(userId: string): Promise<ConnectedAgent[]> {
    const rows = await this.query.all<Record<string, unknown>>(
      sql`SELECT * FROM connected_agents WHERE user_id = ${userId} ORDER BY last_seen_at DESC`,
    );
    return rows.map(Repo.mapConnectedAgent);
  }

  /** Every user's registration for any of `handlesLower` (used to fan inbox events out to mentioned agents' owners). */
  async listConnectedAgentsByHandles(handlesLower: string[]): Promise<ConnectedAgent[]> {
    const unique = [...new Set(handlesLower.map((handle) => handle.trim().toLowerCase()).filter(Boolean))];
    if (unique.length === 0) return [];
    const rows = await this.query.all<Record<string, unknown>>(
      sql`SELECT * FROM connected_agents WHERE handle_lower IN (${sql.join(unique.map((handle) => sql`${handle}`), sql`, `)}) ORDER BY last_seen_at DESC`,
    );
    return rows.map(Repo.mapConnectedAgent);
  }

  async pruneConnectedAgents(cutoffMs: number): Promise<number> {
    const { changes } = await this.query.run(
      sql`DELETE FROM connected_agents WHERE last_seen_at < ${cutoffMs}`,
    );
    return changes;
  }

  /* ----------------- automated inspection summaries (0044) ----------------- */

  private async withInspectionTransaction<T>(fn: (tx: Repo) => Promise<T>): Promise<T> {
    if (this.dbHandle) return this.transaction(fn);
    return fn(this);
  }

  private static inspectionViewportKey(summary: InspectSummary): string {
    return `${summary.viewport_kind}:${summary.viewport_width}x${summary.viewport_height}:${summary.theme}:${summary.slide ?? ''}`;
  }

  private static parsePublishedInspectionSummary(input: InspectionSummaryInput): {
    summary: InspectSummary;
    viewportKey: string;
    expiresAt: number;
  } {
    const parsed = inspectSummarySchema.safeParse(input.summary);
    if (!parsed.success) {
      throw new Error(`Invalid inspection summary: ${parsed.error.issues[0]?.message ?? 'malformed summary'}.`);
    }
    const summary = parsed.data;
    if (!(INSPECTION_TRIGGERS as readonly string[]).includes(input.trigger)) {
      throw new Error(`Unsupported inspection trigger "${String(input.trigger)}".`);
    }
    if (summary.source_kind !== 'artifact') {
      throw new Error('Only published artifact inspection summaries may be persisted.');
    }
    if (
      summary.proposal_id !== undefined ||
      summary.proposal_side !== undefined ||
      summary.base_version !== undefined
    ) {
      throw new Error('Published inspection summaries cannot carry proposal provenance.');
    }
    if (summary.compare_version !== undefined || summary.comparison !== undefined) {
      throw new Error('Comparison inspections are never persisted as automated summaries.');
    }
    if (summary.step_count !== 0) {
      throw new Error('Interactive inspection steps are never persisted as automated summaries.');
    }
    if (summary.artifact === undefined) {
      throw new Error('Published inspection summaries require an artifact slug.');
    }
    if (summary.version !== input.version) {
      throw new Error(`Inspection summary version ${String(summary.version)} does not match ${input.version}.`);
    }
    if (summary.content_sha256 !== input.contentSha256) {
      throw new Error('Inspection summary content_sha256 does not match the exact version hash.');
    }
    if (!Number.isSafeInteger(input.recordedAt) || input.recordedAt < 0) {
      throw new RangeError(`Inspection recordedAt must be a non-negative epoch-ms timestamp, received ${String(input.recordedAt)}.`);
    }
    const expiresAt = input.expiresAt ?? input.recordedAt + INSPECTION_SUMMARY_TTL_MS;
    if (!Number.isSafeInteger(expiresAt) || expiresAt <= input.recordedAt) {
      throw new RangeError(
        `Inspection expiresAt=${String(expiresAt)} must be after recordedAt=${input.recordedAt}.`,
      );
    }
    return { summary, viewportKey: Repo.inspectionViewportKey(summary), expiresAt };
  }

  private static mapInspectionSummaryRow(row: Record<string, unknown>): ArtifactInspectionSummary | null {
    const trigger = String(row.trigger);
    if (!(INSPECTION_TRIGGERS as readonly string[]).includes(trigger)) return null;
    const parsed = inspectSummarySchema.safeParse(parseJson<unknown>(row.summary_json, null));
    if (!parsed.success) return null;
    const summary = parsed.data;
    if (
      summary.source_kind !== 'artifact' ||
      summary.step_count !== 0 ||
      summary.compare_version !== undefined ||
      summary.comparison !== undefined ||
      summary.status !== String(row.status) ||
      summary.version !== num(row.version) ||
      summary.content_sha256 !== String(row.content_sha256)
    ) {
      return null;
    }
    return {
      artifactId: String(row.artifact_id),
      version: num(row.version),
      contentSha256: String(row.content_sha256),
      viewportKey: String(row.viewport_key),
      jobId: String(row.job_id),
      trigger: trigger as InspectionTrigger,
      status: summary.status,
      recordedAt: num(row.recorded_at),
      expiresAt: num(row.expires_at),
      summary,
    };
  }

  /**
   * Atomically store the latest sanitized automated summary for one exact published version/hash
   * and capture key. Rejects non-published/interactive/comparison summaries, pruned versions,
   * hash mismatches, stale timestamps and completions whose claim was lost or expired.
   */
  async upsertInspectionSummary(input: InspectionSummaryInput): Promise<InspectionSummaryUpsertOutcome> {
    const { summary, viewportKey, expiresAt } = Repo.parsePublishedInspectionSummary(input);
    return this.withInspectionTransaction(async (tx) => {
      const lockClause = tx.dialect === 'postgres' ? sql` FOR UPDATE` : sql``;
      const artifact = await tx.query.get<Record<string, unknown>>(
        sql`SELECT id, slug FROM artifacts WHERE id = ${input.artifactId} AND deleted_at IS NULL${lockClause}`,
      );
      if (!artifact) return { outcome: 'source_pruned' };
      if (summary.artifact !== String(artifact.slug)) {
        throw new Error('Inspection summary artifact slug does not match the target artifact.');
      }
      const version = await tx.query.get<Record<string, unknown>>(
        sql`SELECT content_sha256 FROM artifact_versions WHERE artifact_id = ${input.artifactId} AND version = ${input.version}${lockClause}`,
      );
      if (!version) return { outcome: 'source_pruned' };
      if (String(version.content_sha256) !== input.contentSha256) return { outcome: 'hash_mismatch' };

      if (input.claimId !== undefined) {
        // Consume ownership before writing. A concurrent release/expiry must either
        // win this delete or wait for the summary transaction to finish.
        const consumed = await tx.query.run(
          sql`DELETE FROM artifact_inspection_claims
            WHERE artifact_id = ${input.artifactId} AND version = ${input.version}
              AND content_sha256 = ${input.contentSha256} AND claim_id = ${input.claimId}
              AND expires_at > ${input.recordedAt}`,
        );
        if (consumed.changes !== 1) return { outcome: 'claim_lost' };
      }

      const summaryJson = JSON.stringify(summary);
      const { changes } = await tx.query.run(
        sql`INSERT INTO artifact_inspection_summaries
          (artifact_id, version, content_sha256, viewport_key, job_id, trigger, status, recorded_at, expires_at, summary_json)
          VALUES (${input.artifactId}, ${input.version}, ${input.contentSha256}, ${viewportKey}, ${summary.job_id}, ${input.trigger}, ${summary.status}, ${input.recordedAt}, ${expiresAt}, ${summaryJson})
          ON CONFLICT (artifact_id, version, content_sha256, viewport_key) DO UPDATE SET
            job_id = excluded.job_id,
            trigger = excluded.trigger,
            status = excluded.status,
            recorded_at = excluded.recorded_at,
            expires_at = excluded.expires_at,
            summary_json = excluded.summary_json
          WHERE artifact_inspection_summaries.recorded_at < excluded.recorded_at`,
      );
      if (changes === 0) {
        const existing = await tx.query.get<Record<string, unknown>>(
          sql`SELECT recorded_at FROM artifact_inspection_summaries
            WHERE artifact_id = ${input.artifactId} AND version = ${input.version}
              AND content_sha256 = ${input.contentSha256} AND viewport_key = ${viewportKey}`,
        );
        return { outcome: 'stale', recordedAt: num(existing?.recorded_at ?? 0) };
      }
      // Bounded per exact source: keep only the newest few capture summaries.
      await tx.query.run(
        sql`DELETE FROM artifact_inspection_summaries
          WHERE artifact_id = ${input.artifactId} AND version = ${input.version} AND content_sha256 = ${input.contentSha256}
            AND viewport_key NOT IN (
              SELECT viewport_key FROM artifact_inspection_summaries
              WHERE artifact_id = ${input.artifactId} AND version = ${input.version} AND content_sha256 = ${input.contentSha256}
              ORDER BY recorded_at DESC, viewport_key ASC LIMIT ${MAX_AUTOMATED_INSPECTION_SUMMARIES_PER_VERSION}
            )`,
      );
      return {
        outcome: 'stored',
        summary: {
          artifactId: input.artifactId,
          version: input.version,
          contentSha256: input.contentSha256,
          viewportKey,
          jobId: summary.job_id,
          trigger: input.trigger,
          status: summary.status,
          recordedAt: input.recordedAt,
          expiresAt,
          summary,
        },
      };
    });
  }

  /** One exact stored summary for tests/services that know the derived capture key. */
  async findInspectionSummary(input: {
    artifactId: string;
    version: number;
    contentSha256: string;
    viewportKey: string;
  }): Promise<ArtifactInspectionSummary | undefined> {
    const row = await this.query.get<Record<string, unknown>>(
      sql`SELECT * FROM artifact_inspection_summaries
        WHERE artifact_id = ${input.artifactId} AND version = ${input.version}
          AND content_sha256 = ${input.contentSha256} AND viewport_key = ${input.viewportKey}`,
    );
    return row ? Repo.mapInspectionSummaryRow(row) ?? undefined : undefined;
  }

  /** Bounded list of stored summaries for one artifact, newest first. Invalid rows are dropped. */
  async listInspectionSummaries(
    artifactId: string,
    filter: {
      version?: number | undefined;
      contentSha256?: string | undefined;
      includeExpired?: boolean | undefined;
      now?: number | undefined;
    } = {},
  ): Promise<ArtifactInspectionSummary[]> {
    const clauses = [sql`artifact_id = ${artifactId}`];
    if (filter.version !== undefined) clauses.push(sql`version = ${filter.version}`);
    if (filter.contentSha256 !== undefined) clauses.push(sql`content_sha256 = ${filter.contentSha256}`);
    if (filter.includeExpired !== true) clauses.push(sql`expires_at > ${filter.now ?? Date.now()}`);
    const rows = await this.query.all<Record<string, unknown>>(
      sql`SELECT * FROM artifact_inspection_summaries WHERE ${sql.join(clauses, sql` AND `)}
        ORDER BY version DESC, recorded_at DESC, viewport_key ASC LIMIT 100`,
    );
    return rows
      .map((row) => Repo.mapInspectionSummaryRow(row))
      .filter((row): row is ArtifactInspectionSummary => row !== null);
  }

  /**
   * Take an expiring automatic-scheduling claim for one exact published source. An existing
   * live claim blocks a duplicate; an expired claim is atomically replaced.
   */
  async acquireInspectionClaim(input: InspectionClaimInput): Promise<InspectionClaimOutcome> {
    if (!(INSPECTION_TRIGGERS as readonly string[]).includes(input.trigger)) {
      throw new Error(`Unsupported inspection trigger "${String(input.trigger)}".`);
    }
    if (!Number.isSafeInteger(input.version) || input.version < 1) {
      throw new RangeError(`Inspection version must be a positive integer, received ${String(input.version)}.`);
    }
    if (!/^[0-9a-f]{64}$/.test(input.contentSha256)) {
      throw new RangeError('Inspection contentSha256 must be a lowercase 64-character hex digest.');
    }
    if (!Number.isSafeInteger(input.now) || input.now < 0) {
      throw new RangeError(`Inspection claim now must be a non-negative epoch-ms timestamp, received ${String(input.now)}.`);
    }
    if (!Number.isSafeInteger(input.expiresAt) || input.expiresAt <= input.now) {
      throw new RangeError(
        `Inspection claim expiresAt=${String(input.expiresAt)} must be after now=${input.now}.`,
      );
    }
    if (input.expiresAt - input.now > MAX_INSPECTION_CLAIM_TTL_MS) {
      throw new RangeError(
        `Inspection claim TTL ${input.expiresAt - input.now}ms exceeds the limit of ${MAX_INSPECTION_CLAIM_TTL_MS}ms.`,
      );
    }
    const claimId = input.claimId ?? randomUUID();
    if (typeof claimId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(claimId)) {
      throw new RangeError('Inspection claim id must be a bounded identifier.');
    }
    return this.withInspectionTransaction(async (tx) => {
      const lockClause = tx.dialect === 'postgres' ? sql` FOR UPDATE` : sql``;
      const artifact = await tx.query.get<Record<string, unknown>>(
        sql`SELECT id FROM artifacts WHERE id = ${input.artifactId} AND deleted_at IS NULL${lockClause}`,
      );
      if (!artifact) return { outcome: 'source_pruned' };
      const version = await tx.query.get<Record<string, unknown>>(
        sql`SELECT content_sha256 FROM artifact_versions WHERE artifact_id = ${input.artifactId} AND version = ${input.version}${lockClause}`,
      );
      if (!version) return { outcome: 'source_pruned' };
      if (String(version.content_sha256) !== input.contentSha256) return { outcome: 'hash_mismatch' };
      const { changes } = await tx.query.run(
        sql`INSERT INTO artifact_inspection_claims
          (artifact_id, version, content_sha256, trigger, claim_id, claimed_at, expires_at)
          VALUES (${input.artifactId}, ${input.version}, ${input.contentSha256}, ${input.trigger}, ${claimId}, ${input.now}, ${input.expiresAt})
          ON CONFLICT (artifact_id, version, content_sha256) DO UPDATE SET
            trigger = excluded.trigger,
            claim_id = excluded.claim_id,
            claimed_at = excluded.claimed_at,
            expires_at = excluded.expires_at
          WHERE artifact_inspection_claims.expires_at <= excluded.claimed_at`,
      );
      if (changes === 0) {
        const existing = await tx.query.get<Record<string, unknown>>(
          sql`SELECT expires_at FROM artifact_inspection_claims
            WHERE artifact_id = ${input.artifactId} AND version = ${input.version} AND content_sha256 = ${input.contentSha256}`,
        );
        return { outcome: 'already_claimed', expiresAt: num(existing?.expires_at ?? input.expiresAt) };
      }
      return {
        outcome: 'claimed',
        claim: {
          artifactId: input.artifactId,
          version: input.version,
          contentSha256: input.contentSha256,
          trigger: input.trigger,
          claimId,
          claimedAt: input.now,
          expiresAt: input.expiresAt,
        },
      };
    });
  }

  /** Release a claim only if it is still the same holder's claim (never a newer takeover). */
  async releaseInspectionClaim(
    artifactId: string,
    version: number,
    contentSha256: string,
    claimId: string,
  ): Promise<boolean> {
    const { changes } = await this.query.run(
      sql`DELETE FROM artifact_inspection_claims
        WHERE artifact_id = ${artifactId} AND version = ${version} AND content_sha256 = ${contentSha256}
          AND claim_id = ${claimId}`,
    );
    return changes > 0;
  }

  async deleteExpiredInspectionClaims(now: number): Promise<number> {
    const { changes } = await this.query.run(
      sql`DELETE FROM artifact_inspection_claims WHERE expires_at <= ${now}`,
    );
    return changes;
  }

  async deleteInspectionSummariesForVersions(artifactId: string, versions: number[]): Promise<number> {
    if (versions.length === 0) return 0;
    const unique = [...new Set(versions)];
    const versionList = sql.join(unique.map((v) => sql`${v}`), sql`, `);
    const { changes } = await this.query.run(
      sql`DELETE FROM artifact_inspection_summaries WHERE artifact_id = ${artifactId} AND version IN (${versionList})`,
    );
    await this.deleteInspectionClaimsForVersions(artifactId, unique);
    return changes;
  }

  async deleteInspectionClaimsForVersions(artifactId: string, versions: number[]): Promise<number> {
    if (versions.length === 0) return 0;
    const unique = [...new Set(versions)];
    const versionList = sql.join(unique.map((v) => sql`${v}`), sql`, `);
    const { changes } = await this.query.run(
      sql`DELETE FROM artifact_inspection_claims WHERE artifact_id = ${artifactId} AND version IN (${versionList})`,
    );
    return changes;
  }

  /** Sweep summaries whose exact version row is gone or whose content hash no longer matches. */
  async deleteOrphanedInspectionSummaries(): Promise<number> {
    const { changes } = await this.query.run(sql`DELETE FROM artifact_inspection_summaries WHERE NOT EXISTS (
      SELECT 1 FROM artifact_versions v
      WHERE v.artifact_id = artifact_inspection_summaries.artifact_id
        AND v.version = artifact_inspection_summaries.version
        AND v.content_sha256 = artifact_inspection_summaries.content_sha256
    )`);
    await this.query.run(sql`DELETE FROM artifact_inspection_claims WHERE NOT EXISTS (
      SELECT 1 FROM artifact_versions v
      WHERE v.artifact_id = artifact_inspection_claims.artifact_id
        AND v.version = artifact_inspection_claims.version
        AND v.content_sha256 = artifact_inspection_claims.content_sha256
    )`);
    return changes;
  }

  /**
   * Delete expired summaries in bounded batches, never touching an artifact under legal hold.
   * Returns the number of summary rows removed.
   */
  async deleteExpiredInspectionSummaries(now: number, limit = 200): Promise<number> {
    const cap = Math.min(Math.max(Math.floor(limit), 1), 1000);
    const candidates = await this.query.all<Record<string, unknown>>(
      sql`SELECT s.artifact_id, s.version, s.content_sha256, s.viewport_key, s.recorded_at, s.job_id, s.expires_at
        FROM artifact_inspection_summaries s
        JOIN artifacts a ON a.id = s.artifact_id
        WHERE s.expires_at <= ${now} AND a.legal_hold = ${false}
        ORDER BY s.expires_at ASC, s.artifact_id ASC, s.version ASC, s.viewport_key ASC
        LIMIT ${cap}`,
    );
    // Selection is only a hint. Serialize the hold check with operator updates in
    // the DELETE itself (SQLite already serializes writers), and match the exact run.
    const lock = this.dialect === 'postgres' ? sql` FOR UPDATE` : sql``;
    let removed = 0;
    for (const row of candidates) {
      const { changes } = await this.query.run(
        sql`DELETE FROM artifact_inspection_summaries
          WHERE artifact_id = ${String(row.artifact_id)} AND version = ${num(row.version)}
            AND content_sha256 = ${String(row.content_sha256)} AND viewport_key = ${String(row.viewport_key)}
            AND recorded_at = ${num(row.recorded_at)} AND job_id = ${String(row.job_id)}
            AND expires_at = ${num(row.expires_at)} AND expires_at <= ${now}
            AND EXISTS (SELECT 1 FROM artifacts WHERE id = ${String(row.artifact_id)} AND legal_hold = ${false}${lock})`,
      );
      removed += changes;
    }
    return removed;
  }

  /* ---------------------- version-specific browser checks ---------------------- */

  /** Both viewport findings of one stored run (version- or proposal-keyed), sanitized on read. */
  private static mapViewports(value: unknown): Pick<ArtifactCheckRun, 'desktop' | 'mobile'> {
    const viewports = parseJson<{ desktop?: unknown; mobile?: unknown }>(value, {});
    return { desktop: mapViewportOutcome(viewports.desktop), mobile: mapViewportOutcome(viewports.mobile) };
  }

  private static mapCheckRun(row: Record<string, unknown>): ArtifactCheckRun {
    return {
      id: String(row.id),
      artifactId: String(row.artifact_id),
      version: num(row.version),
      status: String(row.status) as ArtifactCheckRun['status'],
      recordedAt: num(row.recorded_at),
      recordedBy: String(row.recorded_by),
      ...Repo.mapViewports(row.viewports_json),
    };
  }

  async insertCheckRun(run: ArtifactCheckRun): Promise<void> {
    await this.query.run(
      sql`INSERT INTO artifact_check_runs (id, artifact_id, version, status, recorded_at, recorded_by, viewports_json)
        VALUES (${run.id}, ${run.artifactId}, ${run.version}, ${run.status}, ${run.recordedAt}, ${run.recordedBy}, ${JSON.stringify({ desktop: run.desktop, mobile: run.mobile })})`,
    );
  }

  /** Every run for one artifact, oldest first; bounded by the per-version retention cap. */
  async listCheckRuns(artifactId: string): Promise<ArtifactCheckRun[]> {
    const rows = await this.query.all<Record<string, unknown>>(
      sql`SELECT * FROM artifact_check_runs WHERE artifact_id = ${artifactId} ORDER BY version ASC, recorded_at ASC`,
    );
    return rows.map(Repo.mapCheckRun);
  }

  /**
   * The newest run(s) for one exact version, newest first. The handoff only needs the latest
   * status, so it never walks other versions' history or loads the version payload.
   */
  async listLatestCheckRunsForVersion(
    artifactId: string,
    version: number,
    limit = 1,
  ): Promise<ArtifactCheckRun[]> {
    const cap = Math.min(Math.max(Math.floor(limit), 1), 50);
    const rows = await this.query.all<Record<string, unknown>>(
      sql`SELECT * FROM artifact_check_runs WHERE artifact_id = ${artifactId} AND version = ${version}
        ORDER BY recorded_at DESC, id DESC LIMIT ${cap}`,
    );
    return rows.map(Repo.mapCheckRun);
  }

  /** Drop the oldest runs beyond `keep` for one version; returns the number removed. */
  async pruneCheckRuns(artifactId: string, version: number, keep: number): Promise<number> {
    const { changes } = await this.query.run(
      sql`DELETE FROM artifact_check_runs WHERE artifact_id = ${artifactId} AND version = ${version}
        AND id NOT IN (SELECT id FROM artifact_check_runs WHERE artifact_id = ${artifactId} AND version = ${version} ORDER BY recorded_at DESC, id DESC LIMIT ${keep})`,
    );
    return changes;
  }

  /** Remove runs for versions that no longer exist (rolling version window / truncation). */
  async deleteCheckRunsForVersions(artifactId: string, versions: number[]): Promise<number> {
    if (versions.length === 0) return 0;
    const unique = [...new Set(versions)];
    const { changes } = await this.query.run(
      sql`DELETE FROM artifact_check_runs WHERE artifact_id = ${artifactId} AND version IN (${sql.join(unique.map((v) => sql`${v}`), sql`, `)})`,
    );
    return changes;
  }

  /** Sweep: runs whose version row is gone for any artifact. Returns the number removed. */
  async deleteOrphanedCheckRuns(): Promise<number> {
    const { changes } = await this.query.run(sql`DELETE FROM artifact_check_runs WHERE NOT EXISTS (
      SELECT 1 FROM artifact_versions v WHERE v.artifact_id = artifact_check_runs.artifact_id AND v.version = artifact_check_runs.version
    )`);
    return changes;
  }

  /** Insert the measurement row for one failed version; true only when this call created it. */
  async insertCheckOutcome(outcome: ArtifactCheckOutcome): Promise<boolean> {
    const { changes } = await this.query.run(
      sql`INSERT INTO artifact_check_outcomes (artifact_id, failed_version, resolution, resolved_at, passing_version, corrected_after_share_at)
        VALUES (${outcome.artifactId}, ${outcome.failedVersion}, ${outcome.resolution}, ${outcome.resolvedAt}, ${outcome.passingVersion}, ${outcome.correctedAfterShareAt})
        ON CONFLICT (artifact_id, failed_version) DO NOTHING`,
    );
    return changes > 0;
  }

  /** Mark an `uncorrected_at_share` failure as corrected afterwards; true only on the first call. */
  async markCheckCorrectedAfterShare(
    artifactId: string,
    failedVersion: number,
    passingVersion: number,
    correctedAt: number,
  ): Promise<boolean> {
    const { changes } = await this.query.run(
      sql`UPDATE artifact_check_outcomes SET passing_version = ${passingVersion}, corrected_after_share_at = ${correctedAt}
        WHERE artifact_id = ${artifactId} AND failed_version = ${failedVersion} AND resolution = 'uncorrected_at_share' AND corrected_after_share_at IS NULL`,
    );
    return changes > 0;
  }

  /* ------------------- proposal-scoped browser checks (0037) ------------------- */

  private static mapProposalCheckRun(row: Record<string, unknown>): ProposalCheckRun {
    return {
      id: String(row.id),
      proposalId: String(row.proposal_id),
      artifactId: String(row.artifact_id),
      status: String(row.status) as ProposalCheckRun['status'],
      recordedAt: num(row.recorded_at),
      recordedBy: String(row.recorded_by),
      ...Repo.mapViewports(row.viewports_json),
    };
  }

  /** Record one startup check on a staged proposal. Never touches the published-version runs. */
  async insertProposalCheckRun(run: ProposalCheckRun): Promise<void> {
    await this.query.run(
      sql`INSERT INTO edit_proposal_check_runs (id, proposal_id, artifact_id, status, recorded_at, recorded_by, viewports_json)
        VALUES (${run.id}, ${run.proposalId}, ${run.artifactId}, ${run.status}, ${run.recordedAt}, ${run.recordedBy}, ${JSON.stringify({ desktop: run.desktop, mobile: run.mobile })})`,
    );
  }

  /** Every run recorded on one proposal, oldest first; bounded by the per-proposal retention cap. */
  async listProposalCheckRuns(proposalId: string): Promise<ProposalCheckRun[]> {
    const rows = await this.query.all<Record<string, unknown>>(
      sql`SELECT * FROM edit_proposal_check_runs WHERE proposal_id = ${proposalId} ORDER BY recorded_at ASC, id ASC`,
    );
    return rows.map(Repo.mapProposalCheckRun);
  }

  /** Drop the oldest runs beyond `keep` for one proposal; returns the number removed. */
  async pruneProposalCheckRuns(proposalId: string, keep: number): Promise<number> {
    const { changes } = await this.query.run(
      sql`DELETE FROM edit_proposal_check_runs WHERE proposal_id = ${proposalId}
        AND id NOT IN (SELECT id FROM edit_proposal_check_runs WHERE proposal_id = ${proposalId} ORDER BY recorded_at DESC, id DESC LIMIT ${keep})`,
    );
    return changes;
  }

  /** Sweep: runs whose proposal row is gone for any artifact. Returns the number removed. */
  async deleteOrphanedProposalCheckRuns(): Promise<number> {
    const { changes } = await this.query.run(
      sql`DELETE FROM edit_proposal_check_runs WHERE NOT EXISTS (
        SELECT 1 FROM edit_proposals p WHERE p.id = edit_proposal_check_runs.proposal_id
      )`,
    );
    return changes;
  }

  /** Insert one distinct outcome per (original proposal, kind); true only when this call created it. */
  async insertProposalCheckOutcome(outcome: ProposalCheckOutcome): Promise<boolean> {
    const { changes } = await this.query.run(
      sql`INSERT INTO edit_proposal_check_outcomes (artifact_id, proposal_id, kind, resolved_at, successor_id)
        VALUES (${outcome.artifactId}, ${outcome.proposalId}, ${outcome.kind}, ${outcome.resolvedAt}, ${outcome.successorId})
        ON CONFLICT (proposal_id, kind) DO NOTHING`,
    );
    return changes > 0;
  }

  /** Every outcome recorded on one artifact, oldest first. */
  async listProposalCheckOutcomes(artifactId: string): Promise<ProposalCheckOutcome[]> {
    const rows = await this.query.all<Record<string, unknown>>(
      sql`SELECT * FROM edit_proposal_check_outcomes WHERE artifact_id = ${artifactId} ORDER BY resolved_at ASC, proposal_id ASC, kind ASC`,
    );
    return rows.map((row) => ({
      artifactId: String(row.artifact_id),
      proposalId: String(row.proposal_id),
      kind: String(row.kind) as ProposalCheckOutcome['kind'],
      resolvedAt: num(row.resolved_at),
      successorId: String(row.successor_id),
    }));
  }

  /* --------------------------- maintenance ----------------------------- */

  async ping(): Promise<boolean> {
    if (this.dbHandle) return this.dbHandle.ping();
    try {
      await this.query.get(sql`SELECT 1 AS ok`);
      return true;
    } catch {
      return false;
    }
  }

  /** Last known structural state of the database (see `Db.health`). */
  dbHealth(): DbHealth {
    return this.dbHandle?.health() ?? { ok: true };
  }

  /** `PRAGMA quick_check` on SQLite; a no-op success on Postgres. */
  async integrityCheck(): Promise<DbHealth> {
    return this.dbHandle?.integrityCheck() ?? { ok: true };
  }

  /** Consistent online copy of the database file (SQLite only). */
  async backupDatabase(destPath: string): Promise<DbBackupResult> {
    if (!this.dbHandle) throw new Error('Backups require the root database handle.');
    return this.dbHandle.backup(destPath);
  }

  /** Postgres advisory lock used by the audit writer to serialize chain reads (AD-3). */
  async acquireChainLock(tx: Repo): Promise<void> {
    if (this.dialect === 'postgres') {
      await tx.query.exec('SELECT pg_advisory_xact_lock(917327)');
    }
  }
}

export type { Queryable };
