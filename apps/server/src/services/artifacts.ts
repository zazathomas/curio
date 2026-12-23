/**
 * Artifact lifecycle service (LC-1..LC-5, CM-1..CM-6, VS-1..VS-3).
 *
 * Both REST routes and MCP tool handlers call these functions (AI-8); no validation,
 * authorization, or writes are duplicated in route handlers.
 *
 * This class is the stable dependency-injection facade. Behavior lives in cohesive modules
 * that share one per-service `ArtifactContext`:
 * - `artifacts/reads.ts` — authorization and view construction
 * - `artifacts/publishing.ts` — payload validation, sanitization, scans
 * - `artifacts/mutations.ts` — versioned writes and their post-commit effects
 * - `artifacts/library.ts` — metadata settings and template copies
 * - `artifacts/versions.ts` — version budget and rolling prune
 *
 * The facade owns the late-wired hooks so `index.ts` wiring stays unchanged, and modules only
 * ever see the same guarded write path. Nothing here is module-level state.
 */

import type { ArtifactSummaryRow } from '../db/repo.js';
import type { Artifact, ArtifactVersion } from '../db/types.js';
import type { Actor } from '../context.js';
import type {
  Capability,
  CreateArtifactInput,
  ListQuery,
  PatchArtifactInput,
  UpdateArtifactInput,
} from '@curio/shared';
import { createArtifactContext, createArtifactHooks, emitPublished, type ArtifactContext, type ArtifactHooks } from './artifacts/context.js';
import { ArtifactLibrary } from './artifacts/library.js';
import { ArtifactMutations } from './artifacts/mutations.js';
import { ArtifactPublishing } from './artifacts/publishing.js';
import { ArtifactReads, buildDiff, type DiffResult } from './artifacts/reads.js';
import {
  type ArtifactServiceDeps,
  type ArtifactView,
  type BacklinkSyncer,
  type CapabilityGate,
  type CreateResult,
  type DeleteGate,
  type ForkResult,
  type PatchResult,
  type PreparedPayload,
  type ProposalRouter,
  type PublishObserver,
  type PublishedVersionEvent,
  type PublishWarning,
  type UpdateResult,
  type VersionPayload,
  type VersionObserver,
  type VersionView,
  type WriteOptions,
} from './artifacts/types.js';
import type { PolicyValues } from './policy.js';

export * from './artifacts/types.js';

export class ArtifactService {
  private readonly hooks: ArtifactHooks;
  private readonly ctx: ArtifactContext;
  private readonly reads: ArtifactReads;
  private readonly publishing: ArtifactPublishing;
  private readonly mutations: ArtifactMutations;
  private readonly library: ArtifactLibrary;

  constructor(deps: ArtifactServiceDeps) {
    const hooks = createArtifactHooks();
    this.hooks = hooks;
    this.ctx = createArtifactContext(deps, hooks);
    this.reads = new ArtifactReads(this.ctx);
    this.publishing = new ArtifactPublishing(this.ctx);
    this.mutations = new ArtifactMutations(this.ctx, this.publishing);
    this.library = new ArtifactLibrary(this.ctx, this.publishing);
  }

  get repo() {
    return this.ctx.repo;
  }

  get policy() {
    return this.ctx.policy;
  }

  get broker() {
    return this.ctx.broker;
  }

  /* ----------------------------- late wiring ---------------------------- */

  setBacklinkSyncer(syncer: BacklinkSyncer): void {
    this.hooks.backlinkSyncer = syncer;
  }

  setProposalRouter(router: ProposalRouter): void {
    this.hooks.proposalRouter = router;
  }

  setVersionObserver(observer: VersionObserver): void {
    this.hooks.versionObserver = observer;
  }

  /** Optional post-publish observer (automatic visual inspection); must not block writes. */
  setPublishObserver(observer: PublishObserver): void {
    this.hooks.publishObserver = observer;
  }

  /** Emit a committed publication event to the wired observer (fire-and-forget). */
  notifyPublished(event: PublishedVersionEvent): void {
    emitPublished(this.ctx, event);
  }

  /** Wired by the confirmation service in Milestone 5 (HL-2 delete-with-grantees). */
  setDeleteGate(gate: DeleteGate): void {
    this.hooks.deleteGate = gate;
  }

  /** Wired by the confirmation service in Milestone 5 (RT-5 privileged capabilities). */
  setCapabilityGate(gate: CapabilityGate): void {
    this.hooks.capabilityGate = gate;
  }

  /** RT-7: validate declared connector tools against enabled connectors at publish time. */
  setConnectorToolsValidator(validator: (tools: string[]) => Promise<void>): void {
    this.hooks.connectorToolsValidator = validator;
  }

  /* ----------------------------- publishing ----------------------------- */

  /** Validate, size-check, transpile and sanitize a version payload. */
  preparePayload(
    type: string,
    language: string | null,
    input: VersionPayload,
    policy: PolicyValues,
  ): Promise<PreparedPayload> {
    return this.publishing.preparePayload(type, language, input, policy);
  }

  /** M24: validate and scan a candidate payload without writing anything. */
  prepareAndScan(
    actor: Actor,
    artifact: Artifact | null,
    type: string,
    language: string | null,
    input: VersionPayload,
  ): Promise<PreparedPayload & { warnings: PublishWarning[] }> {
    return this.publishing.prepareAndScan(actor, artifact, type, language, input);
  }

  /* -------------------------------- write ------------------------------- */

  create(actor: Actor, input: CreateArtifactInput, idempotencyKey?: string): Promise<CreateResult> {
    return this.mutations.create(actor, input, idempotencyKey);
  }

  update(
    actor: Actor,
    slug: string,
    input: UpdateArtifactInput,
    options: WriteOptions = {},
  ): Promise<UpdateResult> {
    return this.mutations.update(actor, slug, input, options);
  }

  patch(
    actor: Actor,
    slug: string,
    input: PatchArtifactInput,
    options: WriteOptions = {},
  ): Promise<PatchResult> {
    return this.mutations.patch(actor, slug, input, options);
  }

  restore(
    actor: Actor,
    slug: string,
    input: { version: number; change_note?: string | undefined },
    options: WriteOptions = {},
  ): Promise<UpdateResult> {
    return this.mutations.restore(actor, slug, input, options);
  }

  fork(
    actor: Actor,
    slug: string,
    input: { title?: string | undefined; icon?: string | undefined; description?: string | undefined } = {},
    idempotencyKey?: string,
  ): Promise<ForkResult> {
    return this.mutations.fork(actor, slug, input, idempotencyKey);
  }

  duplicate(
    actor: Actor,
    slug: string,
    input: { title?: string | undefined; icon?: string | undefined; description?: string | undefined } = {},
  ): ReturnType<ArtifactMutations['duplicate']> {
    return this.mutations.duplicate(actor, slug, input);
  }

  commitCollabSnapshot(
    artifact: Artifact,
    snapshot: {
      content: string;
      capabilities: Capability[];
      changeNote: string;
      createdBy: string | null;
      createdVia: string;
      actorType: 'human' | 'agent' | 'system';
    },
  ): Promise<number | null> {
    return this.mutations.commitCollabSnapshot(artifact, snapshot);
  }

  remove(
    actor: Actor,
    slug: string,
    options: { permanent?: boolean; skipDeleteGate?: boolean } = {},
  ): ReturnType<ArtifactMutations['remove']> {
    return this.mutations.remove(actor, slug, options);
  }

  download(
    actor: Actor,
    slug: string,
    options: { version?: number | undefined } = {},
  ): Promise<{ filename: string; contentType: string; body: Uint8Array; bundling: boolean }> {
    return this.mutations.download(actor, slug, options);
  }

  /** Label used in audit entries and emails. */
  kindLabel(type: string): string {
    return this.mutations.kindLabel(type);
  }

  /* -------------------------------- read -------------------------------- */

  get(
    actor: Actor,
    slug: string,
    options: {
      version?: number | undefined;
      includeContent?: boolean;
      includeComments?: boolean;
    } = {},
  ): Promise<ArtifactView> {
    return this.reads.get(actor, slug, options);
  }

  /** Gallery-identical thumbnail summary for one artifact (Share view preview; web only). */
  preview(actor: Actor, slug: string): ReturnType<ArtifactReads['preview']> {
    return this.reads.preview(actor, slug);
  }

  list(actor: Actor, query: ListQuery): Promise<{ items: ArtifactSummaryRow[]; nextCursor: string | null; total?: number }> {
    return this.reads.list(actor, query);
  }

  versions(actor: Actor, slug: string): Promise<{ artifact: Artifact; versions: VersionView[] }> {
    return this.reads.versions(actor, slug);
  }

  diff(actor: Actor, slug: string, from: number, to?: number): Promise<DiffResult> {
    return this.reads.diff(actor, slug, from, to);
  }

  buildDiff(fromVersion: ArtifactVersion, toVersion: ArtifactVersion): DiffResult {
    return buildDiff(fromVersion, toVersion);
  }

  /** Authorize and load the exact version payload used to build a render document. */
  loadForRender(
    actor: Actor,
    slug: string,
    version?: number | undefined,
  ): Promise<{ artifact: Artifact; version: ArtifactVersion }> {
    return this.reads.loadForRender(actor, slug, version);
  }

  /* ------------------------------- library ------------------------------ */

  star(actor: Actor, slug: string, starred: boolean): Promise<{ slug: string; starred: boolean }> {
    return this.library.star(actor, slug, starred);
  }

  setTags(actor: Actor, slug: string, tags: string[]): Promise<{ slug: string; tags: string[] }> {
    return this.library.setTags(actor, slug, tags);
  }

  setFolder(
    actor: Actor,
    slug: string,
    folderId: string | null,
  ): Promise<{ slug: string; folder_id: string | null }> {
    return this.library.setFolder(actor, slug, folderId);
  }

  setForkingDisabled(
    actor: Actor,
    slug: string,
    disabled: boolean,
  ): Promise<{ slug: string; forking_disabled: boolean }> {
    return this.library.setForkingDisabled(actor, slug, disabled);
  }

  setExpiry(
    actor: Actor,
    slug: string,
    input: { expires_in_hours?: number | null | undefined; expires_at?: number | null | undefined },
  ): Promise<{ slug: string; expires_at: number | null }> {
    return this.library.setExpiry(actor, slug, input);
  }

  setFocusModeDefault(actor: Actor, slug: string, enabled: boolean): Promise<{ focus_mode_default: boolean }> {
    return this.library.setFocusModeDefault(actor, slug, enabled);
  }

  setMaxVersions(
    actor: Actor,
    slug: string,
    maxVersions: number | null,
    options: { truncate?: boolean; expectedVersions?: number[] } = {},
  ): ReturnType<ArtifactLibrary['setMaxVersions']> {
    return this.library.setMaxVersions(actor, slug, maxVersions, options);
  }

  markTemplate(
    actor: Actor,
    slug: string,
    input: {
      is_template: boolean;
      category?: string | null | undefined;
      visibility?: 'workspace' | 'shared' | undefined;
    },
  ): ReturnType<ArtifactLibrary['markTemplate']> {
    return this.library.markTemplate(actor, slug, input);
  }

  saveAsTemplate(
    actor: Actor,
    slug: string,
    input: {
      title?: string | undefined;
      category?: string | null | undefined;
      visibility?: 'workspace' | 'shared' | undefined;
    } = {},
  ): ReturnType<ArtifactLibrary['saveAsTemplate']> {
    return this.library.saveAsTemplate(actor, slug, input);
  }

  instantiate(
    actor: Actor,
    slug: string,
    input: { title?: string | undefined; icon?: string | undefined; description?: string | undefined } = {},
  ): ReturnType<ArtifactLibrary['instantiate']> {
    return this.library.instantiate(actor, slug, input);
  }
}
