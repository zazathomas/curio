/**
 * Inspection source resolution and reauthorization.
 *
 * `curio_inspect` can point at three exact, read-only sources:
 *  - one published artifact version (optionally paired with another retained version for comparison),
 *  - one side (`staged` or `base`) of a staged edit proposal,
 *  - an ephemeral standalone draft that is validated/scanned/transpiled exactly like a publish
 *    but never persisted as a version or artifact.
 *
 * Every resolution pins the exact content digest. `reauthorizeInspectionSource` is called again
 * before bytes are read or returned so a revocation, deletion, prune, permission change or
 * payload drift between resolution and render fails closed without falling back to live content.
 */

import { createHash } from 'node:crypto';
import {
  MIME,
  SCOPE,
  canPerform,
  hasRole,
  hasScope,
  inspectSourceSchema,
  MAX_INSPECT_ASSET_BYTES,
  MAX_INSPECT_FILES,
  type Capability,
  type InspectAsset,
  type InspectProposalSide,
  type InspectProvenance,
  type InspectSource,
  type InspectSourceProvenance,
} from '@curio/shared';
import type { Actor } from '../context.js';
import type { Artifact, ArtifactVersion, EditProposal } from '../db/types.js';
import type { Repo } from '../db/repo.js';
import type { ArtifactAsset } from '../db/types.js';
import type { PolicyService, PolicyValues } from './policy.js';
import { ServiceError, accessDenied, invalidRequest, notFound, payloadTooLarge } from './errors.js';
import { assertCan, loadVersion, loadVersionMetadata, resolveAccess } from './sharing.js';
import { proposalRenderSnapshot } from './proposalRender.js';
import { contentSha256 } from './artifacts/types.js';
import { sha256Hex } from './assetStore.js';
import type { PreparedPayload, PublishWarning, VersionPayload } from './artifacts/types.js';

export type PrepareAndScan = (
  actor: Actor,
  artifact: Artifact | null,
  type: string,
  language: string | null,
  input: VersionPayload,
) => Promise<PreparedPayload & { warnings: PublishWarning[] }>;

/** Minimal dependency slice needed by the resolver and reauthorizer. */
export interface InspectionSourceDeps {
  repo: Pick<Repo, 'findArtifactBySlug' | 'findVersion' | 'findProposal' | 'listAssets' | 'findAssetById'>;
  policy: Pick<PolicyService, 'get'>;
  /** Publishing validation/secret scanning/transpilation entry point used for standalone drafts. */
  artifacts?: { prepareAndScan: PrepareAndScan };
  /** Explicit seam for callers/tests that only provide the prepare function. */
  prepareAndScan?: PrepareAndScan;
  /** Asset reader (`AssetService.readForRender`) used for bounded clean asset resolution. */
  assets?: { readForRender(assetId: string): Promise<{ asset: ArtifactAsset; bytes: Uint8Array }> };
}

/** One exact snapshot of content pinned by the resolver. */
export interface ResolvedInspectionSnapshot {
  provenance: InspectSourceProvenance;
  type: string;
  title: string | null;
  language: string | null;
  content: string | null;
  files: Record<string, string> | null;
  compiledJs: string | null;
  /**
   * Capabilities the underlying source declared. They are never granted as real sandbox
   * capabilities: only `storage` may be emulated as isolated in-memory state when policy
   * also allows it; everything else is disabled in the offline document.
   */
  capabilities: Capability[];
  /** Artifact that owns any uploaded assets (null for standalone drafts). */
  artifactId: string | null;
}

export interface ResolvedInspectionFingerprint {
  sourceKind: 'artifact' | 'proposal' | 'draft';
  artifactId: string | null;
  slug: string | null;
  version: number | null;
  proposalId: string | null;
  proposalSide: InspectProposalSide | null;
  proposalStatus: string | null;
  baseVersion: number | null;
  contentSha256: string;
  compareVersion: number | null;
  compareContentSha256: string | null;
  baseContentSha256: string | null;
  /** Stable digest of the standalone draft input (drafts have no stored row). */
  draftInputSha256: string | null;
  /** Pinned once, before the first blob read. Never sent to the worker or audit log. */
  assets?: readonly ArtifactAsset[];
}

export interface ResolvedInspectionSource {
  kind: 'artifact' | 'proposal' | 'draft';
  /** The normalized request source (used for reauthorization). */
  source: InspectSource;
  primary: ResolvedInspectionSnapshot;
  compare?: ResolvedInspectionSnapshot;
  /** Underlying rows, kept for callers that need metadata; content is already snapshotted. */
  artifact?: Artifact;
  proposal?: EditProposal;
  fingerprint: ResolvedInspectionFingerprint;
}

export interface InspectionSourceInput {
  source: InspectSource;
  compare_version?: number | undefined;
  compareVersion?: number | undefined;
}

function isWrappedInput(input: InspectSource | InspectionSourceInput): input is InspectionSourceInput {
  return typeof input === 'object' && input !== null && 'source' in input;
}

function assertArtifactScope(actor: Actor, slug: string): void {
  if (!actor.artifactScope) return;
  if (actor.artifactScope.includes(slug)) return;
  throw new ServiceError(
    403,
    'artifact_scope_violation',
    `This token is scoped to ${actor.artifactScope.join(', ')} and cannot access "${slug}".`,
    { allowed: actor.artifactScope },
  );
}

function requireHumanOrAgent(actor: Actor): void {
  if (actor.kind === 'anonymous' || actor.via === 'anonymous' || !actor.userId) throw accessDenied();
}

/**
 * Write authority for an ephemeral standalone draft. Artifact-scoped credentials are refused
 * before allocation/render; web sessions and credentials carrying `curio:write` are allowed.
 * Draft inspection never writes a version or artifact row.
 */
function assertDraftAuthority(actor: Actor): void {
  requireHumanOrAgent(actor);
  if (actor.artifactScope != null) {
    throw new ServiceError(
      403,
      'artifact_scope_violation',
      'This token is limited to specific artifacts and cannot inspect a standalone draft.',
      { allowed: actor.artifactScope },
    );
  }
  const writeAuthorized = actor.via === 'web' || hasScope(actor.scopes, SCOPE.WRITE);
  if (!writeAuthorized) {
    throw new ServiceError(
      403,
      'missing_scope',
      'Inspecting a standalone draft requires write authority ("curio:write" or an interactive editor session).',
      { required_scope: SCOPE.WRITE },
    );
  }
}

function sourceChangedError(message: string, details: Record<string, unknown> = {}): ServiceError {
  return new ServiceError(409, 'inspection_source_changed', message, details);
}

function assertExactDigest(
  label: string,
  expected: string,
  content: string | null,
  files: Record<string, string> | null,
  details: Record<string, unknown>,
): void {
  const actual = contentSha256(content, files);
  if (actual !== expected) {
    throw sourceChangedError(`${label} does not match its exact recorded content digest.`, {
      ...details,
      expected_sha256: expected,
      observed_sha256: actual,
    });
  }
}

function draftInputSha256(source: Extract<InspectSource, { kind: 'draft' }>): string {
  const hash = createHash('sha256');
  hash.update('draft\n');
  hash.update(source.type);
  hash.update('\n');
  if (source.files) {
    hash.update('files\n');
    for (const key of Object.keys(source.files).sort()) {
      hash.update(`${key}\n${source.files[key] ?? ''}\n`);
    }
  } else {
    hash.update('content\n');
    hash.update(source.content ?? '');
  }
  return hash.digest('hex');
}

function parseSource(raw: InspectSource): InspectSource {
  // The caller normally passes an already-parsed request source, but normalize defaults and
  // apply the strict schema again at the service boundary so malformed input fails closed.
  const result = inspectSourceSchema.safeParse(raw);
  if (!result.success) {
    const first = result.error.issues[0];
    throw invalidRequest(first?.message ?? 'Invalid inspection source.', {
      path: first?.path.join('.'),
    });
  }
  return result.data;
}


function artifactSnapshot(
  artifact: Artifact,
  version: ArtifactVersion,
  label: string,
): ResolvedInspectionSnapshot {
  assertExactDigest(label, version.contentSha256, version.content, version.files, {
    artifact: artifact.slug,
    version: version.version,
  });
  return {
    provenance: {
      source_kind: 'artifact',
      artifact: artifact.slug,
      version: version.version,
      content_sha256: version.contentSha256,
    },
    type: version.type,
    title: version.title || artifact.title || null,
    language: version.language ?? null,
    content: version.content,
    files: version.files,
    compiledJs: version.compiledJs,
    capabilities: version.capabilities,
    artifactId: artifact.id,
  };
}

async function authorizeArtifactRead(
  actor: Actor,
  slug: string,
  deps: InspectionSourceDeps,
  options: { history: boolean },
): Promise<{ artifact: Artifact; policy: PolicyValues }> {
  requireHumanOrAgent(actor);
  assertArtifactScope(actor, slug);
  const policy = await deps.policy.get();
  const access = await resolveAccess(deps.repo as Repo, actor, slug, { policy });
  if (access.anonymous || access.viaPublicLink) {
    throw new ServiceError(
      403,
      'access_denied',
      'Inspection requires an authenticated credential with artifact access; public preview links are not inspectable.',
    );
  }
  assertCan(access, 'read', policy);
  if (options.history) assertCan(access, 'read_history', policy);
  return { artifact: access.artifact, policy };
}

async function authorizeProposal<T extends Pick<EditProposal, 'artifactId' | 'authorId'>>(
  actor: Actor,
  artifact: Artifact,
  proposal: T | undefined,
  deps: InspectionSourceDeps,
  policy: PolicyValues,
): Promise<T> {
  if (!proposal || proposal.artifactId !== artifact.id) throw notFound('Proposal not found.');
  // Same visibility rule as ProposalService.diff/renderDoc: the author or someone with
  // contributor+ visibility. Inspection additionally requires review permission (the same
  // author-or-reviewer rule as proposal check submission).
  const access = await resolveAccess(deps.repo as Repo, actor, artifact.slug, { policy });
  if (access.artifact.id !== artifact.id) throw accessDenied();
  if (proposal.authorId !== actor.userId) {
    if (!hasRole(access.role, 'contributor')) throw accessDenied();
    if (!canPerform(access.role, 'review_proposal', { editorsCanInvite: policy.POLICY_EDITORS_CAN_INVITE })) {
      throw accessDenied();
    }
  }
  return proposal;
}

async function resolveArtifactSource(
  actor: Actor,
  source: Extract<InspectSource, { kind: 'artifact' }>,
  compareVersion: number | undefined,
  deps: InspectionSourceDeps,
): Promise<ResolvedInspectionSource> {
  if (compareVersion !== undefined && source.version === compareVersion) {
    throw invalidRequest('compare_version must name a different version than source.version.');
  }
  const history = source.version !== undefined || compareVersion !== undefined;
  const { artifact, policy } = await authorizeArtifactRead(actor, source.artifact, deps, { history });
  const versionNumber = source.version ?? artifact.currentVersion;
  const version = await loadVersion(deps.repo as Repo, artifact, versionNumber, policy);
  if (compareVersion !== undefined && compareVersion === version.version) {
    throw invalidRequest('compare_version must name a different version than the resolved source version.');
  }
  const primary = artifactSnapshot(artifact, version, 'Published version');

  let compare: ResolvedInspectionSnapshot | undefined;
  if (compareVersion !== undefined) {
    const compareRow = await loadVersion(deps.repo as Repo, artifact, compareVersion, policy);
    if (compareRow.type !== version.type) {
      throw invalidRequest(
        `compare_version ${compareVersion} is ${compareRow.type}, but version ${version.version} is ${version.type}; both compared versions must have the same artifact type.`,
      );
    }
    compare = artifactSnapshot(artifact, compareRow, 'Compared version');
  }

  return {
    kind: 'artifact',
    source,
    primary,
    ...(compare ? { compare } : {}),
    artifact,
    fingerprint: {
      sourceKind: 'artifact',
      artifactId: artifact.id,
      slug: artifact.slug,
      version: version.version,
      proposalId: null,
      proposalSide: null,
      proposalStatus: null,
      baseVersion: null,
      contentSha256: version.contentSha256,
      compareVersion: compareVersion ?? null,
      compareContentSha256: compare?.provenance.content_sha256 ?? null,
      baseContentSha256: null,
      draftInputSha256: null,
    },
  };
}

async function resolveProposalSource(
  actor: Actor,
  source: Extract<InspectSource, { kind: 'proposal' }>,
  deps: InspectionSourceDeps,
): Promise<ResolvedInspectionSource> {
  const side: InspectProposalSide = source.side ?? 'staged';
  const { artifact, policy } = await authorizeArtifactRead(actor, source.artifact, deps, { history: true });
  const proposal = await authorizeProposal(actor, artifact, await deps.repo.findProposal(source.proposal_id), deps, policy);
  const base = (await deps.repo.findVersion(artifact.id, proposal.baseVersion)) ?? null;
  if (side === 'base' && !base) {
    throw new ServiceError(
      404,
      'source_pruned',
      `Version ${proposal.baseVersion}, the proposal's base, no longer exists; the live content is never substituted.`,
      { reason: 'pruned', proposal_id: proposal.id, base_version: proposal.baseVersion },
    );
  }
  if (base) {
    assertExactDigest('Proposal base version', base.contentSha256, base.content, base.files, {
      artifact: artifact.slug,
      version: base.version,
      proposal_id: proposal.id,
    });
  }
  assertExactDigest('Proposal staged payload', proposal.contentSha256, proposal.content, proposal.files, {
    artifact: artifact.slug,
    proposal_id: proposal.id,
  });
  const snapshot = proposalRenderSnapshot(artifact, proposal, side, base);
  const declaredCapabilities = side === 'base' ? (base?.capabilities ?? []) : (base?.capabilities ?? artifact.capabilities);
  const primary: ResolvedInspectionSnapshot = {
    provenance: {
      source_kind: 'proposal',
      artifact: artifact.slug,
      proposal_id: proposal.id,
      proposal_side: side,
      base_version: proposal.baseVersion,
      content_sha256: snapshot.contentSha256,
    },
    type: snapshot.type,
    title: snapshot.title || artifact.title || null,
    language: snapshot.language ?? null,
    content: snapshot.content,
    files: snapshot.files,
    compiledJs: snapshot.compiledJs,
    capabilities: declaredCapabilities,
    artifactId: artifact.id,
  };
  return {
    kind: 'proposal',
    source: { ...source, side },
    primary,
    artifact,
    proposal,
    fingerprint: {
      sourceKind: 'proposal',
      artifactId: artifact.id,
      slug: artifact.slug,
      version: null,
      proposalId: proposal.id,
      proposalSide: side,
      proposalStatus: proposal.status,
      baseVersion: proposal.baseVersion,
      contentSha256: snapshot.contentSha256,
      compareVersion: null,
      compareContentSha256: null,
      baseContentSha256: base?.contentSha256 ?? null,
      draftInputSha256: null,
    },
  };
}

async function resolveDraftSource(
  actor: Actor,
  source: Extract<InspectSource, { kind: 'draft' }>,
  deps: InspectionSourceDeps,
): Promise<ResolvedInspectionSource> {
  assertDraftAuthority(actor);
  const prepare = deps.prepareAndScan;
  if (!deps.artifacts && !prepare) {
    throw new ServiceError(
      503,
      'inspector_unavailable',
      'Inspection draft validation is not configured on this server.',
      { reason: 'isolation' },
    );
  }
  // Standalone drafts cannot carry a language field; code drafts render as plain text.
  const language = source.type === MIME.CODE ? 'text' : null;
  const input = {
    content: source.files ? null : (source.content ?? null),
    files: source.files ?? null,
    capabilities: [],
  };
  const prepared = deps.artifacts
    ? await deps.artifacts.prepareAndScan(actor, null, source.type, language, input)
    : await prepare!(actor, null, source.type, language, input);
  assertExactDigest('Prepared draft', prepared.contentSha256, prepared.content, prepared.files, {});
  const inputSha = draftInputSha256(source);
  const primary: ResolvedInspectionSnapshot = {
    provenance: {
      source_kind: 'draft',
      content_sha256: prepared.contentSha256,
    },
    type: source.type,
    title: null,
    language: prepared.language,
    content: prepared.content,
    files: prepared.files,
    compiledJs: prepared.compiledJs,
    capabilities: [],
    artifactId: null,
  };
  return {
    kind: 'draft',
    source,
    primary,
    fingerprint: {
      sourceKind: 'draft',
      artifactId: null,
      slug: null,
      version: null,
      proposalId: null,
      proposalSide: null,
      proposalStatus: null,
      baseVersion: null,
      contentSha256: prepared.contentSha256,
      compareVersion: null,
      compareContentSha256: null,
      baseContentSha256: null,
      draftInputSha256: inputSha,
    },
  };
}

/** Bind a disabled response without preparing a draft, loading version bodies or building a render. */
export async function unavailableInspectionPin(
  actor: Actor,
  { source, compare_version }: InspectionSourceInput,
  deps: { repo: Repo; policy: InspectionSourceDeps['policy'] },
): Promise<{ provenance: InspectProvenance; artifactId: string | null }> {
  if (source.kind === 'draft') {
    assertDraftAuthority(actor);
    return {
      artifactId: null,
      provenance: { source_kind: 'draft', content_sha256: contentSha256(source.content ?? null, source.files ?? null) },
    };
  }
  const { artifact, policy } = await authorizeArtifactRead(actor, source.artifact, deps, {
    history: source.kind === 'proposal' || source.version !== undefined || compare_version !== undefined,
  });
  if (source.kind === 'proposal') {
    const proposal = await authorizeProposal(actor, artifact, await deps.repo.findProposalPin(source.proposal_id), deps, policy);
    const side = source.side ?? 'staged';
    const base = side === 'base' ? await deps.repo.findVersionMetadata(artifact.id, proposal.baseVersion) : undefined;
    if (side === 'base' && !base) {
      throw new ServiceError(404, 'source_pruned', 'The proposal base is no longer available.', { reason: 'pruned' });
    }
    const digest = base?.contentSha256 ?? proposal.contentSha256;
    return { artifactId: artifact.id, provenance: {
      source_kind: 'proposal', artifact: artifact.slug, proposal_id: proposal.id, proposal_side: side,
      base_version: proposal.baseVersion, content_sha256: digest,
    } };
  }
  const version = await loadVersionMetadata(deps.repo, artifact, source.version ?? artifact.currentVersion, policy);
  if (compare_version === version.version) throw invalidRequest('compare_version must name a different version.');
  const compare = compare_version === undefined ? undefined : await loadVersionMetadata(deps.repo, artifact, compare_version, policy);
  return { artifactId: artifact.id, provenance: {
    source_kind: 'artifact', artifact: artifact.slug, version: version.version, content_sha256: version.contentSha256,
    ...(compare ? { compare_version: compare.version, compare_content_sha256: compare.contentSha256 } : {}),
  } };
}

/** Resolve one inspection source under current permissions and exact content digests. */
export async function resolveInspectionSource(
  actor: Actor,
  input: InspectSource | InspectionSourceInput,
  deps: InspectionSourceDeps,
): Promise<ResolvedInspectionSource> {
  const wrapped = isWrappedInput(input);
  const rawSource = wrapped ? input.source : input;
  const compareVersion = wrapped ? (input.compare_version ?? input.compareVersion) : undefined;
  const source = parseSource(rawSource);
  if (compareVersion !== undefined) {
    if (source.kind !== 'artifact') {
      throw invalidRequest('compare_version is only valid for published artifact sources.');
    }
    if (!Number.isInteger(compareVersion) || compareVersion <= 0) {
      throw invalidRequest('compare_version must be a positive integer.');
    }
  }
  if (source.kind === 'artifact') return resolveArtifactSource(actor, source, compareVersion, deps);
  if (source.kind === 'proposal') return resolveProposalSource(actor, source, deps);
  return resolveDraftSource(actor, source, deps);
}

export const resolveInspectSource = resolveInspectionSource;

/**
 * Re-check every authorization and exact-content invariant for a previously resolved source.
 * Throws without returning bytes when the caller lost access, the artifact/proposal/version was
 * removed or pruned, permissions tightened, or the stored payload digest drifted.
 */
export async function reauthorizeInspectionSource(
  actor: Actor,
  resolved: ResolvedInspectionSource,
  deps: Pick<InspectionSourceDeps, 'repo' | 'policy'>,
): Promise<void> {
  const fp = resolved.fingerprint;
  if (fp.sourceKind === 'draft') {
    assertDraftAuthority(actor);
    const draft = resolved.source.kind === 'draft' ? resolved.source : null;
    if (!draft) throw sourceChangedError('Standalone draft source is missing.');
    if (draftInputSha256(draft) !== fp.draftInputSha256 || resolved.primary.provenance.content_sha256 !== fp.contentSha256) {
      throw sourceChangedError('The standalone draft changed after it was resolved.');
    }
    assertExactDigest('Resolved draft', fp.contentSha256, resolved.primary.content, resolved.primary.files, {});
    return;
  }

  if (fp.sourceKind === 'artifact') {
    if (!fp.slug || fp.version === null || !fp.artifactId) throw sourceChangedError('Invalid resolved artifact source.');
    const history = resolved.source.kind === 'artifact' && resolved.source.version !== undefined
      ? true
      : fp.compareVersion !== null;
    const { artifact, policy } = await authorizeArtifactRead(actor, fp.slug, deps as InspectionSourceDeps, { history });
    if (artifact.id !== fp.artifactId) throw sourceChangedError('The artifact identity changed after resolution.');
    if (!history && fp.version !== artifact.currentVersion) {
      throw sourceChangedError('The current version changed during inspection.');
    }
    const version = await loadVersion(deps.repo as Repo, artifact, fp.version, policy);
    assertExactDigest('Published version', fp.contentSha256, version.content, version.files, {
      artifact: artifact.slug,
      version: version.version,
    });
    if (version.contentSha256 !== fp.contentSha256) {
      throw sourceChangedError('Published version digest changed after resolution.', {
        artifact: artifact.slug,
        version: version.version,
      });
    }
    if (resolved.primary.provenance.content_sha256 !== fp.contentSha256) {
      throw sourceChangedError('Resolved snapshot no longer matches its pinned digest.');
    }
    assertExactDigest('Resolved snapshot', fp.contentSha256, resolved.primary.content, resolved.primary.files, {
      artifact: artifact.slug,
      version: version.version,
    });
    if (fp.compareVersion !== null) {
      const compareVersion = await loadVersion(deps.repo as Repo, artifact, fp.compareVersion, policy);
      assertExactDigest('Compared version', fp.compareContentSha256 ?? compareVersion.contentSha256, compareVersion.content, compareVersion.files, {
        artifact: artifact.slug,
        version: compareVersion.version,
      });
      if (compareVersion.contentSha256 !== fp.compareContentSha256) {
        throw sourceChangedError('Compared version digest changed after resolution.', {
          artifact: artifact.slug,
          version: compareVersion.version,
        });
      }
      if (!resolved.compare) throw sourceChangedError('Compared snapshot is missing.');
      assertExactDigest('Resolved compared snapshot', fp.compareContentSha256 ?? '', resolved.compare.content, resolved.compare.files, {
        artifact: artifact.slug,
        version: compareVersion.version,
      });
    } else if (resolved.compare) {
      throw sourceChangedError('Unexpected compared snapshot.');
    }
    return reauthorizeAssets(deps.repo, artifact.id, fp.assets);
  }

  // Proposal side.
  if (!fp.slug || !fp.proposalId || !fp.proposalSide || fp.baseVersion === null || !fp.artifactId) {
    throw sourceChangedError('Invalid resolved proposal source.');
  }
  const { artifact, policy } = await authorizeArtifactRead(actor, fp.slug, deps as InspectionSourceDeps, { history: true });
  if (artifact.id !== fp.artifactId) throw sourceChangedError('The artifact identity changed after resolution.');
  const proposal = await authorizeProposal(actor, artifact, await deps.repo.findProposal(fp.proposalId), deps, policy);
  if (proposal.baseVersion !== fp.baseVersion) {
    throw sourceChangedError('The proposal base version changed after resolution.');
  }
  if (fp.proposalStatus !== null && proposal.status !== fp.proposalStatus) {
    throw sourceChangedError('The proposal was resolved or changed after it was resolved for inspection.');
  }
  // The resolved proposal row pins the staged payload independently of which side was
  // selected: on the `base` side the primary fingerprint is the base version's digest.
  if (resolved.proposal && proposal.contentSha256 !== resolved.proposal.contentSha256) {
    throw sourceChangedError('Proposal staged payload digest changed after resolution.');
  }
  assertExactDigest('Proposal staged payload', proposal.contentSha256, proposal.content, proposal.files, {
    artifact: artifact.slug,
    proposal_id: proposal.id,
  });
  const base = (await deps.repo.findVersion(artifact.id, fp.baseVersion)) ?? null;
  if (fp.proposalSide === 'base') {
    if (!base || base.contentSha256 !== fp.baseContentSha256) {
      throw new ServiceError(
        404,
        'source_pruned',
        `Version ${fp.baseVersion}, the proposal's base, is no longer available; the live content is never substituted.`,
        { reason: 'pruned', proposal_id: proposal.id, base_version: fp.baseVersion },
      );
    }
    assertExactDigest('Proposal base version', fp.baseContentSha256 ?? '', base.content, base.files, {
      artifact: artifact.slug,
      version: base.version,
    });
  } else if (base && fp.baseContentSha256 !== null) {
    if (base.contentSha256 !== fp.baseContentSha256) {
      throw sourceChangedError('Proposal base version changed after resolution.');
    }
    assertExactDigest('Proposal base version', fp.baseContentSha256, base.content, base.files, {
      artifact: artifact.slug,
      version: base.version,
    });
  }
  assertExactDigest('Resolved proposal snapshot', fp.contentSha256, resolved.primary.content, resolved.primary.files, {
    artifact: artifact.slug,
    proposal_id: proposal.id,
  });
  if (resolved.primary.provenance.content_sha256 !== fp.contentSha256) {
    throw sourceChangedError('Resolved proposal snapshot digest changed.');
  }
  await reauthorizeAssets(deps.repo, artifact.id, fp.assets);
}

export const reauthorizeInspectSource = reauthorizeInspectionSource;

async function reauthorizeAssets(repo: InspectionSourceDeps['repo'], artifactId: string, pins?: readonly ArtifactAsset[]): Promise<void> {
  if (!pins?.length) return;
  // One consistent read of the entire manifest, not a sequence of per-asset checks.
  const current = new Map((await repo.listAssets(artifactId)).map((row) => [row.id, row]));
  for (const pin of pins) assertPinnedAsset(pin, current.get(pin.id), artifactId);
}

function assertPinnedAsset(pin: ArtifactAsset, current: ArtifactAsset | undefined, artifactId: string): void {
  if (!current || pin.artifactId !== artifactId || current.artifactId !== artifactId || current.id !== pin.id ||
      current.sha256 !== pin.sha256 || current.bytes !== pin.bytes || current.mime !== pin.mime || current.filename !== pin.filename) {
    throw sourceChangedError('An inspection asset changed or was removed.');
  }
  if (current.scanState !== 'clean') {
    throw new ServiceError(403, 'asset_not_clean', 'An asset is no longer clean; inspection was refused.');
  }
}

function mimeOfPath(path: string): string {
  if (/\.png$/i.test(path)) return 'image/png';
  if (/\.jpe?g$/i.test(path)) return 'image/jpeg';
  if (/\.gif$/i.test(path)) return 'image/gif';
  if (/\.webp$/i.test(path)) return 'image/webp';
  if (/\.svg$/i.test(path)) return 'image/svg+xml';
  if (/\.css$/i.test(path)) return 'text/css';
  if (/\.html?$/i.test(path)) return 'text/html';
  if (/\.js$|\.mjs$/i.test(path)) return 'text/javascript';
  if (/\.woff2$/i.test(path)) return 'font/woff2';
  return 'application/octet-stream';
}

/**
 * Resolve the bounded, clean uploaded assets of the resolved artifact. Dirty/pending assets are
 * never read; non-clean URLs are handled (omitted) by the renderer. Reauthorizes before and
 * after reading so a revocation during blob reads fails closed without returning bytes.
 */
export async function loadInspectionAssets(
  actor: Actor,
  resolved: ResolvedInspectionSource,
  deps: Pick<InspectionSourceDeps, 'repo' | 'policy' | 'assets'>,
): Promise<Record<string, InspectAsset>> {
  await reauthorizeInspectionSource(actor, resolved, deps);
  const artifactId = resolved.primary.artifactId;
  if (!artifactId) return {};
  if (!deps.assets) {
    throw new ServiceError(
      503,
      'inspector_unavailable',
      'Inspection asset loading is not configured on this server.',
      { reason: 'isolation' },
    );
  }
  const clean = resolved.fingerprint.assets ?? (await deps.repo.listAssets(artifactId))
    .filter((asset) => asset.scanState === 'clean').map((asset) => ({ ...asset }));
  if (clean.length > MAX_INSPECT_FILES) {
    throw payloadTooLarge(
      `Artifact has ${clean.length} clean assets, exceeding the inspection limit of ${MAX_INSPECT_FILES} assets.`,
      { limit: MAX_INSPECT_FILES, observed: clean.length },
    );
  }
  const declaredBytes = clean.reduce((sum, asset) => sum + asset.bytes, 0);
  if (declaredBytes > MAX_INSPECT_ASSET_BYTES) {
    throw payloadTooLarge(
      `Artifact assets declare ${declaredBytes} bytes, exceeding the inspection limit of ${MAX_INSPECT_ASSET_BYTES} bytes.`,
      { limit: MAX_INSPECT_ASSET_BYTES, observed: declaredBytes },
    );
  }
  resolved.fingerprint.assets = clean;
  const assets: Record<string, InspectAsset> = {};
  let total = 0;
  for (const row of clean) {
    let read: { asset: ArtifactAsset; bytes: Uint8Array };
    try {
      read = await deps.assets.readForRender(row.id);
    } catch {
      throw new ServiceError(
        502,
        'asset_store_failed',
        'A clean asset could not be read for inspection.',
        { reason: 'unreadable_result' },
      );
    }
    assertPinnedAsset(row, read.asset, artifactId);
    const bytes = read.bytes;
    if (bytes.byteLength > MAX_INSPECT_ASSET_BYTES || total + bytes.byteLength > MAX_INSPECT_ASSET_BYTES) {
      throw payloadTooLarge(
        `Inspection assets exceed the limit of ${MAX_INSPECT_ASSET_BYTES} bytes.`,
        { limit: MAX_INSPECT_ASSET_BYTES, observed: total + bytes.byteLength },
      );
    }
    const digest = sha256Hex(bytes);
    if (digest !== row.sha256 || bytes.byteLength !== row.bytes) {
      throw new ServiceError(
        502,
        'asset_integrity_failed',
        'An asset blob digest does not match its recorded SHA-256 hash.',
      );
    }
    const mime = /^[a-z0-9][a-z0-9.+-]*\/[a-z0-9][a-z0-9.+-]*$/.test(read.asset.mime)
      ? read.asset.mime
      : mimeOfPath(read.asset.filename);
    total += bytes.byteLength;
    assets[read.asset.id] = {
      mime,
      data_base64: Buffer.from(bytes).toString('base64'),
      byte_length: bytes.byteLength,
      sha256: digest,
    };
  }
  await reauthorizeInspectionSource(actor, resolved, deps);
  return assets;
}

export const loadInspectAssets = loadInspectionAssets;

export { MAX_INSPECT_ASSET_BYTES, MAX_INSPECT_FILES };
