/**
 * Compact, permission-filtered handoff for agents (`curio://{slug}/handoff`).
 *
 * The handoff answers the question a fresh agent has before it reads a single byte of
 * artifact source: which immutable version is current, what work is outstanding, which files
 * are relevant, how the exact published version checked, and whether declared sources moved.
 * It is a *metadata* projection:
 *
 *  - the current version is loaded metadata-only (`findVersionMetadata`), and a bundle
 *    manifest is derived inside the repository from `files_json` alone, so content, compiled
 *    JS and proposal payloads never enter this service or the response;
 *  - review work reuses the exact predicates the review inbox and agent inbox already apply
 *    (effective role, folder/group grants, artifact scope, private/public restrictions,
 *    proposal lock), never the human-only inbox endpoint;
 *  - dependency freshness reuses `DependencyService.list`, so a source the caller may not
 *    read is absent rather than counted;
 *  - exact published check status reuses `BrowserCheckService.list` for the current version,
 *    so a run recorded on an older version is never reported as current;
 *  - every authored string (title, change note, file paths, edit notes, proposal titles,
 *    source titles) travels inside escaped `<untrusted_*>` JSON fences, while observed facts
 *    (version, hash, byte size, enums, timestamps, versions) stay outside them;
 *  - the whole text is bounded by `MAX_HANDOFF_TEXT_BYTES`; overflow is reported through
 *    `truncated` flags and targeted read hints, never silent.
 *
 * No audit row is written: the read is mutation-free and contains no artifact body (AC-8).
 */

import {
  canPerform,
  hasRole,
  hasScope,
  SCOPE,
  type Role,
} from '@curio/shared';
import type { AppConfig } from '../config.js';
import type { Actor } from '../context.js';
import type {
  ArtifactCheckRun,
  BrowserCheckStatus,
  BrowserCheckViewportOutcome,
  PendingEditRequest,
} from '../db/types.js';
import type {
  OpenProposalSummaryRow,
  Repo,
  VersionFileManifestEntry,
} from '../db/repo.js';
import { inboxAccessibleArtifact } from './agentInbox.js';
import { isCheckableType } from './browserChecks.js';
import type { DependencyService } from './dependencies.js';
import { ServiceError, accessDenied, notFound } from './errors.js';
import type { PolicyService } from './policy.js';
import { canReviewProposal, inboxRolesFor, resolveInboxViewer } from './reviewInbox.js';
import { assertCan, resolveAccess } from './sharing.js';

/** Hard cap on the serialized handoff text (UTF-8 bytes). */
export const MAX_HANDOFF_TEXT_BYTES = 24 * 1024;
/** Bundle paths delivered per handoff before the manifest is truncated. */
export const MAX_HANDOFF_MANIFEST_FILES = 40;
/** Open edit requests delivered per handoff. */
export const MAX_HANDOFF_EDIT_TASKS = 10;
/** Open proposals delivered per handoff. */
export const MAX_HANDOFF_PROPOSALS = 10;
/** Readable source pins delivered per handoff. */
export const MAX_HANDOFF_DEPENDENCIES = 10;
/** Longest authored title delivered unchanged. */
const MAX_HANDOFF_TITLE_CHARS = 200;
/** Longest authored note/excerpt/instruction delivered unchanged. */
const MAX_HANDOFF_NOTE_CHARS = 600;
/** Longest authored excerpt delivered unchanged. */
const MAX_HANDOFF_EXCERPT_CHARS = 300;
/** Longest source title delivered unchanged. */
const MAX_HANDOFF_SOURCE_TITLE_CHARS = 200;

export interface HandoffServiceDeps {
  repo: Repo;
  policy: PolicyService;
  dependencies: DependencyService;
  /** Checks availability follows the deployment flag; the version type decides applicability. */
  config: Pick<AppConfig, 'ARTIFACT_CHECKS_ENABLED'>;
}

/** Which sections lost items to the byte bound (each is also visible in the text). */
export interface HandoffTruncation {
  manifest: boolean;
  edit_tasks: boolean;
  proposals: boolean;
  dependencies: boolean;
  /** An authored field was clipped, or the serialized byte cap forced items out. */
  text: boolean;
}

export interface HandoffResource {
  /** Canonical resource URI, `curio://{slug}/handoff`. */
  uri: string;
  slug: string;
  version: number;
  content_sha256: string;
  role: Role | null;
  /** The complete bounded resource text (plain text with escaped untrusted fences). */
  text: string;
  /** `Buffer.byteLength(text, 'utf8')`, always `<= MAX_HANDOFF_TEXT_BYTES`. */
  bytes: number;
  truncated: HandoffTruncation;
}

export function handoffUri(slug: string): string {
  return `curio://${slug}/handoff`;
}

type ManifestEntry = VersionFileManifestEntry;

/** Candidate shape returned by the agent inbox's pending-edit query (author email is not used). */
type PendingEditCandidate = { request: PendingEditRequest; authorEmail: string | null };

interface EditTaskEntry {
  id: string;
  createdAt: number;
  anchorKind: string;
  anchor: unknown;
  instruction: string;
  excerpt: string;
}

interface ProposalEntry {
  id: string;
  baseVersion: number;
  stale: boolean;
  createdAt: number;
  byteSize: number;
  title: string;
  summary: string | null;
}

interface DependencyEntry {
  sourceSlug: string;
  sourceTitle: string;
  pinnedVersion: number;
  currentVersion: number;
  status: string;
  retained: boolean;
  diffUrl: string | null;
}

interface HandoffSections {
  title: string;
  changeNote: string | null;
  bundle: boolean;
  manifest: ManifestEntry[];
  /** Total bundle files when known; null once the repository-side page itself was capped. */
  manifestTotal: number | null;
  tasks: EditTaskEntry[];
  proposals: ProposalEntry[];
  dependencies: DependencyEntry[];
}

interface HandoffChecks {
  enabled: boolean;
  applicable: boolean;
  version: number;
  status: BrowserCheckStatus | null;
  latest: ArtifactCheckRun | null;
}

interface HandoffFacts {
  uri: string;
  slug: string;
  type: string;
  version: number;
  contentSha256: string;
  byteSize: number;
  role: Role | null;
  canReview: boolean;
  canPropose: boolean;
  workVisible: boolean;
  proposalLock: boolean;
  latestAt: number;
  checks: HandoffChecks;
}

/** Clip a single authored field to a code-point bound without splitting a surrogate pair. */
function clip(value: string | null, maxChars: number): { value: string | null; truncated: boolean } {
  if (value === null) return { value: null, truncated: false };
  const chars = [...value];
  if (chars.length <= maxChars) return { value, truncated: false };
  return { value: `${chars.slice(0, maxChars).join('')}…`, truncated: true };
}

/** JSON with `<`/`>` escaped, so no authored string can close a fence early. */
function escapedJson(payload: unknown): string {
  return JSON.stringify(payload, null, 2).replace(/</g, '\\u003c').replace(/>/g, '\\u003e');
}

function iso(ts: number): string {
  return new Date(ts).toISOString();
}

function anchorOf(row: PendingEditCandidate): unknown {
  try {
    return JSON.parse(row.request.anchorJson) as unknown;
  } catch {
    return { kind: 'unknown' };
  }
}

function anchorKind(anchor: unknown): string {
  if (anchor && typeof anchor === 'object' && 'kind' in anchor && typeof anchor.kind === 'string') {
    return anchor.kind.slice(0, 64);
  }
  return 'unknown';
}

function viewportLabel(value: BrowserCheckViewportOutcome): string {
  if (!value.error) return value.outcome;
  const position =
    value.error.line === null
      ? ''
      : `@${value.error.line}${value.error.column === null ? '' : `:${value.error.column}`}`;
  return `${value.outcome}(${value.error.category}${position})`;
}

function renderHandoff(
  facts: HandoffFacts,
  sections: HandoffSections,
  truncated: HandoffTruncation,
): string {
  const lines: string[] = [];
  lines.push(`curio handoff: ${facts.uri}`);
  lines.push(`slug: ${facts.slug}`);
  lines.push(`type: ${facts.type}`);
  lines.push(`version: ${facts.version}`);
  lines.push(`content_sha256: ${facts.contentSha256}`);
  lines.push(`byte_size: ${facts.byteSize}`);
  lines.push(`role: ${facts.role ?? 'none'}`);
  lines.push(`work_visible: ${facts.workVisible}`);
  lines.push(`can_review: ${facts.canReview}`);
  lines.push(`can_propose: ${facts.canPropose}`);
  lines.push(`proposal_lock: ${facts.proposalLock}`);
  lines.push(
    `latest_change: version=${facts.version} at=${iso(facts.latestAt)} note=${sections.changeNote === null ? 'none' : 'fenced'}`,
  );

  const manifestTotal =
    sections.manifestTotal === null
      ? `${MAX_HANDOFF_MANIFEST_FILES + 1}+`
      : String(sections.manifestTotal);
  lines.push(
    sections.bundle
      ? `manifest: bundle files=${manifestTotal} shown=${sections.manifest.length} truncated=${truncated.manifest}`
      : `manifest: single content (hash and size above)`,
  );

  if (sections.manifest.length > 0) {
    lines.push('<untrusted_artifact_manifest>');
    lines.push(
      escapedJson({
        files: sections.manifest.map((entry) => ({
          path: entry.path,
          bytes: entry.bytes,
          sha256: entry.sha256,
        })),
      }),
    );
    lines.push('</untrusted_artifact_manifest>');
  }

  const run = facts.checks.latest;
  lines.push(
    [
      `checks: enabled=${facts.checks.enabled}`,
      `applicable=${facts.checks.applicable}`,
      `version=${facts.checks.version}`,
      `status=${facts.checks.status ?? 'unchecked'}`,
      `checked_at=${run ? iso(run.recordedAt) : 'never'}`,
      run ? `desktop=${viewportLabel(run.desktop)}` : 'desktop=not_run',
      run ? `mobile=${viewportLabel(run.mobile)}` : 'mobile=not_run',
    ].join(' '),
  );

  if (sections.dependencies.length === 0) {
    lines.push(
      truncated.dependencies ? 'dependencies: omitted (truncated)' : 'dependencies: none readable',
    );
  } else {
    lines.push('dependencies:');
    for (const dependency of sections.dependencies) {
      lines.push(
        `  - source_slug=${dependency.sourceSlug} pinned_version=${dependency.pinnedVersion} current_version=${dependency.currentVersion} status=${dependency.status} retained=${dependency.retained}${
          dependency.diffUrl ? ` diff=${dependency.diffUrl}` : ''
        }`,
      );
    }
  }

  if (facts.workVisible) {
    if (sections.tasks.length === 0) {
      lines.push(truncated.edit_tasks ? 'edit_tasks: omitted (truncated)' : 'edit_tasks: none open');
    } else {
      lines.push('edit_tasks:');
      for (const task of sections.tasks) {
        lines.push(`  - id=${task.id} created_at=${iso(task.createdAt)} anchor=${task.anchorKind}`);
      }
    }
    if (sections.proposals.length === 0) {
      lines.push(
        truncated.proposals ? 'pending_proposals: omitted (truncated)' : 'pending_proposals: none open',
      );
    } else {
      lines.push('pending_proposals:');
      for (const proposal of sections.proposals) {
        lines.push(
          `  - id=${proposal.id} base_version=${proposal.baseVersion} stale=${proposal.stale} byte_size=${proposal.byteSize} created_at=${iso(proposal.createdAt)}`,
        );
      }
    }
  }

  if (
    truncated.manifest ||
    truncated.edit_tasks ||
    truncated.proposals ||
    truncated.dependencies ||
    truncated.text
  ) {
    lines.push(
      `truncated: manifest=${truncated.manifest} edit_tasks=${truncated.edit_tasks} proposals=${truncated.proposals} dependencies=${truncated.dependencies} text=${truncated.text}`,
    );
  }

  lines.push('hints:');
  lines.push(`  - curio_get(artifact: "${facts.slug}", version: ${facts.version}) for the exact pinned source.`);
  lines.push(`  - curio_get(artifact: "${facts.slug}", version: ${facts.version}, manifest: true) to page every bundle file.`);
  lines.push(`  - curio_get(artifact: "${facts.slug}", version: ${facts.version}, include_checks: true) for the full published check runs.`);
  if (facts.workVisible) {
    lines.push(`  - curio_get(artifact: "${facts.slug}", version: ${facts.version}, include_pending: true) for open edit tasks.`);
    lines.push(`  - curio_proposals_list(artifact: "${facts.slug}") for proposal details and diffs.`);
  }
  if (truncated.manifest) {
    lines.push('  - [curio: manifest truncated; the manifest read above continues past this page.]');
  }

  lines.push('<untrusted_artifact_handoff>');
  const authored: Record<string, unknown> = {
    title: sections.title,
    change_note: sections.changeNote,
    dependency_titles: sections.dependencies.map((dependency) => ({
      source_slug: dependency.sourceSlug,
      title: dependency.sourceTitle,
    })),
  };
  // Hidden review work is omitted entirely, not emitted as an empty array (a count).
  if (facts.workVisible) {
    authored.edit_tasks = sections.tasks.map((task) => ({
      id: task.id,
      anchor: task.anchor,
      instruction: task.instruction,
      excerpt: task.excerpt,
    }));
    authored.proposals = sections.proposals.map((proposal) => ({
      id: proposal.id,
      title: proposal.title,
      summary: proposal.summary,
    }));
  }
  lines.push(escapedJson(authored));
  lines.push('</untrusted_artifact_handoff>');
  return lines.join('\n');
}

/** Last-resort text when even every removable section is gone: still bounded and non-enumerating. */
function minimalHandoff(facts: HandoffFacts): string {
  return [
    `curio handoff: ${facts.uri}`,
    `slug: ${facts.slug}`,
    `version: ${facts.version}`,
    `content_sha256: ${facts.contentSha256}`,
    'truncated: text=true',
    `hints:`,
    `  - curio_get(artifact: "${facts.slug}", version: ${facts.version}) for the exact pinned source.`,
  ].join('\n');
}

export class HandoffService {
  constructor(private readonly deps: HandoffServiceDeps) {}

  /**
   * Read the bounded handoff for one artifact.
   *
   * Authorization is resolved afresh on every call (`resolveAccess`): a revoked grant,
   * expired artifact, removed credential scope, or public-link-only visitor fails closed
   * exactly like any other artifact read and never reveals whether the slug exists.
   */
  async read(actor: Actor, slug: string): Promise<HandoffResource> {
    // AI-3: an agent credential must hold the same scope the resource read requires. A human
    // browser session carries no token scopes and is authorized by its session cookie instead.
    if (actor.via === 'agent' && !hasScope(actor.scopes, SCOPE.READ)) {
      throw new ServiceError(
        403,
        'scope_required',
        'This credential lacks the "curio:read" scope required to read an artifact handoff.',
      );
    }
    if (!actor.userId) throw accessDenied();
    const signedIn = actor as Actor & { userId: string };
    if (actor.artifactScope && !actor.artifactScope.includes(slug)) throw accessDenied();

    const policy = await this.deps.policy.get();
    const access = await resolveAccess(this.deps.repo, actor, slug, { policy });
    assertCan(access, 'read', policy);
    // Handoff is a review surface: public-link visitors (who have no role) never see it.
    if (access.anonymous) throw accessDenied();
    const artifact = access.artifact;
    const now = Date.now();

    const viewer = await resolveInboxViewer(this.deps.repo, signedIn, now);
    const roles = await inboxRolesFor(this.deps.repo, viewer, [artifact], now);
    const role = roles.get(artifact.id) ?? access.role;
    // Work is contributor+ only: a viewer (or a workspace-template reader) may read the
    // artifact but must not receive edit instructions, proposal titles or review hints.
    const workVisible = inboxAccessibleArtifact(artifact, actor, now) && hasRole(role, 'contributor');
    // A read-only token cannot exercise review/write tools even when the human behind it owns
    // the artifact; the flags mirror the credential, not the role alone.
    const credentialCanWrite = actor.via !== 'agent' || hasScope(actor.scopes, SCOPE.WRITE);

    const versionMeta = await this.deps.repo.findVersionMetadata(artifact.id, artifact.currentVersion);
    if (!versionMeta) throw notFound('Artifact version not found.');
    const checksEnabled = this.deps.config.ARTIFACT_CHECKS_ENABLED;
    const checksApplicable = isCheckableType(versionMeta.type);

    const [manifestFiles, dependencyView, taskRows, proposalRows, checkRuns] = await Promise.all([
      this.deps.repo.findVersionFileManifest(
        artifact.id,
        artifact.currentVersion,
        MAX_HANDOFF_MANIFEST_FILES + 1,
      ),
      this.deps.dependencies.list(actor, slug, MAX_HANDOFF_DEPENDENCIES + 1),
      workVisible
        ? this.deps.repo.listOpenPendingEditsForArtifacts(
            [artifact.id],
            0,
            MAX_HANDOFF_EDIT_TASKS + 1,
          )
        : Promise.resolve([] as PendingEditCandidate[]),
      workVisible
        ? this.deps.repo.listOpenProposalSummaries(artifact.id, MAX_HANDOFF_PROPOSALS + 1)
        : Promise.resolve([] as OpenProposalSummaryRow[]),
      // Exact version, newest first, one row: never the artifact's whole check history and
      // never the version payload (`BrowserCheckService.list` loads both).
      checksEnabled && checksApplicable
        ? this.deps.repo.listLatestCheckRunsForVersion(artifact.id, artifact.currentVersion, 1)
        : Promise.resolve([] as ArtifactCheckRun[]),
    ]);
    const latestCheck = checkRuns[0] ?? null;
    const checks: HandoffChecks = {
      enabled: checksEnabled,
      applicable: checksApplicable,
      version: versionMeta.version,
      status: latestCheck?.status ?? null,
      latest: latestCheck,
    };

    const truncated: HandoffTruncation = {
      manifest: false,
      edit_tasks: false,
      proposals: false,
      dependencies: false,
      text: false,
    };

    const title = clip(artifact.title, MAX_HANDOFF_TITLE_CHARS);
    const changeNote = clip(versionMeta.changeNote, MAX_HANDOFF_NOTE_CHARS);
    if (title.truncated || changeNote.truncated) truncated.text = true;

    const bundle = manifestFiles !== null && manifestFiles !== undefined;
    const manifestAll = bundle ? manifestFiles : [];
    // The repository page is capped at MAX+1, so a full page means more files exist than shown.
    const manifestTotal = bundle
      ? manifestAll.length > MAX_HANDOFF_MANIFEST_FILES
        ? null
        : manifestAll.length
      : null;
    const manifest = manifestAll.slice(0, MAX_HANDOFF_MANIFEST_FILES);
    if (manifestAll.length > MAX_HANDOFF_MANIFEST_FILES) truncated.manifest = true;

    const tasks: EditTaskEntry[] = [];
    for (const row of taskRows.slice(0, MAX_HANDOFF_EDIT_TASKS)) {
      const instruction = clip(row.request.instruction, MAX_HANDOFF_NOTE_CHARS);
      const excerpt = clip(row.request.excerpt, MAX_HANDOFF_EXCERPT_CHARS);
      if (instruction.truncated || excerpt.truncated) truncated.text = true;
      const anchor = anchorOf(row);
      tasks.push({
        id: row.request.id,
        createdAt: row.request.createdAt,
        anchorKind: anchorKind(anchor),
        anchor,
        instruction: instruction.value ?? '',
        excerpt: excerpt.value ?? '',
      });
    }
    if (taskRows.length > MAX_HANDOFF_EDIT_TASKS) truncated.edit_tasks = true;

    const proposals: ProposalEntry[] = [];
    for (const row of proposalRows.slice(0, MAX_HANDOFF_PROPOSALS)) {
      const proposalTitle = clip(row.title, MAX_HANDOFF_TITLE_CHARS);
      const summary = clip(row.summary, MAX_HANDOFF_NOTE_CHARS);
      if (proposalTitle.truncated || summary.truncated) truncated.text = true;
      proposals.push({
        id: row.id,
        baseVersion: row.baseVersion,
        stale: row.baseVersion < artifact.currentVersion,
        createdAt: row.createdAt,
        byteSize: row.byteSize,
        title: proposalTitle.value ?? '',
        summary: summary.value,
      });
    }
    if (proposalRows.length > MAX_HANDOFF_PROPOSALS) truncated.proposals = true;

    const dependencies: DependencyEntry[] = [];
    for (const dependency of dependencyView.dependencies.slice(0, MAX_HANDOFF_DEPENDENCIES)) {
      const sourceTitle = clip(dependency.source.title, MAX_HANDOFF_SOURCE_TITLE_CHARS);
      if (sourceTitle.truncated) truncated.text = true;
      dependencies.push({
        sourceSlug: dependency.source.slug,
        sourceTitle: sourceTitle.value ?? '',
        pinnedVersion: dependency.pinned_version,
        currentVersion: dependency.source.current_version,
        status: dependency.status,
        retained: dependency.pinned_version_retained,
        diffUrl: dependency.diff_url,
      });
    }
    if (dependencyView.dependencies.length > MAX_HANDOFF_DEPENDENCIES) truncated.dependencies = true;

    const facts: HandoffFacts = {
      uri: handoffUri(artifact.slug),
      slug: artifact.slug,
      type: versionMeta.type,
      version: versionMeta.version,
      contentSha256: versionMeta.contentSha256,
      byteSize: versionMeta.byteSize,
      role,
      canReview: workVisible && credentialCanWrite && canReviewProposal(artifact, role),
      canPropose:
        workVisible &&
        credentialCanWrite &&
        canPerform(role, 'propose', { editorsCanInvite: policy.POLICY_EDITORS_CAN_INVITE }),
      workVisible,
      proposalLock: artifact.agentProposalLock,
      latestAt: versionMeta.createdAt,
      checks,
    };
    const sections: HandoffSections = {
      title: title.value ?? '',
      changeNote: changeNote.value,
      bundle,
      manifest,
      manifestTotal,
      tasks,
      proposals,
      dependencies,
    };

    // Enforce the serialized byte cap by dropping the least critical visible items first,
    // marking exactly what disappeared. The header and exact version facts always survive.
    for (;;) {
      const text = renderHandoff(facts, sections, truncated);
      if (Buffer.byteLength(text, 'utf8') <= MAX_HANDOFF_TEXT_BYTES) {
        return {
          uri: facts.uri,
          slug: facts.slug,
          version: facts.version,
          content_sha256: facts.contentSha256,
          role,
          text,
          bytes: Buffer.byteLength(text, 'utf8'),
          truncated,
        };
      }
      if (sections.proposals.length > 0) {
        sections.proposals = sections.proposals.slice(0, -1);
        truncated.proposals = true;
        truncated.text = true;
        continue;
      }
      if (sections.tasks.length > 0) {
        sections.tasks = sections.tasks.slice(0, -1);
        truncated.edit_tasks = true;
        truncated.text = true;
        continue;
      }
      if (sections.dependencies.length > 0) {
        sections.dependencies = sections.dependencies.slice(0, -1);
        truncated.dependencies = true;
        truncated.text = true;
        continue;
      }
      if (sections.manifest.length > 0) {
        sections.manifest = sections.manifest.slice(0, -1);
        truncated.manifest = true;
        truncated.text = true;
        continue;
      }
      if (sections.changeNote !== null) {
        const shorter = clip(sections.changeNote, 120).value;
        // Drop the note entirely when clipping no longer shrinks it, so the loop always ends.
        sections.changeNote = shorter === sections.changeNote ? null : shorter;
        truncated.text = true;
        continue;
      }
      const fallback = minimalHandoff(facts);
      return {
        uri: facts.uri,
        slug: facts.slug,
        version: facts.version,
        content_sha256: facts.contentSha256,
        role,
        text: fallback,
        bytes: Buffer.byteLength(fallback, 'utf8'),
        truncated: { ...truncated, text: true },
      };
    }
  }
}
