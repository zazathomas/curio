/**
 * Proposal preview documents (M24): the exact base version and the exact staged payload of a
 * proposal, each rendered in the sandbox for side-by-side review.
 *
 * A preview is a read-only view of two immutable snapshots. It never grants sandbox
 * capabilities (`capabilities` is always empty and `byok_allowed` always false, whatever the
 * base version declares), it never publishes or resolves anything, and it never substitutes
 * the artifact's live content for a base version that has been pruned.
 *
 * Both delivery modes work like an ordinary render: RENDER_ORIGIN serves the document from
 * `/r/:slug/p/:proposal/:side/:token/` so relative bundle URLs resolve naturally, and the
 * srcdoc fallback returns the assembled document with bundle resources addressed through
 * `/api/v1/render/:slug/p/:proposal/:side/:token/<file>` (inert bytes on BASE_URL, never
 * navigable HTML). Uploaded assets keep the signed `/assets/*` URLs of version renders.
 *
 * The token (`issueProposalRenderToken`) is bound to purpose, slug, proposal id, side, base
 * version and the SHA-256 of the exact payload served, so it cannot be replayed against
 * another proposal, the other side, another artifact, a version route, or different bytes.
 *
 * Builder interface for the authenticated API route: authorize the caller exactly like
 * `ProposalService.diff`, load the proposal and its base version, then call
 * `buildProposalRenderDocument({ config, policy, artifact, proposal, side, base, assetIds })`.
 */

import type { AppConfig } from '../config.js';
import type { Artifact, ArtifactVersion, EditProposal } from '../db/types.js';
import type { Repo } from '../db/repo.js';
import {
  buildOriginDocument,
  buildRenderDocument,
  issueProposalRenderToken,
  type ProposalRenderBinding,
  type ProposalRenderSide,
} from './render.js';
import type { PolicyValues } from './policy.js';
import { notFound } from './errors.js';

export { PROPOSAL_RENDER_SIDES, isProposalRenderSide, type ProposalRenderSide } from './render.js';

/** Identifying fields of the proposal's artifact; `title`/`type` backfill the staged snapshot's metadata. */
export type ProposalRenderArtifact = Pick<Artifact, 'id' | 'slug' | 'title' | 'type'>;

export interface ProposalRenderInput {
  config: AppConfig;
  policy: PolicyValues;
  artifact: ProposalRenderArtifact;
  proposal: EditProposal;
  side: ProposalRenderSide;
  /** The immutable base version; required for the `base` side, optional metadata for `staged`. */
  base: ArtifactVersion | null;
  /** The artifact's clean asset ids (`cleanAssetIds`); only these get signed URLs. */
  assetIds?: ReadonlySet<string>;
}

export interface ProposalRenderResult {
  mode: 'origin' | 'srcdoc';
  /** RENDER_ORIGIN iframe source (origin mode). */
  src?: string;
  /** Assembled document for `<iframe sandbox="allow-scripts" srcdoc>` (srcdoc mode). */
  html?: string;
  side: ProposalRenderSide;
  proposal_id: string;
  base_version: number;
  /** SHA-256 of the exact payload this document serves. */
  content_sha256: string;
  type: string;
  /** Always empty: a preview grants no sandbox capabilities. */
  capabilities: [];
  /** Always false: a preview never carries a viewer-supplied model key. */
  byok_allowed: false;
}

/**
 * The exact payload one side serves, shaped like the version the render pipeline expects.
 * `base` is the immutable base version with its capabilities removed; `staged` is the
 * proposal's own payload. The artifact's live content is never read.
 */
export function proposalRenderSnapshot(
  artifact: ProposalRenderArtifact,
  proposal: EditProposal,
  side: ProposalRenderSide,
  base: ArtifactVersion | null,
): ArtifactVersion {
  if (side === 'base') {
    if (!base) throw notFound('The proposal base version no longer exists.');
    return { ...base, capabilities: [] };
  }
  return {
    id: proposal.id,
    artifactId: proposal.artifactId,
    version: proposal.baseVersion,
    title: base?.title || artifact.title,
    type: base?.type ?? artifact.type,
    language: base?.language ?? null,
    content: proposal.content,
    files: proposal.files,
    compiledJs: proposal.compiledJs,
    contentSha256: proposal.contentSha256,
    byteSize: proposal.byteSize,
    capabilities: [],
    changeNote: proposal.summary,
    createdBy: proposal.authorId,
    createdVia: proposal.authorVia,
    sessionId: null,
    createdAt: proposal.createdAt,
  };
}

/** Fields the preview token is bound to for one side: derived from the proposal and the exact payload. */
export function proposalRenderBinding(
  artifact: Pick<Artifact, 'slug'>,
  proposal: Pick<EditProposal, 'id' | 'baseVersion'>,
  side: ProposalRenderSide,
  snapshot: Pick<ArtifactVersion, 'contentSha256'>,
): ProposalRenderBinding {
  return {
    slug: artifact.slug,
    proposalId: proposal.id,
    side,
    baseVersion: proposal.baseVersion,
    contentSha256: snapshot.contentSha256,
  };
}

/** Absolute URL prefix for `app.js` and bundle files of one proposal side (no trailing slash). */
export function proposalResourceBase(
  config: AppConfig,
  binding: Pick<ProposalRenderBinding, 'slug' | 'proposalId' | 'side'>,
  token: string,
): string {
  const root = config.renderOrigin ? `${config.renderOrigin}/r` : `${new URL(config.baseUrl).origin}/api/v1/render`;
  return `${root}/${binding.slug}/p/${binding.proposalId}/${binding.side}/${token}`;
}

function renderInput(input: ProposalRenderInput, snapshot: ArtifactVersion, token: string): Parameters<typeof buildRenderDocument>[0] {
  const binding = proposalRenderBinding(input.artifact, input.proposal, input.side, snapshot);
  return {
    config: input.config,
    policy: input.policy,
    artifact: input.artifact,
    version: snapshot,
    token,
    resourceBase: proposalResourceBase(input.config, binding, token),
    ...(input.assetIds ? { assetIds: input.assetIds } : {}),
  };
}

/** Build the preview descriptor for one proposal side in whichever mode is configured. */
export function buildProposalRenderDocument(input: ProposalRenderInput): ProposalRenderResult {
  const snapshot = proposalRenderSnapshot(input.artifact, input.proposal, input.side, input.base);
  const binding = proposalRenderBinding(input.artifact, input.proposal, input.side, snapshot);
  const token = issueProposalRenderToken(input.config.sessionSecret, binding);
  const meta: Pick<
    ProposalRenderResult,
    'side' | 'proposal_id' | 'base_version' | 'content_sha256' | 'type' | 'capabilities' | 'byok_allowed'
  > = {
    side: input.side,
    proposal_id: input.proposal.id,
    base_version: input.proposal.baseVersion,
    content_sha256: snapshot.contentSha256,
    type: snapshot.type,
    capabilities: [],
    byok_allowed: false,
  };
  if (input.config.renderOrigin) {
    return { mode: 'origin', src: `${proposalResourceBase(input.config, binding, token)}/`, ...meta };
  }
  return { mode: 'srcdoc', html: buildRenderDocument(renderInput(input, snapshot, token)).html, ...meta };
}

/** Shell document served from RENDER_ORIGIN (`/r/:slug/p/:proposal/:side/:token/`) for an already-verified token. */
export function buildProposalOriginDocument(
  input: ProposalRenderInput & { token: string },
): string {
  const snapshot = proposalRenderSnapshot(input.artifact, input.proposal, input.side, input.base);
  return buildOriginDocument(renderInput(input, snapshot, input.token));
}

export interface ProposalRenderSource {
  artifact: Artifact;
  proposal: EditProposal;
  /** The immutable base version, or null once it has been pruned (never the live content). */
  base: ArtifactVersion | null;
  /** The exact payload for `side`; its `contentSha256` completes the token binding. */
  snapshot: ArtifactVersion;
}

/**
 * Resolve everything a token-gated proposal route needs for one side. Answers null — uniformly —
 * when the slug, the proposal, or (for the `base` side) the immutable base version is missing,
 * so the route fails closed without revealing which of them was absent. The caller verifies the
 * token against `proposalRenderBinding(source.artifact, source.proposal, side, source.snapshot)`
 * before serving anything.
 */
export async function loadProposalRenderSource(
  repo: Pick<Repo, 'findArtifactBySlug' | 'findProposal' | 'findVersion'>,
  slug: string,
  proposalId: string,
  side: ProposalRenderSide,
): Promise<ProposalRenderSource | null> {
  const artifact = await repo.findArtifactBySlug(slug);
  if (!artifact) return null;
  const proposal = await repo.findProposal(proposalId);
  if (!proposal || proposal.artifactId !== artifact.id) return null;
  const base = (await repo.findVersion(artifact.id, proposal.baseVersion)) ?? null;
  if (side === 'base' && !base) return null;
  return { artifact, proposal, base, snapshot: proposalRenderSnapshot(artifact, proposal, side, base) };
}
