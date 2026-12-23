/**
 * Shared, stateless types and pure helpers for the artifact service modules.
 *
 * The facade (`services/artifacts.ts`) re-exports everything here so existing callers keep a
 * single import surface. Modules under `services/artifacts/` own the behavior: `reads` builds
 * views, `publishing` prepares and validates payloads, `mutations` commits versioned writes,
 * and `library` owns metadata/template settings.
 */

import { createHash } from 'node:crypto';
import { validateTextEncoding, type Capability } from '@curio/shared';
import type { Actor } from '../../context.js';
import type { Artifact, ArtifactVersion } from '../../db/types.js';
import type { Repo } from '../../db/repo.js';
import type { Logger } from '../../logger.js';
import type { AssetStore } from '../assetStore.js';
import type { Broker } from '../broker.js';
import { invalidRequest, unprocessable } from '../errors.js';
import type { PolicyService } from '../policy.js';
import type { SecretFinding, SecretScanMode } from '../secretScan.js';

export interface ArtifactServiceDeps {
  repo: Repo;
  policy: PolicyService;
  broker: Broker;
  logger: Logger;
  /** Public origin used to build canonical URLs returned to agents. */
  baseUrl: string;
  /** Publish-time secret scanning policy (CM-8); defaults to `off` for direct construction. */
  secretScan?: { mode: SecretScanMode } | undefined;
  /** Optional asset blob store for cleanup on permanent artifact purge. */
  assetStore?: AssetStore | undefined;
}

/** `SECRET_SCAN_MODE=warn` findings or publish-time notices (e.g. HTML external CDN URLs). */
export type PublishWarning = SecretFinding | string;

export interface CreateResult {
  slug: string;
  url: string;
  version: number;
  capabilities: Capability[];
  resource_uri: string;
  title: string;
  type: string;
  sanitized: boolean;
  transpiled: boolean;
  /** Optional non-fatal publish notice (e.g. unrecognized code language). */
  note?: string;
  /** `SECRET_SCAN_MODE=warn` findings and/or publish-time warnings (e.g. external CDN URLs in HTML). */
  warnings?: PublishWarning[];
}

/** Fields added to a write result when the action was queued for human approval (HL-2). */
export interface PendingCapabilityFields {
  pending_confirmation?: true;
  confirmation_id?: string;
  confirmation_url?: string;
  code?: string;
  expires_at?: number;
}

export type ForkResult = CreateResult & {
  forked_from: string;
  forked_from_slug: string;
  forked_from_version: number;
};

export interface UpdateResult extends CreateResult, PendingCapabilityFields, ProposalRoutedFields {
  change_note: string | null;
  /** Set when an update or restore matched the current version and was short-circuited. */
  no_op?: boolean;
}

export interface PatchResult extends CreateResult, PendingCapabilityFields, ProposalRoutedFields {
  applied_hunks: number;
  change_note: string | null;
  /** Set when a patch matched the current version and was short-circuited. */
  no_op?: boolean;
  /** Set by a metadata-only PATCH: no version was minted and `version` is unchanged. */
  metadata_updated?: true;
  /** Echoed for metadata-only PATCHes. */
  description?: string | null;
  icon?: string | null;
}

/**
 * M24 `agent_proposal_lock`: instead of committing a version, the write is staged as a
 * reviewable proposal and the caller gets back where to review it.
 */
export interface ProposalRoutedFields {
  status?: 'proposal_created';
  proposal_id?: string;
  proposal_url?: string;
  base_version?: number;
}

/** The candidate payload a locked artifact hands to the proposal router. */
export interface ProposalCandidate {
  content: string | null;
  files: Record<string, string> | null;
  /** Version the change was authored against. */
  baseVersion: number;
  title?: string | undefined;
  changeNote?: string | null | undefined;
  change_note?: string | undefined;
  source: 'update' | 'patch';
}

export type ProposalRouter = (
  actor: Actor,
  artifact: Artifact,
  candidate: ProposalCandidate,
) => Promise<{ proposalId: string; baseVersion: number }>;

/**
 * RT-5 / HL-2: adding a privileged capability to an artifact other people can already
 * reach needs a human confirmation. The service hands the queued write to this callback
 * and returns the pending decision instead of committing a new version.
 */
export interface CapabilityGateRequest {
  action: 'update' | 'patch';
  artifact: Artifact;
  /** Capabilities not present on the artifact before this call. */
  added: Capability[];
  /** Full capability set the queued version would carry. */
  capabilities: Capability[];
  /** Full `connector_tools` set the queued version would carry (RT-7). */
  connectorTools?: string[];
  /** Connector tools this change adds, for the exact privilege delta shown at approval. */
  addedConnectorTools?: string[];
  /** Version payload the executor replays after approval. */
  payload: Record<string, unknown>;
}

/** RT-5: capabilities whose addition to an already-shared artifact needs a human confirmation. */
export const PRIVILEGED_CAPABILITIES: ReadonlySet<Capability> = new Set<Capability>([
  'storage',
  'ai.complete',
  'connectors',
]);

export type CapabilityGate = (
  actor: Actor,
  request: CapabilityGateRequest,
) => Promise<{ id: string; confirmation_url: string; code: string; expires_at: number } | null>;

/** HL-2: queues an agent delete on an artifact that other people can still reach. */
export type DeleteGate = (
  actor: Actor,
  artifact: Artifact,
) => Promise<{ id: string; confirmation_url: string; code: string; expires_at: number } | null>;

/** ED-3: mirrors a committed version into an active collaboration room. */
export type VersionObserver = (
  artifact: Artifact,
  version: CommittedVersionPayload,
) => Promise<void>;

/**
 * A committed supported publication event. Automatic visual inspection subscribes through
 * this hook; it is fire-and-forget so a busy inspection queue can never block a write.
 */
export interface PublishedVersionEvent {
  artifactId?: string | undefined;
  slug: string;
  ownerId?: string | undefined;
  type?: string | undefined;
  version: number;
  contentSha256: string;
  actor?: Actor | null | undefined;
  actorUserId?: string | null | undefined;
}

export type PublishObserver = (event: PublishedVersionEvent) => void | Promise<void>;

/** M27: re-indexes outgoing `curio://` references after a publish. */
export type BacklinkSyncer = (
  source: { id: string; slug: string },
  content: string | null,
  files: Record<string, string> | null,
) => Promise<number>;

export interface WriteOptions {
  /** Set only by the HL-2 executor replaying an approved capability change. */
  skipCapabilityGate?: boolean;
  /** Set by automated writers (e.g. scheduled refreshes) to bypass agent_proposal_lock. */
  skipProposalLock?: boolean;
  /**
   * Hooks into the version-commit transaction (proposal merge retries). They run inside the same
   * transaction as the version row, under the artifact row lock, so a mutation that must stay in
   * step with the publish — a retry claim, a proposal resolution — commits or rolls back with it.
   */
  versionCommit?: import('../../db/repo.js').VersionCommitHook;
}

/** A committed version mirrored into an active collaboration room (ED-3). */
export interface CommittedVersionPayload {
  content: string | null;
  files: Record<string, string> | null;
}

export interface VersionPayload {
  title?: string | undefined;
  content?: string | null | undefined;
  files?: Record<string, string> | null | undefined;
  capabilities?: Capability[] | undefined;
  change_note?: string | undefined;
  language?: string | null | undefined;
}

export interface PreparedPayload {
  content: string | null;
  files: Record<string, string> | null;
  compiledJs: string | null;
  contentSha256: string;
  byteSize: number;
  capabilities: Capability[];
  sanitized: boolean;
  transpiled: boolean;
  language: string | null;
  note?: string;
}

export interface ArtifactView {
  slug: string;
  url: string;
  resource_uri: string;
  id: string;
  title: string;
  type: string;
  icon: string | null;
  description: string | null;
  capabilities: Capability[];
  connector_tools: string[];
  storage_mode: 'shared' | 'personal' | null;
  public: boolean;
  public_notice_enabled: boolean;
  focus_mode_default: boolean;
  agent_share_lock: boolean;
  /** M24: agent edits are staged as proposals while this is on. */
  agent_proposal_lock: boolean;
  /** M27: discoverable as an organization template. */
  is_template: boolean;
  template_category: string | null;
  template_visibility: 'workspace' | 'shared';
  /** Retention hold state (CM-8): surfaced in the Inspect drawer (UI-UX U5). */
  legal_hold: boolean;
  folder_id: string | null;
  forked_from: string | null;
  forking_disabled: boolean;
  tags: string[];
  starred: boolean;
  /** Per-artifact configured version cap (null = default, at most the ceiling). */
  max_versions: number | null;
  /** Active version cap applied to this artifact (1..ceiling). */
  effective_max_versions: number;
  current_version: number;
  created_at: number;
  updated_at: number;
  expires_at: number | null;
  owned: boolean;
  can_invite?: boolean;
  role: string | null;
  version: VersionView | null;
  comments?: CommentView[];
}

export interface VersionView {
  /** Viewer-only clean IDs for display-time resolution of copied image URLs. */
  local_asset_ids?: string[];
  version: number;
  title: string;
  type: string;
  language: string | null;
  content: string | null;
  files: Record<string, string> | null;
  content_sha256: string;
  byte_size: number;
  capabilities: Capability[];
  change_note: string | null;
  author_id: string | null;
  /** Author's primary email for signed-in readers with a role; null for anonymous/public reads. */
  author_email: string | null;
  client: string;
  session_id: string | null;
  created_at: number;
}

const HOUR_MS = 60 * 60 * 1000;

export function resolveArtifactExpiry(
  input: { expires_in_hours?: number | null | undefined; expires_at?: number | null | undefined },
  now: number,
): number | null {
  if (input.expires_at === null || input.expires_in_hours === null) return null;
  if (typeof input.expires_at === 'number') {
    if (input.expires_at <= now) {
      throw invalidRequest('expires_at must be a future timestamp.');
    }
    return input.expires_at;
  }
  if (typeof input.expires_in_hours === 'number') {
    return now + input.expires_in_hours * HOUR_MS;
  }
  return null;
}

export interface CommentView {
  id: string;
  author_email: string | null;
  author_label: string | null;
  author_via: string;
  agent_name: string | null;
  body: string;
  parent_id: string | null;
  version: number;
  sent_to_agent: boolean;
  created_at: number;
  resolved_at: number | null;
  anchor_kind: string | null;
  anchor: Record<string, unknown> | null;
  /** M25: allowlisted emoji reactions, aggregated per emoji. */
  reactions?: import('../reactions.js').ReactionView[];
  /** M25: resolved `@mention` principals (metadata only). */
  mentions?: { principal_kind: 'email' | 'group'; principal: string }[];
}

export function versionView(version: ArtifactVersion, authorEmail: string | null = null): VersionView {
  return {
    version: version.version,
    title: version.title,
    type: version.type,
    language: version.language,
    content: version.content,
    files: version.files,
    content_sha256: version.contentSha256,
    byte_size: version.byteSize,
    capabilities: version.capabilities,
    change_note: version.changeNote,
    author_id: version.createdBy,
    author_email: authorEmail,
    client: version.createdVia,
    session_id: version.sessionId,
    created_at: version.createdAt,
  };
}

export function artifactUrl(baseUrl: string, slug: string): string {
  return `${baseUrl}/a/${slug}`;
}

export function resourceUri(slug: string): string {
  return `curio://${slug}`;
}

/** Canonical content hash: single content or a stable serialization of a bundle. */
export function contentSha256(content: string | null, files: Record<string, string> | null): string {
  const hash = createHash('sha256');
  if (files) {
    const keys = Object.keys(files).sort();
    hash.update('bundle\n');
    for (const key of keys) {
      hash.update(`${key}\n${files[key] ?? ''}\n`);
    }
  } else {
    hash.update('single\n');
    hash.update(content ?? '');
  }
  return hash.digest('hex');
}

/**
 * CM-5: JSON-submitted text goes through the same encoding gate as raw uploads. A string that
 * already contains U+FFFD, encodes to one (a lone surrogate), or carries a NUL byte is rejected
 * with the line/column of the first offense (AI-7). The shared validator owns the wording.
 */
export function assertValidText(text: string, label: string): void {
  const result = validateTextEncoding(new TextEncoder().encode(text));
  if (result.ok) return;
  throw unprocessable('encoding_invalid', result.message.replace(/^Content\b/, label), {
    line: result.line,
    column: result.column,
  });
}

/**
 * REST-8: every user-supplied metadata string on a write path (title, description, change
 * note, proposal summary) passes the encoding gate before anything is persisted or queued
 * for approval. Each entry is checked when it is a string; `undefined` (field omitted) and
 * `null` (field cleared) are skipped. The object key is the label named in the error.
 */
export function assertValidMetadata(fields: Record<string, string | null | undefined>): void {
  for (const [label, value] of Object.entries(fields)) {
    if (typeof value === 'string') assertValidText(value, label);
  }
}
