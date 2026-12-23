/**
 * Typed client for `/api/v1/*`. Every request is same-origin; cookies are sent by the browser.
 */

import type { PdfExportOptions } from '@curio/shared/export';
import type { ArtifactPreview } from '@curio/shared/preview';
import {
  ARTIFACT_SORT_VALUES,
  type ArtifactSort,
  type BrowserCheckOutcome,
  type BrowserCheckViewportResult,
  type InviteDelivery,
  type ProposalCheckSubmitInput,
  type ProposalReapplyBlockReason,
} from '@curio/shared/schemas';

export { ARTIFACT_SORT_VALUES, type ArtifactSort };

export interface ProblemPayload {
  error: string;
  message?: string;
  [key: string]: unknown;
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly payload: ProblemPayload & Record<string, unknown>,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

/** Fetch a binary export and return the blob plus the server's filename. */
async function requestFile(path: string, body: unknown): Promise<{ blob: Blob; filename: string }> {
  const response = await fetch(path, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'content-type': 'application/json', accept: '*/*' },
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    const payload = (await response.json().catch(() => ({}))) as Record<string, unknown>;
    const code = typeof payload.error === 'string' ? payload.error : 'export_failed';
    const message =
      typeof payload.message === 'string' ? payload.message : `Export failed (${response.status}).`;
    throw new ApiError(response.status, code, message, { ...payload, error: code });
  }
  const disposition = response.headers.get('content-disposition') ?? '';
  const filename = disposition.match(/filename="([^"]+)"/)?.[1] ?? 'export.bin';
  return { blob: await response.blob(), filename };
}

export interface ArtifactListResult {
  artifacts: ArtifactSummary[];
  next_cursor: string | null;
  total?: number;
}

/**
 * Lists already shown in this tab, so returning to the gallery paints at once while the same
 * request refreshes it. Memory only, and kept well inside the lifetime of the rows' render tokens.
 */
const RECENT_LIST_TTL_MS = 5 * 60 * 1000;
const RECENT_LIST_MAX = 8;
const recentLists = new Map<string, { result: ArtifactListResult; savedAt: number }>();

let recentListEpoch = 0;

function forgetRecentLists(): void {
  recentListEpoch += 1;
  recentLists.clear();
}

/** `epoch` is read when the request starts: an answer that a change overtook is not remembered. */
function rememberList(path: string, result: ArtifactListResult, epoch: number): ArtifactListResult {
  if (epoch !== recentListEpoch) return result;
  recentLists.delete(path);
  recentLists.set(path, { result, savedAt: Date.now() });
  const [oldest] = recentLists.keys();
  if (recentLists.size > RECENT_LIST_MAX && oldest !== undefined) recentLists.delete(oldest);
  return result;
}

/** The last list this tab showed for the same filters, if it is recent and nothing changed since. */
export function recentArtifactList(params: Parameters<typeof buildListArtifactsPath>[0]): ArtifactListResult | null {
  const recent = recentLists.get(buildListArtifactsPath(params));
  return recent && Date.now() - recent.savedAt < RECENT_LIST_TTL_MS ? recent.result : null;
}

type FetchPriority = 'high' | 'low' | 'auto';
type CurioRequestInit = RequestInit & { priority?: FetchPriority };

async function request<T>(path: string, init: CurioRequestInit = {}, signal?: AbortSignal): Promise<T> {
  // Any change may reorder, rename or remove rows, so never show a remembered list after one.
  if (init.method && init.method !== 'GET') forgetRecentLists();
  const headers = new Headers(init.headers);
  if (init.body && typeof init.body === 'string' && !headers.has('content-type')) {
    headers.set('content-type', 'application/json');
  }
  const response = await fetch(path, {
    ...init,
    headers,
    credentials: 'same-origin',
    ...(signal ? { signal } : {}),
  } as RequestInit);
  if (response.status === 204) return undefined as T;
  const contentType = response.headers.get('content-type') ?? '';
  const payload = contentType.includes('application/json')
    ? ((await response.json()) as Record<string, unknown>)
    : ({ error: 'unexpected_response', message: await response.text() } as Record<string, unknown>);
  if (!response.ok) {
    const code = typeof payload.error === 'string' ? payload.error : 'request_failed';
    const message = typeof payload.message === 'string' ? payload.message : `Request failed (${response.status}).`;
    throw new ApiError(response.status, code, message, payload as ProblemPayload & Record<string, unknown>);
  }
  return payload as T;
}

export interface MeResponse {
  authenticated: boolean;
  user?: { id: string; email: string; display_name: string | null; is_operator: boolean };
  via?: string;
  auth_source?: string;
  token?: { id: string; name: string; scopes: string[] } | null;
  auth_mode: string;
}

export interface ArtifactSummary {
  slug: string;
  title: string;
  type: string;
  icon: string | null;
  description: string | null;
  capabilities: string[];
  current_version: number;
  updated_at: number;
  created_at: number;
  expires_at?: number | null;
  owner_email?: string;
  owner_display_name?: string | null;
  role?: string;
  can_invite?: boolean;
  open_proposals?: number;
  last_change?: string | null;
  last_client?: string | null;
  active_editors?: number;
  public: boolean;
  /** Retention hold state (CM-8): shown as a badge in the gallery. */
  legal_hold?: boolean;
  folder_id?: string | null;
  forked_from?: string | null;
  forking_disabled?: boolean;
  is_template?: boolean;
  template_category?: string | null;
  template_visibility?: 'workspace' | 'shared';
  tags?: string[];
  starred?: boolean;
  /** Safe, bounded, inert summary preview for gallery card thumbnails. */
  preview?: ArtifactPreview | null;
  /** Trimmed current-version source for the gallery's live thumbnail (web gallery only). */
  thumbnail_source?: string | null;
  thumbnail_language?: string | null;
  /** Zero-capability sandbox render doc bundled on gallery list reads (eliminates per-card render-doc waterfalls). */
  thumbnail_render_doc?: RenderDoc | null;
  url?: string;
}

export interface FolderView {
  id: string;
  name: string;
  parent_id: string | null;
  owner_id: string;
  role: string;
  artifact_count: number;
  created_at: number;
  grants?: { id: string; principal: string; role: string; status: string }[];
}

export interface PendingEditRequestView {
  id: string;
  anchor: CommentAnchorView;
  excerpt: string;
  instruction: string;
  created_by: string | null;
  created_by_email: string | null;
  status: string;
  created_at: number;
  resolved_version: number | null;
  resolved_at?: number | null;
}

export interface AssetView {
  id: string;
  mime: string;
  bytes: number;
  filename: string;
  sha256: string;
  scan_state: 'pending' | 'clean' | 'failed';
  created_at: number;
  url: string;
}

export interface AssetUsageSummary {
  total_assets: number;
  total_bytes: number;
  non_clean: number;
  by_user: { user_id: string | null; email: string | null; assets: number; bytes: number }[];
}

export interface StorageRecordView {
  key: string;
  value: unknown;
  byte_size: number;
  updated_at: number;
}

export interface VersionView {
  local_asset_ids?: string[];
  version: number;
  title: string;
  type: string;
  language: string | null;
  content: string | null;
  files: Record<string, string> | null;
  content_sha256: string;
  byte_size: number;
  capabilities: string[];
  change_note: string | null;
  author_id: string | null;
  author_email?: string | null;
  client: string;
  session_id: string | null;
  created_at: number;
}

export interface CommentAnchorView {
  kind: string;
  [key: string]: unknown;
}

export interface ReactionView {
  emoji: string;
  count: number;
  mine: boolean;
}

export interface CommentMentionView {
  principal_kind: 'email' | 'group';
  principal: string;
}

export interface ConnectedAgentView {
  handle: string;
  runner: string;
  description: string | null;
  catch_all: boolean;
  token_name: string | null;
  online: boolean;
  first_seen_at: number;
  last_seen_at: number;
  /** Presence metadata reported by the daemon's heartbeat; absent on older servers and from daemons that omit it. */
  model?: string | null;
  host?: string | null;
  /** Runs the daemon is executing right now. */
  active_runs?: number;
  daemon_version?: string | null;
}

export type AgentProgressPhase = 'thinking' | 'working' | 'done' | 'cancelled' | 'error';

export interface AgentProgressView {
  comment_id: string;
  handle: string;
  phase: AgentProgressPhase;
  detail?: string | null;
  ts: number;
}

/** Live run attached to a comment: latest phases/steps, ephemeral (never persisted). */
export interface AgentRunLiveView {
  comment_id: string;
  handle: string;
  phase: AgentProgressPhase;
  /** Latest steps (tool calls), oldest first, capped client-side. Untrusted agent output. */
  steps: string[];
  /** Total accepted steps in this run; keeps counting after `steps` reaches its cap. */
  step_count?: number;
  started_at: number;
  /** Server time of the newest frame; never moves backwards within a run. */
  ts: number;
}

/** Persisted outcome of the latest daemon run on a comment (shown next to the ✅/❌ reaction). */
export interface AgentRunSummaryView {
  handle: string;
  status: 'done' | 'error' | 'cancelled';
  started_at: number;
  ended_at: number;
  duration_ms: number;
  step_count: number;
  /** Model and token telemetry for the run; absent on older servers and from runners that report none. */
  model?: string | null;
  input_tokens?: number | null;
  output_tokens?: number | null;
  cache_read_tokens?: number | null;
  error: string | null;
}

export interface CommentView {
  id: string;
  author_email: string | null;
  author_label?: string | null;
  author_via: string;
  agent_name?: string | null;
  body: string;
  parent_id: string | null;
  version: number;
  sent_to_agent?: boolean;
  created_at: number;
  resolved_at: number | null;
  anchor_kind?: string | null;
  anchor?: CommentAnchorView | null;
  /** M25: aggregated emoji reactions. */
  reactions?: ReactionView[];
  /** M25: resolved `@mention` principals. */
  mentions?: CommentMentionView[];
  /** Latest run summary per agent handle that worked on this comment (may be absent on old servers). */
  agent_runs?: AgentRunSummaryView[];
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
  capabilities: string[];
  storage_mode: 'shared' | 'personal' | null;
  public: boolean;
  public_notice_enabled: boolean;
  focus_mode_default: boolean;
  agent_share_lock: boolean;
  /** M24: agent edits are staged as proposals while this is on. */
  agent_proposal_lock?: boolean;
  /** M27: discoverable as an organization template. */
  is_template?: boolean;
  template_category?: string | null;
  template_visibility?: 'workspace' | 'shared';
  /** Retention hold state (CM-8): surfaced in the Inspect drawer. */
  legal_hold?: boolean;
  folder_id: string | null;
  forked_from: string | null;
  forking_disabled: boolean;
  tags: string[];
  starred: boolean;
  /** Per-artifact configured version cap (null = default, at most the ceiling). */
  max_versions?: number | null;
  /** Active version cap applied to this artifact (1..ceiling). */
  effective_max_versions?: number;
  current_version: number;
  created_at: number;
  updated_at: number;
  expires_at?: number | null;
  owned: boolean;
  can_invite?: boolean;
  role: string | null;
  version: VersionView | null;
  comments?: CommentView[];
}

export interface RenderDoc {
  mode: 'origin' | 'srcdoc';
  src?: string;
  html?: string;
  version: number;
  capabilities: string[];
  type: string;
  slug: string;
  title: string;
  /** RT-6: the viewer may enter their own model key for ai.complete. */
  byok_allowed?: boolean;
}

/**
 * One round trip that is enough to paint an artifact: metadata plus, for HTML/React, the
 * exact-version sandbox document. Source-driven viewers carry their source in `artifact`.
 * Comments, history, grants, and refresh state are never part of it.
 */
export interface ViewerDescriptor {
  artifact: ArtifactView;
  render_doc: RenderDoc | null;
  /** Exact-version file names, even when `artifact.version.files` is omitted to avoid source transfer. */
  file_manifest: string[];
}

export interface GroupSummary {
  id: string;
  name: string;
  external_id: string | null;
  source: 'local' | 'scim' | 'plugin' | 'oidc';
  created_at: number;
  updated_at: number;
  member_count: number;
}

/**
 * One account returned by the operator-only user directory (`GET /api/v1/admin/users?q=&limit=`).
 * `q` matches the primary email, verified aliases, and display name.
 */
export interface AdminUserSummary {
  id: string;
  email: string;
  display_name: string | null;
  is_operator: boolean;
  /** Verified alias addresses, lower-cased. */
  aliases: string[];
  created_at: number;
  last_seen_at: number | null;
}

/** `POST /api/v1/admin/users/:id/offboard`: every counter the operator is told about afterwards. */
export interface OffboardResult {
  userId: string;
  sessionsRevoked: number;
  tokensRevoked: number;
  invitesExpired: number;
  /** Group memberships removed; absent on servers that do not clear groups. */
  groupsRemoved?: number;
  /** Live streams closed by the membership removal; absent on older servers. */
  groupStreamsRevoked?: number;
  artifactsTransferred: number;
  artifactsDeleted: number;
  /** Artifacts left in place because they are under legal hold (no `forceLegalHold`). */
  artifactsHeld: number;
  ownedArtifactSlugs: string[];
  heldArtifactSlugs: string[];
}

export interface OffboardOptions {
  /** New owner for the offboarded user's artifacts (user id). */
  transferTo?: string;
  /** New owner for the offboarded user's artifacts, by email. */
  transferToEmail?: string;
  /** Delete artifacts under legal hold too (audited as an override). */
  forceLegalHold?: boolean;
  /** Free-text reason recorded with the action. */
  reason?: string;
}

/** Live SCIM bearer token row from the operator console (revoked tokens are never listed). */
export interface ScimTokenSummary {
  id: string;
  name: string;
  prefix: string;
  created_at: number;
  last_used_at: number | null;
  revoked_at: number | null;
}

export interface ConnectorSummary {
  id: string;
  name: string;
  url: string;
  auth_kind: 'none' | 'bearer' | 'forward_user_jwt';
  auth_secret_ref: string | null;
  allowed_tools: string[];
  enabled: boolean;
  created_at: number;
  updated_at: number;
  secret_configured: boolean;
}

export interface GrantSummary {
  id: string;
  principal: string;
  principal_kind: 'email' | 'group';
  /** Group name for group grants; the email for email grants. */
  principal_name: string;
  role: string;
  status: string;
  invited_at: number;
  accepted_at: number | null;
  /** JIT deadline (epoch ms); null when the grant does not expire. */
  expires_at: number | null;
}

/** M24: one staged, reviewable edit proposal. */
export interface EditProposalSummary {
  id: string;
  base_version: number;
  title: string;
  summary: string | null;
  status: 'open' | 'merged' | 'rejected' | 'superseded';
  author_email: string | null;
  author_via: string;
  created_at: number;
  resolved_at: number | null;
  rejection_reason: string | null;
  merged_version: number | null;
  byte_size: number;
  content_sha256: string;
  /** True when the artifact has moved past the proposal's base version. */
  stale: boolean;
  /** The artifact's live version when this view was built (absent on older servers). */
  current_version?: number;
  /** The proposal this one explicitly revises or reapplies; null for an unlinked proposal. */
  revises_proposal_id?: string | null;
  /** Set together with `revises_proposal_id`: `revision` (changed content) or `reapply` (same hunks). */
  link_kind?: 'revision' | 'reapply' | null;
  /** Number of original search-and-replace hunks, or null when staged from content/files. */
  hunk_count?: number | null;
  /** Whether the original hunks can be reapplied onto the current version, and why not. */
  reapply?: ProposalReapplyEligibility;
  /** Proposals that explicitly revise or reapply this one, oldest first (single-proposal reads). */
  successors?: ProposalLinkView[];
}

export interface ProposalReapplyEligibility {
  eligible: boolean;
  reason: ProposalReapplyBlockReason | null;
}

/** One proposal that explicitly revises or reapplies another (forward lineage). */
export interface ProposalLinkView {
  id: string;
  link_kind: 'revision' | 'reapply' | null;
  status: EditProposalSummary['status'];
  base_version: number;
}

/** `GET /api/v1/artifacts/:slug/proposals/:id/render?side=base|staged`: descriptor of one exact side. */
export interface ProposalRenderDoc {
  mode: 'origin' | 'srcdoc';
  /** RENDER_ORIGIN iframe source (origin mode); carries a short-lived, side-bound token. */
  src?: string;
  /** Assembled document for `<iframe sandbox="allow-scripts" srcdoc>` (srcdoc mode). */
  html?: string;
  side: 'base' | 'staged';
  slug: string;
  title: string;
  proposal_id: string;
  base_version: number;
  /** SHA-256 of the exact payload this document serves; startup findings are bound to it. */
  content_sha256: string;
  type: string;
  /** Always empty: a preview grants no sandbox capabilities whatever the base version declares. */
  capabilities: [];
  /** Always false. */
  byok_allowed: false;
}

/** One startup run recorded on a proposal: the same sanitized shape as a version run, plus `proposal_id`. */
export interface ProposalCheckRunView {
  id: string;
  proposal_id: string;
  status: BrowserCheckOutcome;
  recorded_at: number;
  recorded_by: string;
  desktop: BrowserCheckViewportResult;
  mobile: BrowserCheckViewportResult;
}

/** `GET /api/v1/artifacts/:slug/proposals/:id/checks`: availability plus the runs of that proposal only. */
export interface ProposalChecksView {
  slug: string;
  /** `ARTIFACT_CHECKS_ENABLED` on this deployment; the UI fails closed when false or unknown. */
  enabled: boolean;
  /** The proposal's MIME type can be checked in a browser (text/html, application/vnd.curio.react). */
  applicable: boolean;
  proposal_id: string;
  /** Runs can only be added while the proposal is open. */
  proposal_status: EditProposalSummary['status'];
  base_version: number;
  current_version: number;
  /** SHA-256 of the exact staged payload the runs describe. */
  content_sha256: string;
  /** Status of the latest run, or null when the proposal has never been checked. */
  status: BrowserCheckOutcome | null;
  runs: ProposalCheckRunView[];
}

/** `POST /api/v1/artifacts/:slug/proposals/:id/reapply`: a new open proposal linked to its untouched original. */
export interface ReapplyResult {
  proposal: EditProposalSummary;
  slug: string;
  /** The stale or superseded proposal whose hunks were applied again. */
  reapplied_from: string;
  /** The live version the hunks were applied to (the new proposal's `base_version`). */
  version: number;
  applied_hunks: number;
}

/** One slide of a compared deck, exactly as stored at that version (Markdown bounded, hash exact). */
export interface SlideDiffSlideView {
  index: number;
  markdown: string;
  notes: string | null;
  key: string;
  truncated: boolean;
}

export interface SlideDiffSideView {
  count: number;
  truncated: boolean;
  slides: SlideDiffSlideView[];
}

/** `GET /api/v1/artifacts/:slug/proposals/:id/slide-diff`: bounded base/staged decks, or why they cannot be compared. */
export interface ProposalSlideDiffView {
  proposal: EditProposalSummary;
  status: 'ok' | 'unavailable';
  reason?: string;
  message?: string;
  from?: { version: number; content_sha256: string } | null;
  to?: { version: number; content_sha256: string };
  base?: SlideDiffSideView;
  staged?: SlideDiffSideView;
}

/** M25: one activity-timeline entry (metadata only, never artifact content). */
export interface ActivityEntry {
  id: number;
  kind: 'version' | 'proposal' | 'comment' | 'access' | 'export' | 'governance' | 'refresh';
  action: string;
  at: number;
  actor_email: string | null;
  actor_type: string;
  summary: string;
  detail: Record<string, unknown> | null;
}

/** M27: an access-controlled `curio://` backlink target. */
export interface BacklinkSummary {
  slug: string;
  title: string;
  type: string;
  updated_at: number;
  role: string | null;
}

/** An explicit pin on an exact version of another artifact (declared by an editor). */
export interface DependencyView {
  id: string;
  source: { slug: string; title: string; type: string; current_version: number };
  pinned_version: number;
  /** `current`: the pin is still the source's latest; `changed`: the source has moved on. */
  status: 'current' | 'changed';
  /** False once the pinned version fell out of the rolling retention window. */
  pinned_version_retained: boolean;
  /** App-relative history link (`/a/<source>/history?from=&to=`) for a changed source. */
  diff_url: string | null;
  declared_by: string;
  created_at: number;
  updated_at: number;
}

export interface DependenciesView {
  slug: string;
  /** Only pins whose source the caller can read; hidden sources are absent, not counted. */
  dependencies: DependencyView[];
  can_edit: boolean;
  limit: number;
}

/** M28: living dashboard refresh schedule state. */
export interface RefreshScheduleSummary {
  connector_tool: string;
  args: Record<string, unknown>;
  target_kind: 'bundle_file' | 'storage_key';
  target_key: string;
  interval_seconds: number;
  enabled: boolean;
  last_run_at: number | null;
  last_success_at: number | null;
  last_status: string | null;
  last_error: string | null;
  updated_at: number;
  min_interval_seconds: number;
}

/**
 * `GET /api/v1/admin/audit/verify` (AD-3). The snake_case fields are the wire contract;
 * the camelCase `firstBadId` is optional so an older server that only emits it still works.
 */
export interface AuditVerifyResponse {
  ok: boolean;
  rows: number;
  chain_head: string;
  first_bad_id: number | null;
  firstBadId?: number | null;
  expected_prev_hash?: string | null;
  actual_prev_hash?: string | null;
}

/** `GET /api/v1/workspace/counts`: the nav-rail filter counts in one response. */
export interface WorkspaceCountsResponse {
  all: number;
  starred: number;
  templates: number;
  shared: number;
  review: number;
  pending_confirmations: number;
}

const RENDER_DOC_PREFETCH_TTL_MS = 5_000;
const AUTH_CONFIG_DEDUPE_TTL_MS = 5_000;
const AUTHED_BOOT_HINT_KEY = 'curio:authed';
const GALLERY_BOOT_PAGE_SIZE = 10;

const prefetchedRenderDocs = new Map<string, { promise: Promise<RenderDoc>; expiresAt: number }>();
const prefetchedViewerDescriptors = new Map<string, { promise: Promise<ViewerDescriptor>; expiresAt: number }>();
let prefetchedBootMe: { promise: Promise<MeResponse>; expiresAt: number } | null = null;
let prefetchedListArtifacts: {
  path: string;
  promise: Promise<{ artifacts: ArtifactSummary[]; next_cursor: string | null; total?: number }>;
  expiresAt: number;
} | null = null;

type AuthConfigResponse = {
  base_url: string;
  auth_mode: string;
  modes: string[];
  local_auto_login: boolean;
  plugin_name?: string | null;
  plugin_hybrid?: boolean;
  branding?: {
    name: string;
    banner_text: string;
    banner_tone: 'neutral' | 'info' | 'warning';
    logo_url?: string;
    favicon_url?: string;
  };
};
let cachedAuthConfig: { promise: Promise<AuthConfigResponse>; expiresAt: number } | null = null;

function renderDocCacheKey(slug: string, version?: number): string {
  return `${slug}@${version ?? 'latest'}`;
}

/** Remember whether this tab had an authenticated session so refreshes can prefetch `/` in parallel with `/api/v1/me`. */
export function setAuthedBootHint(authenticated: boolean): void {
  try {
    if (authenticated) window.sessionStorage.setItem(AUTHED_BOOT_HINT_KEY, '1');
    else window.sessionStorage.removeItem(AUTHED_BOOT_HINT_KEY);
  } catch {
    /* sessionStorage unavailable */
  }
}

function hasAuthedBootHint(): boolean {
  try {
    return window.sessionStorage.getItem(AUTHED_BOOT_HINT_KEY) === '1';
  } catch {
    return false;
  }
}

/** Start `/api/v1/me` and `/auth/config` at module boot so they overlap with React mount. */
export function prefetchBootSession(): void {
  const now = Date.now();
  if (!prefetchedBootMe || prefetchedBootMe.expiresAt <= now) {
    const promise = request<MeResponse>('/api/v1/me');
    prefetchedBootMe = { promise, expiresAt: now + RENDER_DOC_PREFETCH_TTL_MS };
    void promise.catch(() => {
      if (prefetchedBootMe?.promise === promise) prefetchedBootMe = null;
    });
  }
  void api.authConfig().catch(() => null);
}

/** Consume the boot-prefetched `/api/v1/me` once; subsequent calls hit the server fresh. */
export function consumeBootMe(): Promise<MeResponse> {
  const cached = prefetchedBootMe;
  prefetchedBootMe = null;
  if (cached && cached.expiresAt > Date.now()) return cached.promise;
  return api.me();
}

function buildListArtifactsPath(params: {
  scope: 'mine' | 'shared' | 'public' | 'session' | 'folder' | 'templates';
  category?: string;
  query?: string;
  type?: string;
  tag?: string;
  sort?: ArtifactSort;
  starred?: boolean;
  needs_review?: boolean;
  include_preview?: boolean;
  folder_id?: string;
  limit?: number;
  offset?: number;
  cursor?: string | null;
}): string {
  const search = new URLSearchParams({ scope: params.scope });
  if (params.query) search.set('query', params.query);
  if (params.type) search.set('type', params.type);
  if (params.tag) search.set('tag', params.tag);
  if (params.category) search.set('category', params.category);
  if (params.sort && params.sort !== 'updated:desc') search.set('sort', params.sort);
  if (params.starred) search.set('starred', 'true');
  if (params.needs_review) search.set('needs_review', 'true');
  if (params.include_preview) search.set('include_preview', 'true');
  if (params.folder_id) search.set('folder_id', params.folder_id);
  if (params.limit) search.set('limit', String(params.limit));
  if (params.offset !== undefined) search.set('offset', String(params.offset));
  if (params.cursor) search.set('cursor', params.cursor);
  return `/api/v1/artifacts?${search.toString()}`;
}

type GalleryScope = 'mine' | 'shared' | 'public' | 'session' | 'folder' | 'templates';
const GALLERY_SCOPES = new Set<string>(['shared', 'public', 'session', 'templates']);
const ARTIFACT_SORT_SET = new Set<string>(ARTIFACT_SORT_VALUES);

function initialGalleryPath(search: string): string {
  const sp = new URLSearchParams(search);
  const folderId = sp.get('folder');
  const scopeParam = sp.get('scope');
  const scope: GalleryScope =
    folderId !== null ? 'folder' : scopeParam && GALLERY_SCOPES.has(scopeParam) ? (scopeParam as GalleryScope) : 'mine';
  const rawPage = Number(sp.get('page'));
  const page = Number.isInteger(rawPage) && rawPage >= 1 ? rawPage : 1;
  const query = (sp.get('q') ?? '').trim();
  const type = sp.get('type') ?? '';
  const tag = (sp.get('tag') ?? '').trim().toLowerCase();
  const rawSort = sp.get('sort');
  const sort = rawSort && ARTIFACT_SORT_SET.has(rawSort) ? (rawSort as ArtifactSort) : undefined;
  return buildListArtifactsPath({
    scope,
    ...(query ? { query } : {}),
    ...(type ? { type } : {}),
    ...(tag ? { tag } : {}),
    ...(sort && sort !== 'updated:desc' ? { sort } : {}),
    ...(sp.get('starred') === '1' ? { starred: true } : {}),
    ...(scope === 'folder' && folderId ? { folder_id: folderId } : {}),
    include_preview: true,
    limit: GALLERY_BOOT_PAGE_SIZE,
    offset: (page - 1) * GALLERY_BOOT_PAGE_SIZE,
  });
}

/**
 * Speculatively start the initial gallery list fetch in parallel with `/api/v1/me` on `/`
 * reloads for already-authenticated tabs. Never fires for fresh unauthenticated visits.
 */
export function prefetchInitialGallery(search: string): void {
  if (!hasAuthedBootHint()) return;
  const path = initialGalleryPath(search);
  const now = Date.now();
  if (prefetchedListArtifacts && prefetchedListArtifacts.path === path && prefetchedListArtifacts.expiresAt > now) {
    return;
  }
  const promise = request<{ artifacts: ArtifactSummary[]; next_cursor: string | null; total?: number }>(path);
  prefetchedListArtifacts = { path, promise, expiresAt: now + RENDER_DOC_PREFETCH_TTL_MS };
  void promise.catch(() => {
    if (prefetchedListArtifacts?.promise === promise) prefetchedListArtifacts = null;
  });
}

export function clearInitialGalleryPrefetch(): void {
  prefetchedListArtifacts = null;
}

/**
 * Start fetching an artifact's viewer descriptor ahead of `<ArtifactPage>` mount (either at
 * page boot for `/a/:slug` reloads, or on pointerdown of a gallery card link).
 */
export function prefetchViewerDescriptor(slug: string, version?: number): void {
  if (!slug) return;
  const key = renderDocCacheKey(slug, version);
  const now = Date.now();
  const existing = prefetchedViewerDescriptors.get(key);
  if (existing && existing.expiresAt > now) return;
  const suffix = version ? `?version=${version}` : '';
  const promise = request<ViewerDescriptor>(
    `/api/v1/artifacts/${encodeURIComponent(slug)}/viewer-descriptor${suffix}`,
  );
  prefetchedViewerDescriptors.set(key, { promise, expiresAt: now + RENDER_DOC_PREFETCH_TTL_MS });
  void promise.catch(() => {
    const current = prefetchedViewerDescriptors.get(key);
    if (current?.promise === promise) prefetchedViewerDescriptors.delete(key);
  });
}

/** Drop prefetched viewer descriptors so a remounting or reloaded viewer never reuses stale data. */
export function clearViewerDescriptorPrefetch(): void {
  prefetchedViewerDescriptors.clear();
}

/** Seed the short-lived render-doc cache with a descriptor already fetched for this exact version. */
export function primeRenderDoc(slug: string, version: number, doc: RenderDoc): void {
  if (doc.slug !== slug || doc.version !== version) return;
  prefetchedRenderDocs.set(renderDocCacheKey(slug, version), {
    promise: Promise.resolve(doc),
    expiresAt: Date.now() + RENDER_DOC_PREFETCH_TTL_MS,
  });
}

/**
 * Drop prefetched signed documents. Called when leaving an artifact so a remounting viewer can
 * never reuse a render URL minted for a previous mount.
 */
export function clearRenderDocPrefetch(): void {
  prefetchedRenderDocs.clear();
  prefetchedViewerDescriptors.clear();
}

/**
 * Start fetching an artifact's render document before `<SandboxFrame>` mounts so the
 * iframe doesn't wait an extra React commit cycle after `getArtifact` resolves.
 */
export function prefetchRenderDoc(slug: string, version?: number): void {
  const key = renderDocCacheKey(slug, version);
  const now = Date.now();
  const existing = prefetchedRenderDocs.get(key);
  if (existing && existing.expiresAt > now) return;
  const suffix = version ? `?version=${version}` : '';
  const promise = request<RenderDoc>(`/api/v1/artifacts/${encodeURIComponent(slug)}/render-doc${suffix}`);
  prefetchedRenderDocs.set(key, { promise, expiresAt: now + RENDER_DOC_PREFETCH_TTL_MS });
  void promise.catch(() => {
    const current = prefetchedRenderDocs.get(key);
    if (current?.promise === promise) prefetchedRenderDocs.delete(key);
  });
}

export const api = {
  me: (): Promise<MeResponse> => request('/api/v1/me'),
  connectionStatus: (signal: AbortSignal): Promise<{
    oauth_authorized: boolean;
    check: { method: 'oauth' | 'static'; at: number; can_create: boolean } | null;
  }> => request('/api/v1/tokens/connection', { signal, cache: 'no-store' }),
  authConfig: (): Promise<AuthConfigResponse> => {
    const now = Date.now();
    if (cachedAuthConfig && cachedAuthConfig.expiresAt > now) return cachedAuthConfig.promise;
    const promise = request<AuthConfigResponse>('/auth/config', { priority: 'low' });
    cachedAuthConfig = { promise, expiresAt: now + AUTH_CONFIG_DEDUPE_TTL_MS };
    void promise.catch(() => {
      if (cachedAuthConfig?.promise === promise) cachedAuthConfig = null;
    });
    return promise;
  },
  requestMagicLink: (email: string): Promise<{ ok: boolean }> =>
    request('/auth/magic-link', { method: 'POST', body: JSON.stringify({ email }) }),
  localLogin: (email?: string): Promise<{ ok: boolean }> =>
    request('/auth/local-login', { method: 'POST', body: JSON.stringify(email ? { email } : {}) }),
  logout: (): Promise<{ ok: boolean }> => request('/auth/logout', { method: 'POST' }),

  listArtifacts: (
    params: {
      scope: 'mine' | 'shared' | 'public' | 'session' | 'folder' | 'templates';
      /** M27 template category filter (scope=templates). */
      category?: string;
      query?: string;
      type?: string;
      tag?: string;
      sort?: ArtifactSort;
      starred?: boolean;
      needs_review?: boolean;
      include_preview?: boolean;
      folder_id?: string;
      limit?: number;
      offset?: number;
      cursor?: string | null;
    },
    signal?: AbortSignal,
  ): Promise<{ artifacts: ArtifactSummary[]; next_cursor: string | null; total?: number }> => {
    const path = buildListArtifactsPath(params);
    const epoch = recentListEpoch;
    const remember = (result: ArtifactListResult): ArtifactListResult => rememberList(path, result, epoch);
    if (!signal && prefetchedListArtifacts) {
      const cached = prefetchedListArtifacts;
      prefetchedListArtifacts = null;
      if (cached.path === path && cached.expiresAt > Date.now()) {
        return cached.promise.then(remember);
      }
    }
    return request<ArtifactListResult>(path, {}, signal).then(remember);
  },
  /** Nav-rail counts: one authenticated request instead of per-scope list/inbox storms. */
  workspaceCounts: (signal?: AbortSignal): Promise<WorkspaceCountsResponse> =>
    request('/api/v1/workspace/counts', { priority: 'low' }, signal),

  folders: (): Promise<{ folders: FolderView[] }> => request('/api/v1/folders', { priority: 'low' }),
  createFolder: (input: { name: string; parent_id?: string | null }): Promise<{ folder: FolderView }> =>
    request('/api/v1/folders', { method: 'POST', body: JSON.stringify(input) }),
  updateFolder: (id: string, input: { name?: string; parent_id?: string | null }): Promise<{ folder: FolderView }> =>
    request(`/api/v1/folders/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(input) }),
  deleteFolder: (id: string): Promise<{ deleted: boolean; unfiled_artifacts: number }> =>
    request(`/api/v1/folders/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  grantFolder: (id: string, emails: string[], role: string): Promise<{ results: { email: string; status: string }[] }> =>
    request(`/api/v1/folders/${encodeURIComponent(id)}/grants`, {
      method: 'POST',
      body: JSON.stringify({ emails, role }),
    }),
  revokeFolder: (id: string, emails: string[]): Promise<{ results: { email: string; status: string }[] }> =>
    request(`/api/v1/folders/${encodeURIComponent(id)}/revoke`, {
      method: 'POST',
      body: JSON.stringify({ emails }),
    }),
  star: (slug: string, starred: boolean): Promise<{ slug: string; starred: boolean }> =>
    request(`/api/v1/artifacts/${encodeURIComponent(slug)}/star`, {
      method: starred ? 'POST' : 'DELETE',
    }),
  setTags: (slug: string, tags: string[]): Promise<{ slug: string; tags: string[] }> =>
    request(`/api/v1/artifacts/${encodeURIComponent(slug)}/tags`, {
      method: 'PUT',
      body: JSON.stringify({ tags }),
    }),
  moveToFolder: (slug: string, folderId: string | null): Promise<{ slug: string; folder_id: string | null }> =>
    request(`/api/v1/artifacts/${encodeURIComponent(slug)}/folder`, {
      method: 'PATCH',
      body: JSON.stringify({ folder_id: folderId }),
    }),
  snapshot: (slug: string): Promise<{ slug: string; saved: boolean; version: number | null; message: string }> =>
    request(`/api/v1/artifacts/${encodeURIComponent(slug)}/snapshot`, { method: 'POST', body: '{}' }),
  restore: (slug: string, version: number): Promise<{ slug: string; version: number; change_note: string }> =>
    request(`/api/v1/artifacts/${encodeURIComponent(slug)}/restore`, {
      method: 'POST',
      body: JSON.stringify({ version }),
    }),
  fork: (slug: string, input: { title?: string } = {}): Promise<{ slug: string; forked_from: string }> =>
    request(`/api/v1/artifacts/${encodeURIComponent(slug)}/fork`, {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  /* M28 living dashboard refresh. */
  refreshSchedule: (slug: string): Promise<{ schedule: RefreshScheduleSummary | null; can_configure: boolean }> =>
    request(`/api/v1/artifacts/${encodeURIComponent(slug)}/refresh`, { priority: 'low' }),
  configureRefresh: (
    slug: string,
    input: {
      connector_tool: string;
      args?: Record<string, unknown>;
      target_kind: 'bundle_file' | 'storage_key';
      target_key: string;
      interval_seconds: number;
      enabled: boolean;
    },
  ): Promise<{ schedule: RefreshScheduleSummary }> =>
    request(`/api/v1/artifacts/${encodeURIComponent(slug)}/refresh`, {
      method: 'PUT',
      body: JSON.stringify(input),
    }),
  clearRefresh: (slug: string): Promise<{ deleted: boolean }> =>
    request(`/api/v1/artifacts/${encodeURIComponent(slug)}/refresh`, { method: 'DELETE' }),
  runRefresh: (slug: string): Promise<{ status: string; target_key: string; version?: number | null }> =>
    request(`/api/v1/artifacts/${encodeURIComponent(slug)}/refresh/run`, { method: 'POST' }),

  /* M27 templates & backlinks. */
  setTemplate: (
    slug: string,
    isTemplate: boolean,
    category?: string | null,
    visibility?: 'workspace' | 'shared',
  ): Promise<{
    is_template: boolean;
    template_category: string | null;
    template_visibility: 'workspace' | 'shared';
  }> =>
    request(`/api/v1/artifacts/${encodeURIComponent(slug)}/template`, {
      method: 'POST',
      body: JSON.stringify({
        is_template: isTemplate,
        ...(category === undefined ? {} : { category }),
        ...(visibility === undefined ? {} : { visibility }),
      }),
    }),
  saveAsTemplate: (
    slug: string,
    input: { title?: string; category?: string | null; visibility?: 'workspace' | 'shared' } = {},
  ): Promise<{
    slug: string;
    title: string;
    source_slug: string;
    is_template: true;
    template_category: string | null;
    template_visibility: 'workspace' | 'shared';
    assets_copied: number;
  }> =>
    request(`/api/v1/artifacts/${encodeURIComponent(slug)}/save-as-template`, {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  instantiate: (
    slug: string,
    input: { title?: string } = {},
  ): Promise<{ slug: string; forked_from: string; assets_copied: number }> =>
    request(`/api/v1/artifacts/${encodeURIComponent(slug)}/instantiate`, {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  backlinks: (slug: string): Promise<{ backlinks: BacklinkSummary[] }> =>
    request(`/api/v1/artifacts/${encodeURIComponent(slug)}/backlinks`),

  /* Explicit source pins (artifact dependencies). */
  dependencies: (slug: string): Promise<DependenciesView> =>
    request(`/api/v1/artifacts/${encodeURIComponent(slug)}/dependencies`),
  declareDependency: (slug: string, input: { source: string; version?: number }): Promise<DependencyView> =>
    request(`/api/v1/artifacts/${encodeURIComponent(slug)}/dependencies`, {
      method: 'PUT',
      body: JSON.stringify(input),
    }),
  removeDependency: (slug: string, source: string): Promise<{ deleted: boolean; source_slug: string }> =>
    request(`/api/v1/artifacts/${encodeURIComponent(slug)}/dependencies/${encodeURIComponent(source)}`, {
      method: 'DELETE',
    }),

  /** LC-7: copy an owned artifact (content + uploaded assets) into a new artifact. */
  duplicateArtifact: (
    slug: string,
    input: { title?: string } = {},
  ): Promise<{ slug: string; duplicated_from: string; assets_copied: number }> =>
    request(`/api/v1/artifacts/${encodeURIComponent(slug)}/duplicate`, {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  setForkLock: (slug: string, disabled: boolean): Promise<{ slug: string; forking_disabled: boolean }> =>
    request(`/api/v1/artifacts/${encodeURIComponent(slug)}/fork-lock`, {
      method: 'POST',
      body: JSON.stringify({ forking_disabled: disabled }),
    }),
  getArtifact: (
    slug: string,
    options: { version?: number; include_comments?: boolean; include_content?: boolean } = {},
  ): Promise<ArtifactView> => {
    const search = new URLSearchParams();
    if (options.version) search.set('version', String(options.version));
    if (options.include_comments) search.set('include_comments', 'true');
    if (options.include_content === false) search.set('include_content', 'false');
    const suffix = search.toString() ? `?${search.toString()}` : '';
    return request(`/api/v1/artifacts/${encodeURIComponent(slug)}${suffix}`);
  },
  /**
   * Lightweight viewer bootstrap: metadata + the exact version's sandbox document for
   * HTML/React, or the exact source for source-driven viewers. Never carries comments.
   */
  livePreview: (slug: string, signal: AbortSignal): Promise<{ version: number; content: string | null }> =>
    request(`/api/v1/artifacts/${encodeURIComponent(slug)}/live-preview`, { signal, cache: 'no-store' }),
  viewerDescriptor: (
    slug: string,
    version?: number,
    options?: { usePrefetch?: boolean },
  ): Promise<ViewerDescriptor> => {
    const key = renderDocCacheKey(slug, version);
    const cached = prefetchedViewerDescriptors.get(key);
    prefetchedViewerDescriptors.delete(key);
    if (options?.usePrefetch && cached && cached.expiresAt > Date.now()) {
      return cached.promise;
    }
    const suffix = version ? `?version=${version}` : '';
    return request<ViewerDescriptor>(
      `/api/v1/artifacts/${encodeURIComponent(slug)}/viewer-descriptor${suffix}`,
    );
  },
  renderDoc: (slug: string, version?: number): Promise<RenderDoc> => {
    const key = renderDocCacheKey(slug, version);
    const cached = prefetchedRenderDocs.get(key);
    if (cached && cached.expiresAt > Date.now()) {
      prefetchedRenderDocs.delete(key);
      return cached.promise;
    }
    prefetchedRenderDocs.delete(key);
    const suffix = version ? `?version=${version}` : '';
    return request(`/api/v1/artifacts/${encodeURIComponent(slug)}/render-doc${suffix}`);
  },
  createArtifact: (input: {
    title: string;
    type: string;
    content?: string;
    language?: string;
    capabilities?: string[];
    change_note?: string;
    expires_in_hours?: number | null;
    expires_at?: number | null;
  }): Promise<{ slug: string; version: number }> =>
    request('/api/v1/artifacts', { method: 'POST', body: JSON.stringify(input) }),
  setExpiry: (
    slug: string,
    input: { expires_in_hours?: number | null; expires_at?: number | null },
  ): Promise<{ slug: string; expires_at: number | null }> =>
    request(`/api/v1/artifacts/${encodeURIComponent(slug)}/expiry`, {
      method: 'PUT',
      body: JSON.stringify(input),
    }),
  /** PUT with the `parent_version` optimistic lock (LC-3); a stale version gets 409 `version_conflict`. */
  /** Gallery-identical inert thumbnail summary for the Share view preview. */
  artifactPreview: (
    slug: string,
  ): Promise<{ slug: string; version: number; preview: ArtifactPreview | null; thumbnail_source: string | null; thumbnail_language: string | null }> =>
    request(`/api/v1/artifacts/${encodeURIComponent(slug)}/preview`),
  updateArtifact: (
    slug: string,
    input: { content?: string; title?: string; parent_version: number; change_note?: string },
  ): Promise<{ slug: string; version: number; no_op?: boolean }> =>
    request(`/api/v1/artifacts/${encodeURIComponent(slug)}`, { method: 'PUT', body: JSON.stringify(input) }),
  versions: (slug: string): Promise<{ versions: VersionView[]; current_version: number }> =>
    request(`/api/v1/artifacts/${encodeURIComponent(slug)}/versions`, { priority: 'low' }),
  diff: (slug: string, from: number, to?: number): Promise<{ unified: string; files: { file: string; status: string; patch: string }[]; additions: number; deletions: number; from: VersionView; to: VersionView }> => {
    const search = new URLSearchParams({ from: String(from) });
    if (to) search.set('to', String(to));
    return request(`/api/v1/artifacts/${encodeURIComponent(slug)}/diff?${search.toString()}`);
  },
  deleteArtifact: (
    slug: string,
    options: { permanent?: boolean } = {},
  ): Promise<Record<string, unknown>> =>
    request(
      `/api/v1/artifacts/${encodeURIComponent(slug)}${options.permanent ? '?permanent=true' : ''}`,
      { method: 'DELETE' },
    ),

  /* M24 staged edit proposals. */
  proposals: (
    slug: string,
    status: 'open' | 'merged' | 'rejected' | 'superseded' | 'all' = 'open',
  ): Promise<{
    proposals: EditProposalSummary[];
    /** Proposals matching the status filter, independent of the page size. */
    total: number;
    has_more: boolean;
    current_version: number;
    role: string | null;
    can_review: boolean;
    can_propose: boolean;
    agent_proposal_lock: boolean;
  }> => request(`/api/v1/artifacts/${encodeURIComponent(slug)}/proposals?status=${status}`, { priority: 'low' }),
  createProposal: (
    slug: string,
    input: {
      base_version?: number;
      title?: string;
      summary?: string;
      content?: string;
      patches?: { file?: string; search: string; replace: string }[];
      /** The proposal this one explicitly replaces with changed content; the original is never modified. */
      revises_proposal_id?: string;
    },
  ): Promise<{ proposal: EditProposalSummary }> =>
    request(`/api/v1/artifacts/${encodeURIComponent(slug)}/proposals`, {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  proposalDiff: (
    slug: string,
    id: string,
  ): Promise<{
    proposal: EditProposalSummary;
    unified: string;
    files: { file: string; status: string; patch: string }[];
    additions: number;
    deletions: number;
    /** Artifact type of the compared payloads; a slide deck also gets a slide comparison. */
    artifact_type: string;
  }> => request(`/api/v1/artifacts/${encodeURIComponent(slug)}/proposals/${encodeURIComponent(id)}/diff`),
  proposalSlideDiff: (slug: string, id: string): Promise<ProposalSlideDiffView> =>
    request(`/api/v1/artifacts/${encodeURIComponent(slug)}/proposals/${encodeURIComponent(id)}/slide-diff`),
  /** Sandbox preview of one exact side of a proposal (web session only); the descriptor never grants capabilities. */
  proposalRenderDoc: (slug: string, id: string, side: 'base' | 'staged' = 'staged'): Promise<ProposalRenderDoc> =>
    request(`/api/v1/artifacts/${encodeURIComponent(slug)}/proposals/${encodeURIComponent(id)}/render?side=${side}`),
  /** Sanitized startup findings recorded on one proposal (never on a published version). */
  proposalChecks: (slug: string, id: string): Promise<ProposalChecksView> =>
    request(`/api/v1/artifacts/${encodeURIComponent(slug)}/proposals/${encodeURIComponent(id)}/checks`),
  /** Record one desktop + mobile startup run against the proposal's exact staged payload. */
  submitProposalChecks: (slug: string, id: string, input: ProposalCheckSubmitInput): Promise<ProposalCheckRunView> =>
    request(`/api/v1/artifacts/${encodeURIComponent(slug)}/proposals/${encodeURIComponent(id)}/checks`, {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  /**
   * Apply a stale or superseded proposal's original hunks onto the live version as a new, open
   * proposal. `expectedCurrentVersion` is the live version the caller last read; a different one
   * answers `409 version_conflict`. Never merges; a failing hunk answers `422 patch_failed`.
   */
  reapplyProposal: (slug: string, id: string, expectedCurrentVersion: number): Promise<ReapplyResult> =>
    request(`/api/v1/artifacts/${encodeURIComponent(slug)}/proposals/${encodeURIComponent(id)}/reapply`, {
      method: 'POST',
      body: JSON.stringify({ expected_current_version: expectedCurrentVersion }),
    }),
  mergeProposal: (slug: string, id: string, force = false): Promise<{ version: number; change_note: string }> =>
    request(`/api/v1/artifacts/${encodeURIComponent(slug)}/proposals/${encodeURIComponent(id)}/merge`, {
      method: 'POST',
      body: JSON.stringify(force ? { force: true } : {}),
    }),
  rejectProposal: (
    slug: string,
    id: string,
    reason?: string,
  ): Promise<{ proposal: EditProposalSummary }> =>
    request(`/api/v1/artifacts/${encodeURIComponent(slug)}/proposals/${encodeURIComponent(id)}/reject`, {
      method: 'POST',
      body: JSON.stringify(reason ? { reason } : {}),
    }),
  setProposalLock: (slug: string, value: boolean): Promise<{ agent_proposal_lock: boolean }> =>
    request(`/api/v1/artifacts/${encodeURIComponent(slug)}/proposal-lock`, {
      method: 'POST',
      body: JSON.stringify({ agent_proposal_lock: value }),
    }),
  setMaxVersions: (
    slug: string,
    maxVersions: number | null,
    options: { truncate?: boolean; expectedVersions?: number[] } = {},
  ): Promise<{
    slug: string;
    max_versions: number | null;
    effective_max_versions: number;
    truncated_versions: number[];
  }> =>
    request(`/api/v1/artifacts/${encodeURIComponent(slug)}/max-versions`, {
      method: 'PUT',
      body: JSON.stringify({
        max_versions: maxVersions,
        ...(options.truncate ? { truncate: true } : {}),
        ...(options.expectedVersions !== undefined ? { expected_versions: options.expectedVersions } : {}),
      }),
    }),

  comments: (slug: string): Promise<{ comments: CommentView[] }> =>
    request(`/api/v1/artifacts/${encodeURIComponent(slug)}/comments`, { priority: 'low' }),
  addComment: (
    slug: string,
    body: string,
    parentId?: string,
    extra: { anchor?: CommentAnchorView; send_to_agent?: boolean } = {},
  ): Promise<{ comment: CommentView }> =>
    request(`/api/v1/artifacts/${encodeURIComponent(slug)}/comments`, {
      method: 'POST',
      body: JSON.stringify({
        body,
        ...(parentId ? { parent_id: parentId } : {}),
        ...(extra.anchor ? { anchor: extra.anchor } : {}),
        ...(extra.send_to_agent ? { send_to_agent: true } : {}),
      }),
    }),
  resolveComment: (slug: string, id: string): Promise<{ ok: boolean }> =>
    request(`/api/v1/artifacts/${encodeURIComponent(slug)}/comments/${id}/resolve`, { method: 'POST' }),
  editComment: (slug: string, id: string, body: string): Promise<{ comment: CommentView }> =>
    request(`/api/v1/artifacts/${encodeURIComponent(slug)}/comments/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify({ body }),
    }),
  deleteComment: (slug: string, id: string): Promise<{ deleted: true; deleted_count: number }> =>
    request(`/api/v1/artifacts/${encodeURIComponent(slug)}/comments/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  /* M25 reactions + mention autocomplete. */
  react: (slug: string, commentId: string, emoji: string): Promise<{ reactions: ReactionView[] }> =>
    request(`/api/v1/artifacts/${encodeURIComponent(slug)}/comments/${encodeURIComponent(commentId)}/reactions`, {
      method: 'POST',
      body: JSON.stringify({ emoji }),
    }),
  unreact: (slug: string, commentId: string, emoji: string): Promise<{ reactions: ReactionView[] }> =>
    request(
      `/api/v1/artifacts/${encodeURIComponent(slug)}/comments/${encodeURIComponent(commentId)}/reactions/${encodeURIComponent(emoji)}`,
      { method: 'DELETE' },
    ),
  agents: (): Promise<{ agents: ConnectedAgentView[] }> => request('/api/v1/agents'),
  /** Forgets one of the caller's connected agents; a daemon that is still running registers again on its next heartbeat. */
  disconnectAgent: (handle: string): Promise<{ removed: boolean }> =>
    request(`/api/v1/agents/${encodeURIComponent(handle)}`, { method: 'DELETE' }),
  /** Signed-in humans only: re-queues the agent run on a failed or cancelled comment (same permission as cancelling). */
  retryCommentAgentRun: (slug: string, commentId: string): Promise<{ ok: true; ts: number }> =>
    request(
      `/api/v1/artifacts/${encodeURIComponent(slug)}/comments/${encodeURIComponent(commentId)}/retry`,
      { method: 'POST' },
    ),
  mentionables: (slug: string): Promise<{ emails: string[]; groups: string[]; agents?: ConnectedAgentView[] }> =>
    request(`/api/v1/artifacts/${encodeURIComponent(slug)}/mentionables`),
  activity: (
    slug: string,
    limit = 50,
  ): Promise<{ entries: ActivityEntry[]; counts: Record<string, number> }> =>
    request(`/api/v1/artifacts/${encodeURIComponent(slug)}/activity?limit=${limit}`),

  assets: (slug: string): Promise<{ assets: AssetView[]; blocking: number }> =>
    request(`/api/v1/artifacts/${encodeURIComponent(slug)}/assets`),
  uploadAsset: async (slug: string, file: File): Promise<{ asset: AssetView }> => {
    const form = new FormData();
    form.append('file', file, file.name);
    const response = await fetch(`/api/v1/artifacts/${encodeURIComponent(slug)}/assets`, {
      method: 'POST',
      body: form,
      credentials: 'same-origin',
    });
    const payload = (await response.json().catch(() => ({}))) as Record<string, unknown>;
    if (!response.ok) {
      const code = typeof payload.error === 'string' ? payload.error : 'upload_failed';
      const message =
        typeof payload.message === 'string' ? payload.message : `Upload failed (${response.status}).`;
      throw new ApiError(response.status, code, message, { ...payload, error: code });
    }
    return payload as { asset: AssetView };
  },
  deleteAsset: (slug: string, id: string): Promise<{ deleted: boolean; id: string }> =>
    request(`/api/v1/artifacts/${encodeURIComponent(slug)}/assets/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  adminStorage: (): Promise<AssetUsageSummary> => request('/api/v1/admin/storage'),

  /* EM-2/WEB-6 notification preferences. */
  preferences: (): Promise<{ comment_notifications: boolean }> => request('/api/v1/preferences'),
  updatePreferences: (input: { comment_notifications?: boolean }): Promise<{ comment_notifications: boolean }> =>
    request('/api/v1/preferences', { method: 'PUT', body: JSON.stringify(input) }),

  exportArtifact: (
    slug: string,
    format: ExportFormat,
    version?: number,
    options: ExportArtifactOptions = {},
  ): Promise<{ blob: Blob; filename: string }> =>
    requestFile(`/api/v1/artifacts/${encodeURIComponent(slug)}/export`, {
      format,
      ...(version === undefined ? {} : { version }),
      ...(options.pdf ? { pdf: options.pdf } : {}),
      ...(options.renderedHtml ? { rendered_html: options.renderedHtml } : {}),
    }),
  exportBulk: (scope: 'mine' | 'shared' = 'mine'): Promise<{ blob: Blob; filename: string }> =>
    requestFile('/api/v1/exports/bulk', { scope }),

  pendingEdits: (
    slug: string,
    status: 'open' | 'resolved' | 'dismissed' = 'open',
  ): Promise<{ requests: PendingEditRequestView[]; role: string | null }> =>
    request(`/api/v1/artifacts/${encodeURIComponent(slug)}/pending-edits?status=${status}`),
  createPendingEdit: (
    slug: string,
    input: { anchor: CommentAnchorView; excerpt: string; instruction: string },
  ): Promise<{ request: PendingEditRequestView }> =>
    request(`/api/v1/artifacts/${encodeURIComponent(slug)}/pending-edits`, {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  updatePendingEdit: (
    slug: string,
    id: string,
    input: { status: 'resolved' | 'dismissed'; resolved_version?: number },
  ): Promise<{ request: PendingEditRequestView }> =>
    request(`/api/v1/artifacts/${encodeURIComponent(slug)}/pending-edits/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(input),
    }),

  sharing: (slug: string): Promise<{
    grants: GrantSummary[];
    public: boolean;
    embed_enabled: boolean;
    public_notice_enabled: boolean;
    embed_allowed_origins: string[];
    agent_share_lock: boolean;
    agent_proposal_lock: boolean;
    is_template: boolean;
    template_category: string | null;
    template_visibility: 'workspace' | 'shared';
    expires_at: number | null;
    capabilities: string[];
    policy_public_links: boolean;
    policy_editors_can_invite: boolean;
    inherited_access?: boolean;
    can_invite?: boolean;
    can_manage?: boolean;
    /** AUTH-7: available deliveries, SSO-only domains, and whether the sharer may override. */
    invite_delivery: { options: InviteDelivery[]; sso_domains: string[]; override_allowed: boolean };
  }> =>
    request(`/api/v1/artifacts/${encodeURIComponent(slug)}/sharing`),
  share: (
    slug: string,
    emails: string[],
    role: string,
    groups: string[] = [],
    expiry: { expires_in_hours?: number | null; expires_at?: string | null } = {},
    delivery?: InviteDelivery,
  ): Promise<Record<string, unknown>> =>
    request(`/api/v1/artifacts/${encodeURIComponent(slug)}/share`, {
      method: 'POST',
      body: JSON.stringify({
        emails,
        ...(groups.length > 0 ? { groups } : {}),
        role,
        ...(expiry.expires_in_hours === undefined ? {} : { expires_in_hours: expiry.expires_in_hours }),
        ...(expiry.expires_at === undefined ? {} : { expires_at: expiry.expires_at }),
        ...(delivery === undefined ? {} : { delivery }),
      }),
    }),
  revoke: (slug: string, emails: string[], groups: string[] = []): Promise<Record<string, unknown>> =>
    request(`/api/v1/artifacts/${encodeURIComponent(slug)}/revoke`, {
      method: 'POST',
      body: JSON.stringify({ emails, ...(groups.length > 0 ? { groups } : {}) }),
    }),
  setFocusModeDefault: (slug: string, enabled: boolean): Promise<{ focus_mode_default: boolean }> =>
    request(`/api/v1/artifacts/${encodeURIComponent(slug)}/focus-mode-default`, {
      method: 'PUT',
      body: JSON.stringify({ focus_mode_default: enabled }),
    }),
  setPublicNotice: (slug: string, enabled: boolean): Promise<{ public_notice_enabled: boolean }> =>
    request(`/api/v1/artifacts/${encodeURIComponent(slug)}/public-notice`, {
      method: 'POST',
      body: JSON.stringify({ public_notice_enabled: enabled }),
    }),
  setEmbed: (slug: string, embedEnabled: boolean): Promise<{ embed_enabled: boolean; allowed_origins: string[] }> =>
    request(`/api/v1/artifacts/${encodeURIComponent(slug)}/embed`, {
      method: 'POST',
      body: JSON.stringify({ embed_enabled: embedEnabled }),
    }),
  embedSnippet: (
    slug: string,
  ): Promise<{ embed_enabled: boolean; src: string | null; snippet: string | null; allowed_origins: string[] }> =>
    request(`/api/v1/artifacts/${encodeURIComponent(slug)}/embed`),
  setPublic: (slug: string, value: boolean): Promise<Record<string, unknown>> =>
    request(`/api/v1/artifacts/${encodeURIComponent(slug)}/public`, {
      method: 'POST',
      body: JSON.stringify({ public: value }),
    }),
  setShareLock: (slug: string, value: boolean): Promise<Record<string, unknown>> =>
    request(`/api/v1/artifacts/${encodeURIComponent(slug)}/share-lock`, {
      method: 'POST',
      body: JSON.stringify({ agent_share_lock: value }),
    }),

  confirmations: (): Promise<{ confirmations: PendingConfirmation[] }> => request('/api/v1/confirmations'),
  confirmation: (id: string): Promise<PendingConfirmation> =>
    request(`/api/v1/confirmations/${encodeURIComponent(id)}`),
  decideConfirmation: (
    id: string,
    decision: 'approve' | 'deny',
    code?: string,
  ): Promise<Record<string, unknown>> =>
    request(`/api/v1/confirmations/${encodeURIComponent(id)}/${decision}`, {
      method: 'POST',
      body: JSON.stringify(code ? { code } : {}),
    }),

  /* Personal review inbox: a signed-in browser surface only (API tokens get 403). */
  inbox: (params: { limit?: number; cursor?: string | null } = {}): Promise<InboxPage> => {
    const search = new URLSearchParams();
    if (params.limit) search.set('limit', String(params.limit));
    if (params.cursor) search.set('cursor', params.cursor);
    const suffix = search.toString() ? `?${search.toString()}` : '';
    return request(`/api/v1/inbox${suffix}`);
  },
  /** Hide one mention from the caller's own inbox (idempotent; never affects anyone else). */
  dismissInboxMention: (id: string): Promise<{ ok: true; id: string }> =>
    request(`/api/v1/inbox/mentions/${encodeURIComponent(id)}`, { method: 'DELETE' }),

  tokens: (): Promise<{ tokens: TokenSummary[] }> => request('/api/v1/tokens'),
  createToken: (input: {
    name: string;
    scopes?: string[];
    expires_at?: string;
    /** Artifact-scoped sub-token (AI-3): only these slugs are reachable. */
    artifact_scope?: string[];
  }): Promise<{ token: string; token_record: TokenSummary }> =>
    request('/api/v1/tokens', { method: 'POST', body: JSON.stringify(input) }),
  revokeToken: (id: string): Promise<{ ok: boolean }> =>
    request(`/api/v1/tokens/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  revokeAllTokens: async (
    scope: 'active' | 'expired' | 'all' = 'active',
  ): Promise<{ ok: boolean; revoked: number }> => {
    const { tokens } = await api.tokens();
    const now = Date.now();
    const targets = tokens.filter((token) => {
      if (token.revoked_at) return false;
      const expired = Boolean(token.expires_at && token.expires_at <= now);
      if (scope === 'active') return !expired;
      if (scope === 'expired') return expired;
      return true;
    });
    for (const token of targets) {
      await api.revokeToken(token.id);
    }
    return { ok: true, revoked: targets.length };
  },

  sessions: (): Promise<{ sessions: SessionSummary[] }> => request('/api/v1/sessions'),
  revokeSession: (id: string): Promise<{ ok: boolean }> =>
    request(`/api/v1/sessions/${encodeURIComponent(id)}`, { method: 'DELETE' }),

  aliases: (): Promise<{ primary: string; aliases: { email: string; verified_at: number }[] }> =>
    request('/api/v1/aliases'),
  addAlias: (email: string): Promise<{ ok: boolean }> =>
    request('/api/v1/aliases', { method: 'POST', body: JSON.stringify({ email }) }),
  removeAlias: (email: string): Promise<{ ok: boolean }> =>
    request(`/api/v1/aliases/${encodeURIComponent(email)}`, { method: 'DELETE' }),

  groups: (): Promise<{ groups: GroupSummary[] }> => request('/api/v1/admin/groups'),
  /** Operator-only user directory search (`q` matches email, verified aliases, display name). */
  adminUsers: (q?: string, limit?: number): Promise<{ users: AdminUserSummary[] }> => {
    const search = new URLSearchParams();
    if (q) search.set('q', q);
    if (limit) search.set('limit', String(limit));
    const suffix = search.toString() ? `?${search.toString()}` : '';
    return request(`/api/v1/admin/users${suffix}`);
  },
  createGroup: (name: string, source?: GroupSummary['source']): Promise<{ group: GroupSummary }> =>
    request('/api/v1/admin/groups', {
      method: 'POST',
      body: JSON.stringify({ name, ...(source ? { source } : {}) }),
    }),
  renameGroup: (id: string, name: string): Promise<{ group: GroupSummary }> =>
    request(`/api/v1/admin/groups/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify({ name }),
    }),
  deleteGroup: (id: string): Promise<{ deleted: boolean }> =>
    request(`/api/v1/admin/groups/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  groupMembers: (id: string): Promise<{ group: GroupSummary; members: { user_id: string; email: string; added_at: number }[] }> =>
    request(`/api/v1/admin/groups/${encodeURIComponent(id)}`),
  /** `already_member` is set when the address was already in the group (no duplicate row). */
  addGroupMember: (
    id: string,
    email: string,
  ): Promise<{ member: { user_id: string; email: string; added_at?: number }; already_member?: boolean }> =>
    request(`/api/v1/admin/groups/${encodeURIComponent(id)}/members`, {
      method: 'POST',
      body: JSON.stringify({ email }),
    }),
  removeGroupMember: (id: string, email: string): Promise<{ removed: boolean }> =>
    request(`/api/v1/admin/groups/${encodeURIComponent(id)}/members`, {
      method: 'DELETE',
      body: JSON.stringify({ email }),
    }),
  /** Operator takedown: soft delete with a recorded reason; `409 legal_hold` unless `forceLegalHold`. */
  takedown: (slug: string, reason: string, forceLegalHold?: boolean): Promise<Record<string, unknown>> =>
    request(`/api/v1/admin/artifacts/${encodeURIComponent(slug)}/takedown`, {
      method: 'POST',
      body: JSON.stringify({ reason, ...(forceLegalHold ? { force_legal_hold: true } : {}) }),
    }),
  setLegalHold: (slug: string, held: boolean, reason?: string): Promise<{ legal_hold: boolean; reason: string | null }> =>
    request(`/api/v1/admin/artifacts/${encodeURIComponent(slug)}/legal-hold`, {
      method: 'POST',
      body: JSON.stringify({ held, ...(reason ? { reason } : {}) }),
    }),
  runRetention: (dryRun: boolean): Promise<Record<string, unknown>> =>
    request('/api/v1/admin/retention/run', {
      method: 'POST',
      body: JSON.stringify({ dry_run: dryRun }),
    }),

  scimTokens: (): Promise<{ tokens: ScimTokenSummary[] }> => request('/api/v1/admin/scim-tokens'),
  createScimToken: (name: string): Promise<{ token: string }> =>
    request('/api/v1/admin/scim-tokens', { method: 'POST', body: JSON.stringify({ name }) }),
  revokeScimToken: (id: string): Promise<{ ok: true }> =>
    request(`/api/v1/admin/scim-tokens/${encodeURIComponent(id)}`, { method: 'DELETE' }),

  connectors: (): Promise<{ connectors: ConnectorSummary[] }> => request('/api/v1/admin/connectors'),
  createConnector: (input: {
    name: string;
    url: string;
    auth_kind: ConnectorSummary['auth_kind'];
    auth_secret_ref?: string;
    allowed_tools: string[];
    enabled?: boolean;
  }): Promise<{ connector: ConnectorSummary }> =>
    request('/api/v1/admin/connectors', { method: 'POST', body: JSON.stringify(input) }),
  updateConnector: (id: string, input: Record<string, unknown>): Promise<{ connector: ConnectorSummary }> =>
    request(`/api/v1/admin/connectors/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(input),
    }),
  deleteConnector: (id: string): Promise<{ deleted: boolean }> =>
    request(`/api/v1/admin/connectors/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  probeConnector: (id: string): Promise<{ tools: string[]; server: string | null }> =>
    request(`/api/v1/admin/connectors/${encodeURIComponent(id)}/probe`, { method: 'POST' }),

  policies: (): Promise<{ policy: Record<string, unknown>; reconcile_notes: string[] }> =>
    request('/api/v1/admin/policies'),
  updatePolicies: (patch: Record<string, unknown>): Promise<{ policy: Record<string, unknown>; reconciliation: Record<string, unknown> }> =>
    request('/api/v1/admin/policies', { method: 'PUT', body: JSON.stringify(patch) }),
  audit: (
    params: {
      artifact?: string;
      action?: string;
      /** Case-insensitive action substring filter. */
      action_query?: string;
      /** Case-insensitive OR'd action prefixes (e.g. `['share.', 'folder.']`). */
      action_prefixes?: string[];
      /** Actor user id (exact match). */
      actor?: string;
      /** Case-insensitive actor email / id / type substring filter. */
      actor_query?: string;
      /** Epoch-ms range bounds for the explorer's date inputs. */
      from?: number;
      to?: number;
      limit?: number;
      offset?: number;
      before_id?: number;
    } = {},
  ): Promise<{ entries: unknown[]; next_before_id: number | null; total: number }> => {
    const search = new URLSearchParams();
    if (params.artifact) search.set('artifact', params.artifact);
    if (params.action) search.set('action', params.action);
    if (params.action_query) search.set('action_query', params.action_query);
    if (params.action_prefixes && params.action_prefixes.length > 0) {
      search.set('action_prefixes', params.action_prefixes.join(','));
    }
    if (params.actor) search.set('actor', params.actor);
    if (params.actor_query) search.set('actor_query', params.actor_query);
    if (params.from !== undefined) search.set('from', String(params.from));
    if (params.to !== undefined) search.set('to', String(params.to));
    if (params.limit !== undefined) search.set('limit', String(params.limit));
    if (params.offset !== undefined && params.offset > 0) search.set('offset', String(params.offset));
    if (params.before_id !== undefined) search.set('before_id', String(params.before_id));
    return request(`/api/v1/admin/audit?${search.toString()}`);
  },
  verifyAudit: (): Promise<AuditVerifyResponse> => request('/api/v1/admin/audit/verify'),
  exportAudit: (): Promise<{ jsonl: string; chain_head: string; rows: number }> =>
    request('/api/v1/admin/audit/export'),
  /**
   * Offboard a user by id or email. `options` may also be a plain string, which is treated
   * as `transferTo` (the original signature) so existing callers keep working.
   */
  offboard: (userIdOrEmail: string, options?: OffboardOptions | string): Promise<OffboardResult> => {
    const resolved: OffboardOptions = typeof options === 'string' ? { transferTo: options } : (options ?? {});
    const body: Record<string, unknown> = {};
    if (resolved.transferTo) body.transfer_to = resolved.transferTo;
    if (resolved.transferToEmail) body.transfer_to_email = resolved.transferToEmail;
    if (resolved.forceLegalHold) body.force_legal_hold = true;
    if (resolved.reason) body.reason = resolved.reason;
    return request(`/api/v1/admin/users/${encodeURIComponent(userIdOrEmail)}/offboard`, {
      method: 'POST',
      body: JSON.stringify(body),
    });
  },
};

/** `POST /api/v1/artifacts/:slug/export` formats. `html` is a self-contained offline page (EX-2). */
export type ExportFormat = 'pdf' | 'html' | 'docx' | 'pptx' | 'xlsx' | 'png' | 'zip' | 'raw';

export interface ExportArtifactOptions {
  /** Visual-fidelity PDF layout; ignored by every other format. */
  pdf?: PdfExportOptions;
  /** Script-stripped DOM snapshot from the sandboxed viewer for React/HTML PDF and PNG exports. */
  renderedHtml?: string;
}

export interface PendingConfirmation {
  id: string;
  kind: string;
  artifact_id: string | null;
  artifact_slug: string | null;
  artifact_title: string | null;
  code: string;
  requested_by: string | null;
  requester_email: string | null;
  token_name: string | null;
  summary: string;
  payload: Record<string, unknown>;
  expires_at: number;
  resolved_at: number | null;
  resolution: string | null;
}

/** `GET /api/v1/inbox` row kinds: an open `@mention`, a reviewable proposal, or a live confirmation. */
export type InboxItemKind = 'mention' | 'proposal' | 'confirmation';

/** One row of the personal review inbox. Metadata only: never a comment body, diff, or payload. */
export interface InboxItem {
  kind: InboxItemKind;
  /** Mention: the comment id. Proposal: the proposal id. Confirmation: the pending action id. */
  id: string;
  created_at: number;
  /** Null only for a confirmation whose artifact has since been purged. */
  artifact_slug: string | null;
  artifact_title: string | null;
  /** Artifact title (mention), proposal title, or confirmation summary. */
  label: string;
  /** Why the item is in this inbox, in one sentence. */
  reason: string;
  /** Exact destination, built by the server: `?comment=<id>`, `?proposals=1&proposal=<id>`, or `/confirm/<id>`. */
  url: string;
  /** The mentioner, the proposal author, or the requester (the viewer) for a confirmation. */
  actor_email: string | null;
  actor_via: 'web' | 'agent' | null;
  /** Confirmations only: when the decision lapses (epoch ms). */
  expires_at: number | null;
}

export interface InboxPage {
  items: InboxItem[];
  /** Opaque keyset cursor for the next page; null on the last page. */
  next_cursor: string | null;
}

export interface TokenSummary {
  id: string;
  name: string;
  prefix: string;
  scopes: string[];
  /** Slugs this token is limited to, or null when it can reach every artifact the user can. */
  artifact_scope: string[] | null;
  created_at: number;
  last_used_at: number | null;
  expires_at: number | null;
  revoked_at: number | null;
}

export interface SessionSummary {
  id: string;
  created_at: number;
  last_seen_at: number;
  expires_at: number;
  revoked_at: number | null;
  user_agent: string | null;
  ip: string | null;
  /** AUTH-3: how the session was established; null for sessions older than the column. */
  auth_method: 'magic_link' | 'oidc' | 'local' | 'plugin' | null;
  current: boolean;
  active: boolean;
}
