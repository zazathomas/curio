import { Fragment, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  ABSOLUTE_MAX_VERSIONS_PER_ARTIFACT,
  DEFAULT_MAX_VERSIONS_PER_ARTIFACT,
} from '@curio/shared/schemas';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { CurioSelect } from '../components/CurioSelect';
import { HorizontalScrollContainer } from '../components/ScrollArea';
import { SkeletonAdminPage } from '../components/Skeleton';
import { ConfirmActionDialog } from '../components/ConfirmActionDialog';
import { GroupsManager } from '../components/GroupsManager';
import { SectionJumpNav, useWorkspaceName } from '../components/SectionJumpNav';
import { UserEmailPicker } from '../components/UserEmailPicker';
import { useToast } from '../components/ToastProvider';
import {
  api,
  ApiError,
  type AdminUserSummary,
  type AssetUsageSummary,
  type AuditVerifyResponse,
  type ConnectorSummary,
  type GroupSummary,
  type MeResponse,
  type OffboardResult,
  type ScimTokenSummary,
} from '../lib/api';
import { ErrorPage } from '../components/ErrorPage';
import './console.css';

/** Audit explorer chips over common action prefixes (evaluated server-side). */
const AUDIT_CHIPS: { id: string; label: string; prefixes: string[] }[] = [
  { id: 'all', label: 'All', prefixes: [] },
  { id: 'auth', label: 'Auth', prefixes: ['auth.'] },
  { id: 'artifacts', label: 'Artifacts', prefixes: ['artifact.'] },
  { id: 'sharing', label: 'Sharing', prefixes: ['share.', 'folder.'] },
  { id: 'confirmations', label: 'Confirmations', prefixes: ['confirmation.'] },
  { id: 'policy', label: 'Policy', prefixes: ['policy.'] },
  { id: 'admin', label: 'Admin', prefixes: ['admin.', 'user.', 'scim.'] },
  { id: 'retention', label: 'Secrets/Retention', prefixes: ['retention.'] },
];

const AUDIT_PAGE_SIZES = [25, 50, 100] as const;
type AuditPageSize = (typeof AUDIT_PAGE_SIZES)[number];
const AUDIT_PAGE_SIZE_OPTIONS = AUDIT_PAGE_SIZES.map((size) => ({
  value: String(size),
  label: `${size} / page`,
}));

function buildAuditQuery(state: {
  auditChip: string;
  actionQuery: string;
  actorQuery: string;
  dateFrom: string;
  dateTo: string;
  page: number;
  pageSize: AuditPageSize;
}) {
  const chip = AUDIT_CHIPS.find((candidate) => candidate.id === state.auditChip) ?? AUDIT_CHIPS[0]!;
  const actionQuery = state.actionQuery.trim();
  const actorQuery = state.actorQuery.trim();
  const fromMs = state.dateFrom ? new Date(`${state.dateFrom}T00:00:00`).getTime() : undefined;
  const toMs = state.dateTo ? new Date(`${state.dateTo}T23:59:59.999`).getTime() : undefined;
  return {
    ...(chip.prefixes.length > 0 ? { action_prefixes: chip.prefixes } : {}),
    ...(actionQuery ? { action_query: actionQuery } : {}),
    ...(actorQuery ? { actor_query: actorQuery } : {}),
    ...(fromMs !== undefined && Number.isFinite(fromMs) ? { from: fromMs } : {}),
    ...(toMs !== undefined && Number.isFinite(toMs) ? { to: toMs } : {}),
    limit: state.pageSize,
    offset: (state.page - 1) * state.pageSize,
  };
}

export interface AdminPageProps {
  me: MeResponse | null;
}

interface AuditEntryView {
  id: number;
  ts: number;
  actor_type: string;
  actor_id: string | null;
  actor_email?: string | null;
  action: string;
  artifact_id: string | null;
  target_email: string | null;
  details: Record<string, unknown> | null;
  prev_hash: string;
}

const POLICY_TOGGLES: { key: string; label: string; hint: string }[] = [
  { key: 'POLICY_PUBLIC_LINKS', label: 'Public links', hint: 'Allows owners to publish anonymous read-only links.' },
  { key: 'POLICY_EDITORS_CAN_INVITE', label: 'Editors can invite', hint: 'Editors may add or change grants.' },
  {
    key: 'POLICY_INVITE_DELIVERY_OVERRIDE',
    label: 'Sharers may choose invite delivery',
    hint: 'Hybrid auth only: let a signed-in user pick email link or single sign-on per invite. SSO-only domains never get an email link; agents always send the default.',
  },
  { key: 'CAP_DOWNLOADS', label: 'Downloads capability', hint: 'Allows artifacts to declare window.curio.download.' },
  { key: 'CAP_STORAGE', label: 'Storage capability', hint: 'Allows artifacts to use per-artifact KV storage (shared or personal) after viewer consent.' },
  { key: 'CAP_AI_COMPLETE', label: 'AI completion (ai.complete)', hint: 'Proxies in-artifact completions to MODEL_BASE_URL (or viewer BYOK) within USER_DAILY_TOKENS.' },
  { key: 'CAP_CONNECTORS', label: 'MCP connectors', hint: 'Allows artifacts to invoke operator-approved MCP connector tools after per-action viewer consent.' },
];

const HASH_PREVIEW_LENGTH = 12;

function shortHash(hash: string): string {
  return `${hash.slice(0, HASH_PREVIEW_LENGTH)}…`;
}

/**
 * Human-readable summary of a broken audit link. The server names the first row whose
 * `prev_hash` does not match, so this never degrades to "row unknown" when a row is reported.
 */
export function describeBrokenChain(result: AuditVerifyResponse): { headline: string; detail: string | null } {
  const badId = result.first_bad_id ?? result.firstBadId ?? null;
  const headline = badId !== null ? `Chain broken at row #${badId}.` : 'Chain broken.';
  const expected = result.expected_prev_hash ?? null;
  const actual = result.actual_prev_hash ?? null;
  if (badId === null || !expected || !actual) return { headline, detail: null };
  return {
    headline,
    detail: `Row #${badId} stores prev_hash ${shortHash(actual)} but the preceding row hashes to ${shortHash(expected)}. The preceding row was altered or this row's prev_hash was rewritten.`,
  };
}

/** Refined console primitives: shared button/field shapes from styles.css + console.css. */
const BUTTON_PRIMARY = 'btn btn-primary';
const BUTTON_DEFAULT = 'btn btn-soft border border-[var(--color-line)] bg-[var(--color-surface)]';
const BUTTON_DANGER = 'btn btn-danger';
const BUTTON_DANGER_OUTLINE = 'btn btn-soft border border-[var(--color-danger)] text-[var(--color-danger)]';
const INPUT = 'console-input';
const SEARCH_INPUT = 'console-input console-input-search';
const BUTTON_SMALL = 'btn btn-ghost btn-sm border border-[var(--color-line)] bg-[var(--color-surface)]';
const BUTTON_SMALL_DANGER = 'btn btn-ghost btn-sm border border-[var(--color-danger)] text-[var(--color-danger)]';

type NoticeTone = 'success' | 'danger';

const NOTICE_CLASS: Record<NoticeTone, string> = {
  success: 'border border-[var(--color-success)] bg-[var(--color-success-soft)] px-3 py-2 text-sm text-[var(--color-success)]',
  danger: 'border border-[var(--color-danger)] bg-[var(--color-danger-soft)] px-3 py-2 text-sm text-[var(--color-danger)]',
};

/** Inline feedback inside a section: an error is announced assertively, an outcome politely. */
function SectionNotice({ tone, testId, children }: { tone: NoticeTone; testId: string; children: ReactNode }) {
  return (
    <p role={tone === 'danger' ? 'alert' : 'status'} data-testid={testId} className={`console-feedback ${NOTICE_CLASS[tone]}`}>
      {children}
    </p>
  );
}

/** A failed list load is not an empty list: say why it is empty or stale, and offer a retry. */
function LoadError({ message, onRetry, testId }: { message: string; onRetry: () => void; testId: string }) {
  return (
    <div
      role="alert"
      data-testid={testId}
      className="console-feedback flex flex-wrap items-center gap-2 border border-[var(--color-danger)] bg-[var(--color-danger-soft)] px-3 py-2 text-sm text-[var(--color-danger)]"
    >
      <span>{message}</span>
      <button type="button" onClick={onRetry} className={BUTTON_SMALL_DANGER}>
        Retry
      </button>
    </div>
  );
}

function DetailRow({ label, value }: { label: string; value: ReactNode }) {
  return (
    <div className="flex gap-3">
      <dt className="w-32 shrink-0 font-mono text-[11px] uppercase tracking-wide text-[var(--color-muted)]">{label}</dt>
      <dd className="min-w-0 flex-1 break-words text-[var(--color-ink)]">{value}</dd>
    </div>
  );
}

/** One counter of the retention sweep report, whichever shape the server used for it. */
function reportCount(report: Record<string, unknown>, key: string): number {
  const value = report[key];
  if (Array.isArray(value)) return value.length;
  return typeof value === 'number' ? value : 0;
}

/** Human summary of a retention sweep (or dry run) for the inline status and the toast. */
export function describeRetentionReport(report: Record<string, unknown>, dryRun: boolean): string {
  return `${dryRun ? 'Dry run' : 'Sweep'}: ${reportCount(report, 'soft_deleted')} soft-deleted, ${reportCount(report, 'purged')} purged, ${reportCount(report, 'held')} protected by legal hold.`;
}

/** A destructive operator action waiting for confirmation. */
type PendingAction =
  | { kind: 'offboard'; target: AdminUserSummary; transferTo: AdminUserSummary | null }
  | { kind: 'takedown'; slug: string; reason: string }
  | { kind: 'hold'; slug: string; held: boolean; reason: string }
  | { kind: 'sweep' }
  | { kind: 'delete-connector'; connector: ConnectorSummary };

interface DialogCopy {
  testIdPrefix: string;
  title: string;
  description: string;
  confirmLabel: string;
  busyLabel: string;
  tone: 'danger' | 'default';
}

/** Copy for the closed dialog: never shown, so the values only need to be well-formed. */
const CLOSED_DIALOG: DialogCopy = {
  testIdPrefix: 'admin-confirm',
  title: 'Confirm',
  description: 'Nothing is waiting for confirmation.',
  confirmLabel: 'Confirm',
  busyLabel: 'Working…',
  tone: 'default',
};

function describePendingAction(pending: PendingAction): DialogCopy {
  switch (pending.kind) {
    case 'offboard':
      return {
        testIdPrefix: 'offboard-confirm',
        title: 'Offboard user',
        description:
          'The user is signed out everywhere, their tokens and invites are revoked, and every group membership is removed. Owned artifacts are transferred or deleted as listed below.',
        confirmLabel: 'Offboard user',
        busyLabel: 'Offboarding…',
        tone: 'danger',
      };
    case 'takedown':
      return {
        testIdPrefix: 'takedown-confirm',
        title: 'Take down artifact',
        description:
          'The artifact is soft-deleted and hidden from everyone but its owner, and the reason is recorded in the audit log. An operator can restore it during the soft-delete grace period.',
        confirmLabel: 'Take down',
        busyLabel: 'Taking down…',
        tone: 'danger',
      };
    case 'hold':
      return pending.held
        ? {
            testIdPrefix: 'legal-hold-confirm',
            title: 'Place legal hold',
            description: 'Retention sweeps, takedowns, and deletion are blocked for this artifact until the hold is released.',
            confirmLabel: 'Place hold',
            busyLabel: 'Placing…',
            tone: 'default',
          }
        : {
            testIdPrefix: 'legal-hold-confirm',
            title: 'Release legal hold',
            description: 'The artifact becomes eligible for retention sweeps and its owner can delete it again.',
            confirmLabel: 'Release hold',
            busyLabel: 'Releasing…',
            tone: 'danger',
          };
    case 'sweep':
      return {
        testIdPrefix: 'retention-sweep-confirm',
        title: 'Run retention sweep now',
        description: 'Expired artifacts are soft-deleted and anything past the grace period is purged permanently. Artifacts under legal hold are left untouched.',
        confirmLabel: 'Run sweep',
        busyLabel: 'Running…',
        tone: 'danger',
      };
    case 'delete-connector':
      return {
        testIdPrefix: 'connector-delete-confirm',
        title: 'Delete connector',
        description: 'Artifacts can no longer call this connector. Adding it again later creates a new entry.',
        confirmLabel: 'Delete connector',
        busyLabel: 'Deleting…',
        tone: 'danger',
      };
  }
}

/** The structured rows shown inside the confirmation dialog. */
function pendingActionDetails(pending: PendingAction): ReactNode {
  switch (pending.kind) {
    case 'offboard':
      return (
        <dl className="space-y-1.5">
          <DetailRow
            label="Target user"
            value={
              <>
                <span className="font-mono">{pending.target.email}</span>
                {pending.target.display_name ? ` — ${pending.target.display_name}` : ''}
              </>
            }
          />
          <DetailRow
            label="Owned artifacts"
            value={
              pending.transferTo ? (
                <>Transferred to the account owned by {pending.transferTo.email}</>
              ) : (
                <>Deleted, except any under legal hold: those stay in place</>
              )
            }
          />
          <DetailRow label="Group memberships" value="All removed; access inherited through groups ends immediately" />
        </dl>
      );
    case 'takedown':
      return (
        <dl className="space-y-1.5">
          <DetailRow label="Artifact" value={<span className="font-mono">{pending.slug}</span>} />
          <DetailRow label="Reason" value={pending.reason || 'Not recorded'} />
        </dl>
      );
    case 'hold':
      return (
        <dl className="space-y-1.5">
          <DetailRow label="Artifact" value={<span className="font-mono">{pending.slug}</span>} />
          <DetailRow label="Action" value={pending.held ? 'Place legal hold' : 'Release legal hold'} />
          <DetailRow label="Reason" value={pending.reason || 'Not recorded'} />
        </dl>
      );
    case 'sweep':
      return <p>Run the sweep with dry-run first to preview what will change.</p>;
    case 'delete-connector':
      return (
        <dl className="space-y-1.5">
          <DetailRow label="Connector" value={pending.connector.name} />
          <DetailRow label="Endpoint" value={<span className="break-all font-mono">{pending.connector.url}</span>} />
          <DetailRow label="Allowed tools" value={pending.connector.allowed_tools.join(', ') || 'none'} />
        </dl>
      );
  }
}

function failureMessage(err: unknown, fallback: string): string {
  return err instanceof ApiError ? err.message : fallback;
}

/** Overlay still-pending optimistic policy intents on a canonical server policy payload. */
export function mergePolicyWithPending(
  serverPolicy: Record<string, unknown>,
  pending: ReadonlyMap<string, unknown>,
): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...serverPolicy };
  for (const [key, value] of pending) merged[key] = value;
  return merged;
}

/** Operator panel: runtime policy, offboarding, retention, groups, connectors, and the audit log. */
export function AdminPage({ me }: AdminPageProps) {
  const toast = useToast();
  const [policy, setPolicy] = useState<Record<string, unknown>>({});
  const [reconcileNotes, setReconcileNotes] = useState<string[]>([]);
  // Policy and branding outcomes are reported inside the Policy section.
  const [policyNotice, setPolicyNotice] = useState<string | null>(null);
  const [policyError, setPolicyError] = useState<string | null>(null);
  const [entries, setEntries] = useState<AuditEntryView[]>([]);
  const [auditTotal, setAuditTotal] = useState(0);
  const [auditPage, setAuditPage] = useState(1);
  const [auditPageSize, setAuditPageSize] = useState<AuditPageSize>(25);
  // Page and page size of the currently rendered `entries` so count/page labels stay in lockstep with the table.
  const [auditLoadedWindow, setAuditLoadedWindow] = useState<{ page: number; pageSize: AuditPageSize }>({
    page: 1,
    pageSize: 25,
  });
  const [auditLoading, setAuditLoading] = useState(false);
  const [auditError, setAuditError] = useState<string | null>(null);
  const [verification, setVerification] = useState<AuditVerifyResponse | null>(null);
  // A failed verify *request* says nothing about the chain, so it is tracked apart from
  // `verification` instead of being reported as a broken chain.
  const [verifyError, setVerifyError] = useState<string | null>(null);
  // True only until the first `refresh()` settles; later refreshes keep the page mounted.
  const [loading, setLoading] = useState(true);
  // Why the policies or the audit log could not be loaded; the page has nothing to show then.
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionFilter, setActionFilter] = useState('');
  const [debouncedActionFilter, setDebouncedActionFilter] = useState('');
  /* Audit explorer filters (evaluated server-side with pagination). */
  const [auditChip, setAuditChip] = useState<string>('all');
  const [actorFilter, setActorFilter] = useState('');
  const [debouncedActorFilter, setDebouncedActorFilter] = useState('');
  const [dateFrom, setDateFrom] = useState('');
  const [dateTo, setDateTo] = useState('');
  const [expandedAuditId, setExpandedAuditId] = useState<number | null>(null);
  /* UI-UX U6: workspace branding editor (persisted under Policies). */
  const [brandNameDraft, setBrandNameDraft] = useState('');
  const [brandBannerTextDraft, setBrandBannerTextDraft] = useState('');
  const [brandBannerToneDraft, setBrandBannerToneDraft] = useState<'neutral' | 'info' | 'warning'>('neutral');
  const [brandLogoUrlDraft, setBrandLogoUrlDraft] = useState('');
  const [brandFaviconUrlDraft, setBrandFaviconUrlDraft] = useState('');
  const [maxVersionsDraft, setMaxVersionsDraft] = useState('0');
  const [purgeGraceDaysDraft, setPurgeGraceDaysDraft] = useState('7');
  const [domainsDraft, setDomainsDraft] = useState('');
  // SSO-only domains: users there sign in through OIDC or the identity plugin, never a magic link.
  const [ssoDomainsDraft, setSsoDomainsDraft] = useState('');
  /* Offboarding picks accounts from the user directory instead of taking raw user ids. */
  const [offboardTarget, setOffboardTarget] = useState<AdminUserSummary | null>(null);
  const [offboardTransfer, setOffboardTransfer] = useState<AdminUserSummary | null>(null);
  const [offboardError, setOffboardError] = useState<string | null>(null);
  const [offboardResult, setOffboardResult] = useState<OffboardResult | null>(null);
  const [takedownSlug, setTakedownSlug] = useState('');
  const [takedownReason, setTakedownReason] = useState('');
  const [takedownError, setTakedownError] = useState<string | null>(null);
  const [takedownNotice, setTakedownNotice] = useState<string | null>(null);
  const [holdSlug, setHoldSlug] = useState('');
  const [holdReason, setHoldReason] = useState('');
  const [holdError, setHoldError] = useState<string | null>(null);
  const [holdNotice, setHoldNotice] = useState<string | null>(null);
  const [retentionReport, setRetentionReport] = useState<string | null>(null);
  const [retentionError, setRetentionError] = useState<string | null>(null);
  const [storage, setStorage] = useState<AssetUsageSummary | null>(null);
  const [storageLoading, setStorageLoading] = useState(false);
  const [storageError, setStorageError] = useState<string | null>(null);
  const [connectors, setConnectors] = useState<ConnectorSummary[]>([]);
  const [connectorsLoading, setConnectorsLoading] = useState(false);
  const [connectorsError, setConnectorsError] = useState<string | null>(null);
  const [connectorSearch, setConnectorSearch] = useState('');
  const [connectorNotice, setConnectorNotice] = useState<string | null>(null);
  const [connectorError, setConnectorError] = useState<string | null>(null);
  const [connectorFormError, setConnectorFormError] = useState<string | null>(null);
  const [addingConnector, setAddingConnector] = useState(false);
  const [connectorName, setConnectorName] = useState('');
  const [connectorUrl, setConnectorUrl] = useState('');
  const [connectorAuth, setConnectorAuth] = useState<ConnectorSummary['auth_kind']>('none');
  const [connectorSecretRef, setConnectorSecretRef] = useState('');
  const [connectorTools, setConnectorTools] = useState('');
  const [groups, setGroups] = useState<GroupSummary[]>([]);
  const [groupsLoading, setGroupsLoading] = useState(false);
  const [groupsError, setGroupsError] = useState<string | null>(null);
  const [scimToken, setScimToken] = useState<string | null>(null);
  const [scimTokens, setScimTokens] = useState<ScimTokenSummary[]>([]);
  // A failed list request is not "no tokens": the list shows why it is empty or stale.
  const [scimTokensError, setScimTokensError] = useState<string | null>(null);
  const [scimNotice, setScimNotice] = useState<string | null>(null);
  const [scimError, setScimError] = useState<string | null>(null);
  // Two-step revoke (confirmation before the request): the row shows Confirm/Cancel until resolved.
  const [pendingRevokeScim, setPendingRevokeScim] = useState<ScimTokenSummary | null>(null);
  // In-flight revoke, keyed by token id: Confirm/Cancel and every Revoke trigger stay
  // disabled until the request and the follow-up list refresh have settled.
  const [revokingScimId, setRevokingScimId] = useState<string | null>(null);
  const scimRevokeConfirmRef = useRef<HTMLButtonElement | null>(null);
  // One confirmation dialog serves every destructive action; `pendingAction` names the action.
  const [pendingAction, setPendingAction] = useState<PendingAction | null>(null);
  const [pendingBusy, setPendingBusy] = useState(false);
  const [pendingError, setPendingError] = useState<string | null>(null);
  // Monotonic guards keep late responses from older refreshes/loaders overwriting newer state.
  const refreshSeqRef = useRef(0);
  const auditSeqRef = useRef(0);
  const auditInitializedRef = useRef(false);
  const storageSeqRef = useRef(0);
  const connectorsSeqRef = useRef(0);
  const groupsSeqRef = useRef(0);
  const scimSeqRef = useRef(0);
  // Policy toggles are serialized per key and merged with any newer optimistic intent.
  const policyRef = useRef<Record<string, unknown>>({});
  const serverPolicyRef = useRef<Record<string, unknown>>({});
  const policyQueuesRef = useRef(new Map<string, Promise<void>>());
  const policyPendingRef = useRef(new Map<string, unknown>());
  const policyIntentSeqRef = useRef(new Map<string, number>());
  // Blob URLs are revoked after a delay (Safari/Firefox need the URL alive through the click);
  // the timers are cleared on unmount.
  const exportRevokeTimersRef = useRef(new Map<number, string>());
  const [connectorBusy, setConnectorBusy] = useState<ReadonlySet<string>>(() => new Set());
  const connectorBusyRef = useRef(new Set<string>());
  const [dryRunBusy, setDryRunBusy] = useState(false);
  const dryRunBusyRef = useRef(false);
  const [mintingScim, setMintingScim] = useState(false);
  const mintingScimRef = useRef(false);
  // Snapshot of the active audit filters/page so post-mutation reloads keep the operator's view.
  const auditQueryRef = useRef({
    auditChip,
    actionQuery: debouncedActionFilter,
    actorQuery: debouncedActorFilter,
    dateFrom,
    dateTo,
    page: auditPage,
    pageSize: auditPageSize,
  });
  auditQueryRef.current = {
    auditChip,
    actionQuery: debouncedActionFilter,
    actorQuery: debouncedActorFilter,
    dateFrom,
    dateTo,
    page: auditPage,
    pageSize: auditPageSize,
  };

  /** Reload only the SCIM token list; a failure is reported in place, never as an empty list. */
  const loadScimTokens = async (): Promise<void> => {
    const seq = ++scimSeqRef.current;
    try {
      const result = await api.scimTokens();
      if (seq !== scimSeqRef.current) return;
      setScimTokens(result.tokens);
      setScimTokensError(null);
    } catch (err) {
      if (seq !== scimSeqRef.current) return;
      setScimTokensError(
        err instanceof ApiError ? `Could not load SCIM tokens: ${err.message}` : 'Could not load SCIM tokens.',
      );
    }
  };

  /* The secondary lists (storage, connectors, groups) each report a failed load in place, with a
     retry. A failure keeps the last loaded rows on screen instead of replacing them with []. */

  const loadStorage = async (): Promise<void> => {
    const seq = ++storageSeqRef.current;
    setStorageLoading(true);
    try {
      const result = await api.adminStorage();
      if (seq !== storageSeqRef.current) return;
      setStorage(result);
      setStorageError(null);
    } catch (err) {
      if (seq !== storageSeqRef.current) return;
      setStorageError(err instanceof ApiError ? err.message : 'The storage service did not answer.');
    } finally {
      if (seq === storageSeqRef.current) setStorageLoading(false);
    }
  };

  const loadConnectors = async (): Promise<void> => {
    const seq = ++connectorsSeqRef.current;
    setConnectorsLoading(true);
    try {
      const result = await api.connectors();
      if (seq !== connectorsSeqRef.current) return;
      setConnectors(result.connectors);
      setConnectorsError(null);
    } catch (err) {
      if (seq !== connectorsSeqRef.current) return;
      setConnectorsError(err instanceof ApiError ? err.message : 'The connector service did not answer.');
    } finally {
      if (seq === connectorsSeqRef.current) setConnectorsLoading(false);
    }
  };

  const loadGroups = async (): Promise<void> => {
    const seq = ++groupsSeqRef.current;
    setGroupsLoading(true);
    try {
      const result = await api.groups();
      if (seq !== groupsSeqRef.current) return;
      setGroups(result.groups);
      setGroupsError(null);
    } catch (err) {
      if (seq !== groupsSeqRef.current) return;
      setGroupsError(err instanceof ApiError ? err.message : 'The group service did not answer.');
    } finally {
      if (seq === groupsSeqRef.current) setGroupsLoading(false);
    }
  };

  /** Reload the active audit page using the currently selected server-side filters. */
  const loadAudit = async (options?: { reportError?: boolean }): Promise<void> => {
    const seq = ++auditSeqRef.current;
    const current = auditQueryRef.current;
    setAuditLoading(true);
    try {
      const result = await api.audit(buildAuditQuery(current));
      if (seq !== auditSeqRef.current) return;
      const total = typeof result.total === 'number' ? result.total : result.entries.length;
      const maxPage = Math.max(1, Math.ceil(total / current.pageSize));
      if (current.page > maxPage) {
        setAuditTotal(total);
        setAuditPage(maxPage);
        return;
      }
      setEntries(result.entries as AuditEntryView[]);
      setAuditTotal(total);
      setAuditLoadedWindow({ page: current.page, pageSize: current.pageSize });
      setAuditError(null);
    } catch (err) {
      if (seq !== auditSeqRef.current) return;
      if (options?.reportError) {
        setAuditError(err instanceof ApiError ? err.message : 'Could not load audit entries.');
      }
    } finally {
      if (seq === auditSeqRef.current) setAuditLoading(false);
    }
  };

  const adoptPolicy = (nextPolicy: Record<string, unknown>): void => {
    serverPolicyRef.current = nextPolicy;
    policyRef.current = nextPolicy;
    setPolicy(nextPolicy);
  };

  /** Seed the policy inputs and branding editor from a canonical policy payload. */
  const seedPolicyDrafts = (nextPolicy: Record<string, unknown>): void => {
    setBrandNameDraft(String(nextPolicy.BRAND_NAME ?? 'Curio'));
    setBrandBannerTextDraft(String(nextPolicy.BRAND_BANNER_TEXT ?? ''));
    const tone = nextPolicy.BRAND_BANNER_TONE;
    setBrandBannerToneDraft(tone === 'info' || tone === 'warning' ? tone : 'neutral');
    setBrandLogoUrlDraft(String(nextPolicy.BRAND_LOGO_URL ?? ''));
    setBrandFaviconUrlDraft(String(nextPolicy.BRAND_FAVICON_URL ?? ''));
    setMaxVersionsDraft(String(nextPolicy.MAX_VERSIONS_PER_ARTIFACT ?? 0));
    setPurgeGraceDaysDraft(String(nextPolicy.RETENTION_PURGE_GRACE_DAYS ?? 7));
    setDomainsDraft(
      Array.isArray(nextPolicy.POLICY_EMAIL_DOMAINS)
        ? (nextPolicy.POLICY_EMAIL_DOMAINS as string[]).join(',')
        : '',
    );
    setSsoDomainsDraft(
      Array.isArray(nextPolicy.POLICY_SSO_DOMAINS)
        ? (nextPolicy.POLICY_SSO_DOMAINS as string[]).join(',')
        : '',
    );
  };

  const refresh = async (): Promise<void> => {
    const seq = ++refreshSeqRef.current;
    const auditSeq = ++auditSeqRef.current;
    auditInitializedRef.current = true;
    const currentAudit = auditQueryRef.current;
    // A full refresh invalidates the two-step confirmation along with the rows it names.
    setPendingRevokeScim(null);
    setLoadError(null);
    setAuditError(null);
    try {
      const [policyResult, auditResult] = await Promise.all([
        api.policies(),
        api.audit(buildAuditQuery(currentAudit)),
        loadStorage(),
        loadConnectors(),
        loadGroups(),
      ]);
      if (seq !== refreshSeqRef.current) return;
      adoptPolicy(policyResult.policy);
      setReconcileNotes(policyResult.reconcile_notes ?? []);
      if (auditSeq === auditSeqRef.current) {
        const total = typeof auditResult.total === 'number' ? auditResult.total : auditResult.entries.length;
        setEntries(auditResult.entries as AuditEntryView[]);
        setAuditTotal(total);
        setAuditLoadedWindow({ page: currentAudit.page, pageSize: currentAudit.pageSize });
        const maxPage = Math.max(1, Math.ceil(total / currentAudit.pageSize));
        if (currentAudit.page > maxPage) setAuditPage(maxPage);
      }
      // UI-UX U6: seed the branding editor with the live values.
      seedPolicyDrafts(policyResult.policy);
      await loadScimTokens();
    } catch (err) {
      if (seq !== refreshSeqRef.current) return;
      setLoadError(err instanceof ApiError ? err.message : 'Could not load operator data.');
    } finally {
      if (seq === refreshSeqRef.current) setLoading(false);
    }
  };

  // Declared before the early returns below: the mount effect calls it after a render
  // that may have bailed out at the loading skeleton, so it must never be in the TDZ.
  const verifyChain = async (): Promise<void> => {
    setVerifyError(null);
    try {
      setVerification(await api.verifyAudit());
    } catch (err) {
      // Keep the last result; only the request failed, which is not evidence of tampering.
      setVerifyError(err instanceof ApiError ? err.message : 'Could not verify the audit chain.');
    }
  };

  useEffect(() => {
    if (me?.user?.is_operator) void refresh();
  }, [me?.user?.is_operator]);

  /* Two-step SCIM revoke: focus lands on Confirm when the inline prompt appears, so the
     decision is announced instead of leaving focus on a button that just unmounted. */
  useEffect(() => {
    if (pendingRevokeScim) scimRevokeConfirmRef.current?.focus();
  }, [pendingRevokeScim]);

  useEffect(() => {
    const timers = exportRevokeTimersRef.current;
    return () => {
      for (const [timer, url] of timers) {
        window.clearTimeout(timer);
        URL.revokeObjectURL(url);
      }
      timers.clear();
    };
  }, []);

  /* Debounce free-text audit filters so typing stays smooth without spamming the server. */
  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedActionFilter((prev) => {
        if (prev === actionFilter) return prev;
        setAuditPage(1);
        setExpandedAuditId(null);
        return actionFilter;
      });
    }, 200);
    return () => window.clearTimeout(timer);
  }, [actionFilter]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedActorFilter((prev) => {
        if (prev === actorFilter) return prev;
        setAuditPage(1);
        setExpandedAuditId(null);
        return actorFilter;
      });
    }, 200);
    return () => window.clearTimeout(timer);
  }, [actorFilter]);

  /* Fetch the requested audit page whenever server-side filters, page, or page size change. */
  useEffect(() => {
    if (!me?.user?.is_operator || !auditInitializedRef.current) return;
    void loadAudit({ reportError: true });
  }, [
    me?.user?.is_operator,
    auditChip,
    debouncedActionFilter,
    debouncedActorFilter,
    dateFrom,
    dateTo,
    auditPage,
    auditPageSize,
  ]);

  /* UI-UX U6: the KPI strip verifies the chain once on mount. */
  useEffect(() => {
    if (!me?.user?.is_operator) return;
    void verifyChain();
  }, [me?.user?.is_operator]);

  const auditTotalPages = Math.max(1, Math.ceil(auditTotal / auditLoadedWindow.pageSize));
  const auditStart =
    auditTotal === 0 || entries.length === 0 ? 0 : (auditLoadedWindow.page - 1) * auditLoadedWindow.pageSize + 1;
  const auditEnd =
    auditTotal === 0 || entries.length === 0
      ? 0
      : Math.min(auditTotal, (auditLoadedWindow.page - 1) * auditLoadedWindow.pageSize + entries.length);
  const auditRangeLabel = auditTotal === 0 ? '0 matching' : `Showing ${auditStart}–${auditEnd} of ${auditTotal}`;

  /* Live connector search: name, endpoint, auth, or any allowed tool. */
  const filteredConnectors = useMemo<ConnectorSummary[]>(() => {
    const needle = connectorSearch.trim().toLowerCase();
    return connectors.filter((connector) => {
      if (needle === '') return true;
      const haystack =
        `${connector.name}\n${connector.url}\n${connector.auth_kind}\n${connector.allowed_tools.join(' ')}`.toLowerCase();
      return haystack.includes(needle);
    });
  }, [connectors, connectorSearch]);

  const operator = me?.user ?? null;
  const workspaceName = useWorkspaceName();
  const enabledPolicies = POLICY_TOGGLES.filter((toggle) => Boolean(policy[toggle.key])).length;
  const jumpItems = [
    { id: 'policies-heading', label: 'Policies', badge: `${enabledPolicies}/${POLICY_TOGGLES.length}` },
    { id: 'offboarding-heading', label: 'Offboarding' },
    { id: 'retention-heading', label: 'Retention' },
    { id: 'groups-heading', label: 'Groups', badge: groups.length },
    { id: 'connectors-heading', label: 'Connectors', badge: connectors.length },
    { id: 'storage-heading', label: 'Storage', badge: storage?.total_assets },
    { id: 'audit-heading', label: 'Audit', badge: auditTotal },
  ];
  const pendingCopy = pendingAction ? describePendingAction(pendingAction) : CLOSED_DIALOG;

  if (!me?.authenticated || !me.user?.is_operator) {
    return (
      <ErrorPage
        status={!me?.authenticated ? 401 : 403}
        authenticated={Boolean(me?.authenticated)}
        detail={me?.authenticated ? 'Ask the deployment owner to add your email to OPERATOR_EMAILS.' : undefined}
        // This 403 is about the operator role, not a missing artifact.
        showArtifactHint={false}
      />
    );
  }

  if (loading) {
    return <SkeletonAdminPage />;
  }

  const togglePolicy = async (key: string, value: unknown): Promise<void> => {
    setPolicyError(null);
    setPolicyNotice(null);
    // Optimistic: reflect the toggle immediately so the control stays in sync.
    const seq = (policyIntentSeqRef.current.get(key) ?? 0) + 1;
    policyIntentSeqRef.current.set(key, seq);
    policyPendingRef.current.set(key, value);
    const optimistic = { ...policyRef.current, [key]: value };
    policyRef.current = optimistic;
    setPolicy(optimistic);
    const queue = policyQueuesRef.current.get(key) ?? Promise.resolve();
    const run = async (): Promise<void> => {
      try {
        const result = await api.updatePolicies({ [key]: value });
        serverPolicyRef.current = result.policy;
        // Check against the latest intent *after* the response: a newer toggle may have queued
        // while this request was in flight and must keep its optimistic value.
        const isLatest = policyIntentSeqRef.current.get(key) === seq;
        if (isLatest) policyPendingRef.current.delete(key);
        // Keep newer optimistic intents for every key still in flight.
        const merged = mergePolicyWithPending(result.policy, policyPendingRef.current);
        policyRef.current = merged;
        setPolicy(merged);
        if (isLatest) {
          seedPolicyDrafts(merged);
          const reconciliation = result.reconciliation as { notes?: string[]; publicArtifactsUnpublished?: number };
          const notes = Array.isArray(reconciliation.notes) ? reconciliation.notes : [];
          setReconcileNotes(notes);
          const summary =
            notes.length > 0
              ? `Policy updated. Reconciliation: ${notes.join('; ')}`
              : 'Policy updated.';
          setPolicyNotice(summary);
          toast({ title: 'Policy updated', description: String(key), tone: 'success' });
          // Only the audit slice can have changed with this toggle.
          await loadAudit();
        }
      } catch (err) {
        if (policyIntentSeqRef.current.get(key) !== seq) return;
        policyPendingRef.current.delete(key);
        const reverted = { ...policyRef.current };
        const fallback = serverPolicyRef.current[key];
        if (fallback === undefined) delete reverted[key];
        else reverted[key] = fallback;
        policyRef.current = reverted;
        setPolicy(reverted);
        const message = failureMessage(err, 'Could not update the policy.');
        setPolicyError(message);
        toast({ title: 'Policy not updated', description: message, tone: 'danger' });
      }
    };
    const next = queue.catch(() => undefined).then(run);
    policyQueuesRef.current.set(key, next);
    await next;
  };

  /* UI-UX U6: save workspace branding under Policies. */
  const saveBranding = async (): Promise<void> => {
    setPolicyError(null);
    setPolicyNotice(null);
    try {
      const result = await api.updatePolicies({
        BRAND_NAME: brandNameDraft.trim() || 'Curio',
        BRAND_BANNER_TEXT: brandBannerTextDraft.trim().slice(0, 200),
        BRAND_BANNER_TONE: brandBannerToneDraft,
        BRAND_LOGO_URL: brandLogoUrlDraft.trim().slice(0, 500),
        BRAND_FAVICON_URL: brandFaviconUrlDraft.trim().slice(0, 500),
      });
      serverPolicyRef.current = result.policy;
      const merged = mergePolicyWithPending(result.policy, policyPendingRef.current);
      policyRef.current = merged;
      setPolicy(merged);
      setPolicyNotice('Workspace branding updated.');
      toast({ title: 'Branding saved', description: 'The workspace name and banner now appear for everyone.', tone: 'success' });
    } catch (err) {
      const message = failureMessage(err, 'Could not update branding.');
      setPolicyError(message);
      toast({ title: 'Branding not saved', description: message, tone: 'danger' });
    }
  };

  const exportChain = async (): Promise<void> => {
    try {
      const result = await api.exportAudit();
      const blob = new Blob([result.jsonl], { type: 'application/x-ndjson' });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = `curio-audit-${Date.now()}.jsonl`;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      // Safari/Firefox may abort the download if the blob URL is revoked synchronously.
      const timer = window.setTimeout(() => {
        URL.revokeObjectURL(url);
        exportRevokeTimersRef.current.delete(timer);
      }, 10_000);
      exportRevokeTimersRef.current.set(timer, url);
    } catch (err) {
      toast({ title: 'Export failed', description: failureMessage(err, 'Could not export the audit log.'), tone: 'danger' });
    }
  };

  /** A refusal is shown inside the open dialog and, once it is dismissed, in its section. */
  const reportPendingFailure = (pending: PendingAction, message: string): void => {
    setPendingError(message);
    switch (pending.kind) {
      case 'offboard':
        setOffboardError(message);
        break;
      case 'takedown':
        setTakedownError(message);
        break;
      case 'hold':
        setHoldError(message);
        break;
      case 'sweep':
        setRetentionError(message);
        break;
      case 'delete-connector':
        setConnectorError(message);
        break;
    }
    toast({ title: 'Action failed', description: message, tone: 'danger' });
  };

  /* Offboarding: both accounts come from the user directory picker, so the request carries an
     email and the server resolves the account (it also accepts a user id). */

  const chooseOffboardTarget = (user: AdminUserSummary | null): void => {
    setOffboardTarget(user);
    setOffboardError(null);
    // The new owner can never be the person being offboarded.
    if (user && offboardTransfer && offboardTransfer.id === user.id) setOffboardTransfer(null);
  };

  const requestOffboard = (): void => {
    setOffboardError(null);
    if (!offboardTarget) {
      setOffboardError('Choose the user to offboard first.');
      return;
    }
    if (operator && offboardTarget.id === operator.id) {
      setOffboardError('Operators cannot offboard their own account.');
      toast({ title: 'Offboarding refused', description: 'Operators cannot offboard their own account.', tone: 'warning' });
      return;
    }
    if (offboardTransfer && offboardTransfer.id === offboardTarget.id) {
      setOffboardError('Choose someone other than the offboarded user to receive the artifacts, or leave it empty.');
      return;
    }
    setPendingAction({ kind: 'offboard', target: offboardTarget, transferTo: offboardTransfer });
  };

  const requestTakedown = (): void => {
    setTakedownNotice(null);
    const slug = takedownSlug.trim();
    if (!slug) {
      setTakedownError('Enter the slug of the artifact to take down.');
      return;
    }
    setTakedownError(null);
    setPendingAction({ kind: 'takedown', slug, reason: takedownReason.trim() });
  };

  const requestHold = (held: boolean): void => {
    setHoldNotice(null);
    const slug = holdSlug.trim();
    if (!slug) {
      setHoldError(held ? 'Enter the slug of the artifact to place the hold on.' : 'Enter the slug of the artifact to release.');
      return;
    }
    setHoldError(null);
    setPendingAction({ kind: 'hold', slug, held, reason: holdReason.trim() });
  };

  /** Dry run: previews the sweep without changing anything, so it needs no confirmation. */
  const dryRunRetention = async (): Promise<void> => {
    if (dryRunBusyRef.current) return;
    dryRunBusyRef.current = true;
    setDryRunBusy(true);
    setRetentionError(null);
    try {
      const summary = describeRetentionReport(await api.runRetention(true), true);
      setRetentionReport(summary);
      toast({ title: 'Dry run complete', description: summary, tone: 'info' });
    } catch (err) {
      const message = failureMessage(err, 'Could not run the retention sweep.');
      setRetentionError(message);
      toast({ title: 'Dry run failed', description: message, tone: 'danger' });
    } finally {
      dryRunBusyRef.current = false;
      setDryRunBusy(false);
    }
  };

  const mintScimToken = async (): Promise<void> => {
    if (mintingScimRef.current) return;
    mintingScimRef.current = true;
    setMintingScim(true);
    setScimError(null);
    setScimNotice(null);
    try {
      const result = await api.createScimToken('idp');
      setScimToken(result.token);
      setScimNotice('SCIM token minted. Copy it now; it is not shown again.');
      toast({ title: 'SCIM token minted', description: 'Copy the token now; it will not be shown again.', tone: 'success' });
      // The new credential joins the list without its secret. `loadScimTokens` reports its
      // own failure, so a stale list never misreports a token that was minted successfully.
      await loadScimTokens();
    } catch (err) {
      const message = failureMessage(err, 'Could not mint a SCIM token.');
      setScimError(message);
      toast({ title: 'SCIM token not minted', description: message, tone: 'danger' });
    } finally {
      mintingScimRef.current = false;
      setMintingScim(false);
    }
  };

  const revokeScimToken = async (): Promise<void> => {
    const token = pendingRevokeScim;
    if (!token || revokingScimId !== null) return;
    setScimError(null);
    setScimNotice(null);
    setRevokingScimId(token.id);
    try {
      await api.revokeScimToken(token.id);
      setScimNotice(`Revoked SCIM token "${token.name}".`);
      toast({ title: 'SCIM token revoked', description: `Token "${token.name}" can no longer call the SCIM API.`, tone: 'success' });
      // Revoked credentials disappear from the operator list; the audit row keeps the history.
      // `loadScimTokens` swallows its own errors, so only a failed revoke reaches the catch.
      await loadScimTokens();
      setPendingRevokeScim(null);
    } catch (err) {
      // The confirmation stays open so the operator can retry the same token.
      const message = failureMessage(err, 'Could not revoke the SCIM token.');
      setScimError(message);
      toast({ title: 'SCIM token not revoked', description: message, tone: 'danger' });
    } finally {
      setRevokingScimId(null);
    }
  };

  const createConnector = async (event: React.FormEvent): Promise<void> => {
    event.preventDefault();
    setConnectorNotice(null);
    setConnectorFormError(null);
    const name = connectorName.trim().toLowerCase();
    const url = connectorUrl.trim();
    if (!name) {
      setConnectorFormError('Enter a connector name.');
      return;
    }
    if (!url) {
      setConnectorFormError('Enter the MCP endpoint URL.');
      return;
    }
    setAddingConnector(true);
    try {
      await api.createConnector({
        name,
        url,
        auth_kind: connectorAuth,
        ...(connectorAuth === 'bearer' && connectorSecretRef.trim()
          ? { auth_secret_ref: connectorSecretRef.trim() }
          : {}),
        allowed_tools: connectorTools
          .split(',')
          .map((tool) => tool.trim())
          .filter((tool) => tool.length > 0),
      });
      setConnectorName('');
      setConnectorUrl('');
      setConnectorSecretRef('');
      setConnectorTools('');
      setConnectorNotice(`Connector "${name}" added.`);
      toast({ title: 'Connector added', description: `"${name}" is ready to approve for artifacts.`, tone: 'success' });
      await loadConnectors();
    } catch (err) {
      const message = failureMessage(err, 'Could not add the connector.');
      setConnectorFormError(message);
      toast({ title: 'Connector not added', description: message, tone: 'danger' });
    } finally {
      setAddingConnector(false);
    }
  };

  const guardConnectorAction = async (busyKey: string, action: () => Promise<void>): Promise<void> => {
    if (connectorBusyRef.current.has(busyKey)) return;
    connectorBusyRef.current.add(busyKey);
    setConnectorBusy((prev) => new Set(prev).add(busyKey));
    try {
      await action();
    } finally {
      connectorBusyRef.current.delete(busyKey);
      setConnectorBusy((prev) => {
        if (!prev.has(busyKey)) return prev;
        const next = new Set(prev);
        next.delete(busyKey);
        return next;
      });
    }
  };

  const toggleConnector = async (connector: ConnectorSummary): Promise<void> => {
    await guardConnectorAction(`toggle:${connector.id}`, async () => {
      setConnectorNotice(null);
      setConnectorError(null);
      const next = !connector.enabled;
      try {
        await api.updateConnector(connector.id, { enabled: next });
        setConnectorNotice(`Connector "${connector.name}" ${next ? 'enabled' : 'disabled'}.`);
        toast({ title: 'Connector updated', description: `"${connector.name}" is now ${next ? 'enabled' : 'disabled'}.`, tone: 'success' });
        await loadConnectors();
      } catch (err) {
        const message = failureMessage(err, 'Could not update the connector.');
        setConnectorError(message);
        toast({ title: 'Connector not updated', description: message, tone: 'danger' });
      }
    });
  };

  const probeConnector = async (id: string): Promise<void> => {
    await guardConnectorAction(`probe:${id}`, async () => {
      setConnectorNotice(null);
      setConnectorError(null);
      try {
        const result = await api.probeConnector(id);
        const summary = `Connector advertises: ${result.tools.join(', ') || 'no tools'}${result.server ? ` (${result.server})` : ''}`;
        setConnectorNotice(summary);
        toast({ title: 'Probe complete', description: summary, tone: 'info' });
      } catch (err) {
        const message = failureMessage(err, 'Could not probe the connector.');
        setConnectorError(message);
        toast({ title: 'Probe failed', description: message, tone: 'danger' });
      }
    });
  };

  /** Runs the confirmed action. A refusal keeps the dialog open (with the reason inside it). */
  const confirmPendingAction = async (): Promise<void> => {
    const pending = pendingAction;
    if (!pending || pendingBusy) return;
    setPendingBusy(true);
    setPendingError(null);
    try {
      if (pending.kind === 'offboard') {
        const result = await api.offboard(
          pending.target.email,
          pending.transferTo ? { transferToEmail: pending.transferTo.email } : undefined,
        );
        setOffboardResult(result);
        setOffboardTarget(null);
        setOffboardTransfer(null);
        toast({
          title: 'User offboarded',
          description: `${pending.target.email} is signed out everywhere; tokens, invites, and group memberships are cleared.`,
          tone: 'success',
        });
      } else if (pending.kind === 'takedown') {
        await api.takedown(pending.slug, pending.reason);
        setTakedownNotice(`Artifact "${pending.slug}" taken down.`);
        setTakedownSlug('');
        setTakedownReason('');
        toast({ title: 'Artifact taken down', description: `The reason "${pending.reason || 'not recorded'}" is in the audit log.`, tone: 'success' });
      } else if (pending.kind === 'hold') {
        const result = await api.setLegalHold(pending.slug, pending.held, pending.reason || undefined);
        setHoldNotice(
          result.legal_hold
            ? `Legal hold placed on "${pending.slug}": retention and deletion are blocked.`
            : `Legal hold released on "${pending.slug}".`,
        );
        setHoldSlug('');
        setHoldReason('');
        toast({
          title: result.legal_hold ? 'Legal hold placed' : 'Legal hold released',
          description: `Artifact "${pending.slug}".`,
          tone: 'success',
        });
      } else if (pending.kind === 'sweep') {
        const summary = describeRetentionReport(await api.runRetention(false), false);
        setRetentionReport(summary);
        toast({ title: 'Retention sweep complete', description: summary, tone: 'success' });
      } else {
        await api.deleteConnector(pending.connector.id);
        setConnectorNotice(`Deleted connector "${pending.connector.name}".`);
        toast({ title: 'Connector deleted', description: `"${pending.connector.name}" can no longer be called.`, tone: 'success' });
      }
      setPendingAction(null);
      // Reload only the slices this action can have changed; every action writes an audit row.
      const refreshTasks: Promise<unknown>[] = [loadAudit()];
      if (pending.kind === 'offboard') refreshTasks.push(loadGroups(), loadStorage());
      else if (pending.kind === 'delete-connector') refreshTasks.push(loadConnectors());
      else if (pending.kind === 'sweep') refreshTasks.push(loadStorage());
      await Promise.all(refreshTasks);
    } catch (err) {
      reportPendingFailure(pending, failureMessage(err, 'The request failed.'));
    } finally {
      setPendingBusy(false);
    }
  };

  const closePendingAction = (open: boolean): void => {
    if (open || pendingBusy) return;
    setPendingAction(null);
    setPendingError(null);
  };

  const brokenChain = verification && !verification.ok ? describeBrokenChain(verification) : null;

  return (
    <div className="console-page">
      <header className="console-head">
        <div className="console-head-text">
          <nav aria-label="Breadcrumb" className="console-crumb" data-testid="admin-breadcrumb">
            <span>{workspaceName}</span>
            <span aria-hidden="true">/</span>
            <span aria-current="page">Operator</span>
          </nav>
          <h1 className="console-title">Operator panel</h1>
          <p className="console-lead">
            Runtime policy, reconciliation, offboarding, takedown, and the hash-chained audit log.
          </p>
        </div>
      </header>

      {/* Jump nav for every operator section, with a live count where the section has one. */}
      <SectionJumpNav items={jumpItems} ariaLabel="Operator sections" />

      {loadError ? (
        <div
          className="console-feedback flex flex-wrap items-center gap-2 border border-[var(--color-danger)] bg-[var(--color-danger-soft)] px-3 py-2 text-sm text-[var(--color-danger)]"
          role="alert"
          data-testid="admin-load-error"
        >
          <span>{loadError}</span>
          <button type="button" onClick={() => void refresh()} className={BUTTON_SMALL_DANGER}>
            Retry
          </button>
        </div>
      ) : null}
      {reconcileNotes.length > 0 ? (
        <ul className="console-feedback border border-[var(--color-warning)] bg-[var(--color-warning-soft)] px-3 py-2 text-sm text-[var(--color-warning)]">
          {reconcileNotes.map((note) => (
            <li key={note}>Reconciliation: {note}</li>
          ))}
        </ul>
      ) : null}

      {/* UI-UX U6: overview KPI strip. */}
      <section aria-label="Overview" className="console-kpi-grid" data-testid="kpi-strip">
        <div className="console-kpi curio-card">
          <p className="console-kpi-label">Audit chain</p>
          {verifyError ? (
            <>
              <p className="console-pill is-warning mt-1 w-fit" data-testid="kpi-chain-error">
                Verify error
              </p>
              <p className="console-kpi-note break-words">{verifyError}</p>
              <button type="button" onClick={() => void verifyChain()} className="btn btn-ghost mt-1 w-fit">
                Retry verify
              </button>
            </>
          ) : verification ? (
            <>
              <p
                className={`console-pill mt-1 w-fit ${verification.ok ? 'is-positive' : 'is-danger'}`}
                data-testid="kpi-chain-status"
              >
                {verification.ok ? 'Verified' : 'Failed'}
              </p>
              <p className="console-kpi-value">
                {verification.rows} <small>rows</small>
              </p>
            </>
          ) : (
            <p className="console-kpi-note">Checking…</p>
          )}
        </div>
        <div className="console-kpi curio-card">
          <p className="console-kpi-label">Asset storage</p>
          {storage ? (
            <>
              <p className="console-kpi-value" data-testid="kpi-storage">
                {storage.total_assets} files · {(storage.total_bytes / (1024 * 1024)).toFixed(2)} MiB
              </p>
              {Number(policy.MAX_USER_ASSET_BYTES ?? 0) > 0 && storage.by_user.length > 0 ? (
                (() => {
                  const quota = Number(policy.MAX_USER_ASSET_BYTES);
                  const heaviest = [...storage.by_user].sort((a, b) => b.bytes - a.bytes)[0]!;
                  const ratio = Math.min(100, Math.round((heaviest.bytes / quota) * 100));
                  return (
                    <div className="mt-1">
                      <div
                        role="progressbar"
                        aria-valuenow={ratio}
                        aria-valuemin={0}
                        aria-valuemax={100}
                        aria-label="Heaviest user asset usage"
                        className="console-progress"
                      >
                        <div className="console-progress-fill" style={{ width: `${ratio}%` }} />
                      </div>
                      <p className="console-kpi-note">Top user at {ratio}% of the per-user quota</p>
                    </div>
                  );
                })()
              ) : null}
            </>
          ) : (
            <p className="console-kpi-note">No metrics</p>
          )}
        </div>
        <div className="console-kpi curio-card">
          <p className="console-kpi-label">Active connectors</p>
          <p className="console-kpi-value" data-testid="kpi-connectors">
            {connectors.filter((connector) => connector.enabled).length} <small>of {connectors.length} enabled</small>
          </p>
        </div>
        <div className="console-kpi curio-card">
          <p className="console-kpi-label">Groups</p>
          <p className="console-kpi-value" data-testid="kpi-groups">
            {groups.length} <small>group{groups.length === 1 ? '' : 's'}</small>
          </p>
        </div>
      </section>

      <section className="console-card curio-card" aria-labelledby="policies-heading">
        <div className="console-card-head">
          <div className="console-card-heading">
            <h2 id="policies-heading" className="console-card-title scroll-mt-28">
              Policy
            </h2>
            <p className="console-card-desc">
              Tightening a policy reconciles existing state (public links disabled, disallowed invites expired) with audit entries.
            </p>
          </div>
        </div>
        <div className="console-card-body">
        <div className="space-y-2">
          {policyNotice ? (
            <SectionNotice tone="success" testId="policy-notice">
              {policyNotice}
            </SectionNotice>
          ) : null}
          {policyError ? (
            <SectionNotice tone="danger" testId="policy-error">
              {policyError}
            </SectionNotice>
          ) : null}
        </div>
        <ul className="mt-3 space-y-2 text-sm">
          {POLICY_TOGGLES.map((toggle) => (
            <li key={toggle.key} className="flex items-start gap-2">
              <input
                id={`policy-${toggle.key}`}
                type="checkbox"
                checked={Boolean(policy[toggle.key])}
                onChange={(event) => void togglePolicy(toggle.key, event.target.checked)}
              />
              <label htmlFor={`policy-${toggle.key}`}>
                <span className="console-label">{toggle.label}</span>
                <span className="console-hint mt-0.5 block">{toggle.hint}</span>
              </label>
            </li>
          ))}
          <li className="flex flex-wrap items-center gap-2">
            <label className="console-label" htmlFor="policy-agent-share">
              Agent share confirmation
            </label>
            <CurioSelect
              id="policy-agent-share"
              aria-label="Agent share confirmation"
              value={String(policy.POLICY_AGENT_SHARE_CONFIRMATION ?? 'all')}
              onChange={(val) => void togglePolicy('POLICY_AGENT_SHARE_CONFIRMATION', val)}
              options={[
                { value: 'all', label: 'all agent shares' },
                { value: 'external', label: 'external domains only' },
                { value: 'off', label: 'off' },
              ]}
            />
          </li>
          <li className="flex flex-wrap items-center gap-2">
            <label className="console-label" htmlFor="policy-max-versions">
              Max versions per artifact
            </label>
            <input
              id="policy-max-versions"
              type="number"
              min={0}
              value={maxVersionsDraft}
              onChange={(event) => setMaxVersionsDraft(event.target.value)}
              onBlur={(event) => {
                const next = Number(event.target.value);
                if (!Number.isInteger(next) || next < 0) {
                  setMaxVersionsDraft(String(policy.MAX_VERSIONS_PER_ARTIFACT ?? 0));
                  return;
                }
                if (next === Number(policy.MAX_VERSIONS_PER_ARTIFACT ?? 0)) return;
                void togglePolicy('MAX_VERSIONS_PER_ARTIFACT', next);
              }}
              className="console-input console-input-w-sm"
              data-testid="policy-max-versions"
            />
            <span className="console-hint">
              0 = default ({DEFAULT_MAX_VERSIONS_PER_ARTIFACT} rolling versions per artifact; ceiling{' '}
              {ABSOLUTE_MAX_VERSIONS_PER_ARTIFACT})
            </span>
          </li>
          <li className="flex flex-wrap items-center gap-2">
            <label className="console-label" htmlFor="policy-purge-grace-days">
              Soft-delete grace period (days)
            </label>
            <input
              id="policy-purge-grace-days"
              type="number"
              min={0}
              max={365}
              value={purgeGraceDaysDraft}
              onChange={(event) => setPurgeGraceDaysDraft(event.target.value)}
              onBlur={(event) => {
                const next = Number(event.target.value);
                if (!Number.isInteger(next) || next < 0 || next > 365) {
                  setPurgeGraceDaysDraft(String(policy.RETENTION_PURGE_GRACE_DAYS ?? 7));
                  return;
                }
                if (next === Number(policy.RETENTION_PURGE_GRACE_DAYS ?? 7)) return;
                void togglePolicy('RETENTION_PURGE_GRACE_DAYS', next);
              }}
              className="console-input console-input-w-sm"
              data-testid="policy-purge-grace-days"
            />
            <span className="console-hint">Default 7 days before permanent purge (owners can also delete immediately)</span>
          </li>
          <li className="flex flex-wrap items-center gap-2">
            <label className="console-label" htmlFor="policy-domains">
              Allowed invite domains
            </label>
            <input
              id="policy-domains"
              value={domainsDraft}
              onChange={(event) => setDomainsDraft(event.target.value)}
              onBlur={(event) => {
                const nextDomains = event.target.value
                  .split(',')
                  .map((value) => value.trim().toLowerCase())
                  .filter((value) => value.length > 0);
                const prevDomains = Array.isArray(policy.POLICY_EMAIL_DOMAINS)
                  ? (policy.POLICY_EMAIL_DOMAINS as string[])
                  : [];
                if (
                  nextDomains.length === prevDomains.length &&
                  nextDomains.every((domain, idx) => domain === prevDomains[idx])
                ) {
                  return;
                }
                void togglePolicy('POLICY_EMAIL_DOMAINS', nextDomains);
              }}
              placeholder="example.com, subsidiary.example"
              className="console-input console-input-inline min-w-64 flex-1"
            />
          </li>
          <li className="flex flex-wrap items-center gap-2">
            <label className="console-label" htmlFor="policy-sso-domains">
              SSO-only domains
            </label>
            <input
              id="policy-sso-domains"
              value={ssoDomainsDraft}
              onChange={(event) => setSsoDomainsDraft(event.target.value)}
              onBlur={(event) => {
                const nextDomains = event.target.value
                  .split(',')
                  .map((value) => value.trim().toLowerCase())
                  .filter((value) => value.length > 0);
                const prevDomains = Array.isArray(policy.POLICY_SSO_DOMAINS)
                  ? (policy.POLICY_SSO_DOMAINS as string[])
                  : [];
                if (
                  nextDomains.length === prevDomains.length &&
                  nextDomains.every((domain, idx) => domain === prevDomains[idx])
                ) {
                  return;
                }
                void togglePolicy('POLICY_SSO_DOMAINS', nextDomains);
              }}
              placeholder="company.com"
              className="console-input console-input-inline min-w-64 flex-1"
            />
            <span className="console-hint">
              Users at these domains sign in with OIDC or the identity plugin only; invites are link-less and magic links are never issued.
            </span>
          </li>
        </ul>

        {/* UI-UX U6: workspace branding (public metadata, persisted under Policies). */}
        <div className="mt-2 border border-dashed border-[var(--color-line)] p-3" data-testid="branding-editor">
          <p className="console-subhead">Workspace branding</p>
          <p className="console-hint mt-0.5">
            The name and banner appear in the header and on the sign-in page for everyone.
          </p>
          <div className="mt-2 grid items-start gap-2 text-sm md:grid-cols-3">
            <div className="console-field">
              <label className="console-label" htmlFor="brand-name">
                Name
              </label>
              <input
                id="brand-name"
                value={brandNameDraft}
                onChange={(event) => setBrandNameDraft(event.target.value)}
                placeholder="Curio"
                className="console-input"
              />
            </div>
            <div className="console-field">
              <label className="console-label" htmlFor="brand-banner-text">
                Banner text (empty hides it)
              </label>
              <input
                id="brand-banner-text"
                value={brandBannerTextDraft}
                onChange={(event) => setBrandBannerTextDraft(event.target.value)}
                placeholder="INTERNAL — Engineering"
                maxLength={200}
                className="console-input"
              />
            </div>
            <div className="console-field">
              <label className="console-label" htmlFor="brand-banner-tone">
                Banner tone
              </label>
              <CurioSelect
                id="brand-banner-tone"
                aria-label="Banner tone"
                value={brandBannerToneDraft}
                onChange={(val) => setBrandBannerToneDraft(val as 'neutral' | 'info' | 'warning')}
                options={[
                  { value: 'neutral', label: 'neutral' },
                  { value: 'info', label: 'info' },
                  { value: 'warning', label: 'warning' },
                ]}
                className="w-full"
              />
            </div>
            <div className="console-field">
              <label className="console-label" htmlFor="brand-logo-url">
                Custom logo URL (optional)
              </label>
              <input
                id="brand-logo-url"
                value={brandLogoUrlDraft}
                onChange={(event) => setBrandLogoUrlDraft(event.target.value)}
                placeholder="/custom-logo.svg or https://…"
                maxLength={500}
                className="console-input font-mono text-xs"
              />
            </div>
            <div className="console-field">
              <label className="console-label" htmlFor="brand-favicon-url">
                Custom favicon URL (optional)
              </label>
              <input
                id="brand-favicon-url"
                value={brandFaviconUrlDraft}
                onChange={(event) => setBrandFaviconUrlDraft(event.target.value)}
                placeholder="/favicon.svg or https://…"
                maxLength={500}
                className="console-input font-mono text-xs"
              />
            </div>
          </div>
          <button type="button" onClick={() => void saveBranding()} className={`${BUTTON_PRIMARY} mt-2`}>
            Save branding
          </button>
        </div>
        </div>
      </section>

      <section className="console-card curio-card" aria-labelledby="offboarding-heading">
        <div className="console-card-head">
          <div className="console-card-heading">
            <h2 id="offboarding-heading" className="console-card-title scroll-mt-28">
              User offboarding & artifact takedown
            </h2>
            <p className="console-card-desc">
              Sign a person out everywhere, re-home or delete what they own, and take down a single artifact with a
              recorded reason.
            </p>
          </div>
        </div>
        <div className="console-card-body">
        <div className="grid items-start gap-6 text-sm md:grid-cols-2">
          <div className="space-y-3" data-testid="offboarding-panel">
            <h3 className="console-subhead">Offboard a user</h3>
            <p className="console-hint">
              Pick the account from the user directory. Offboarding signs the user out everywhere, revokes their
              tokens and pending invites, removes every group membership, and re-homes or deletes the artifacts
              they own.
            </p>
            {/* A refusal is shown inside the open dialog; once that is dismissed it stays here. */}
            {offboardError && pendingAction === null ? (
              <SectionNotice tone="danger" testId="offboard-error">
                {offboardError}
              </SectionNotice>
            ) : null}
            <div className="console-field">
              <label className="console-label" htmlFor="offboard-target">
                User to offboard
              </label>
              <UserEmailPicker
                id="offboard-target"
                ariaLabel="User to offboard"
                testIdPrefix="offboard-target-picker"
                selectedUser={offboardTarget}
                onSelectUser={chooseOffboardTarget}
                excludeUserIds={operator ? [operator.id] : []}
                disabled={pendingBusy}
              />
              <p className="console-hint">
                Your own account is never offered: operators cannot offboard themselves.
              </p>
            </div>
            <div className="console-field">
              <label className="console-label" htmlFor="offboard-transfer">
                Transfer owned artifacts to (optional)
              </label>
              <UserEmailPicker
                id="offboard-transfer"
                ariaLabel="New owner for the offboarded user's artifacts"
                testIdPrefix="offboard-transfer-picker"
                selectedUser={offboardTransfer}
                onSelectUser={(user) => {
                  setOffboardTransfer(user);
                  setOffboardError(null);
                }}
                excludeUserIds={offboardTarget ? [offboardTarget.id] : []}
                excludeEmails={offboardTarget ? [offboardTarget.email, ...offboardTarget.aliases] : []}
                disabled={pendingBusy}
              />
              <p className="console-hint">
                Leave empty to delete the owned artifacts instead. Artifacts under legal hold stay in place either
                way.
              </p>
            </div>
            <button
              type="button"
              onClick={requestOffboard}
              disabled={!offboardTarget || pendingBusy}
              className={BUTTON_DANGER}
              data-testid="offboard-submit"
            >
              Offboard user
            </button>
            {offboardResult ? (
              <div
                className="console-feedback border border-[var(--color-line)] bg-[var(--color-surface-weak)] p-3 text-xs"
                data-testid="offboard-result"
              >
                <p className="console-kpi-label">Offboarding summary</p>
                <dl className="mt-2 grid grid-cols-2 gap-x-4 gap-y-2 sm:grid-cols-3">
                  <ResultStat label="Sessions revoked" value={offboardResult.sessionsRevoked} />
                  <ResultStat label="Tokens revoked" value={offboardResult.tokensRevoked} />
                  <ResultStat label="Invites expired" value={offboardResult.invitesExpired} />
                  <ResultStat label="Groups removed" value={offboardResult.groupsRemoved ?? '—'} />
                  <ResultStat label="Artifacts transferred" value={offboardResult.artifactsTransferred} />
                  <ResultStat label="Artifacts deleted" value={offboardResult.artifactsDeleted} />
                  <ResultStat label="Artifacts kept on hold" value={offboardResult.artifactsHeld} />
                </dl>
                {offboardResult.heldArtifactSlugs.length > 0 ? (
                  <p className="mt-2 break-words text-[var(--color-ink-soft)]">
                    Left in place under legal hold: {offboardResult.heldArtifactSlugs.join(', ')}
                  </p>
                ) : null}
              </div>
            ) : null}
          </div>
          <div className="space-y-3" data-testid="takedown-panel">
            <h3 className="console-subhead">Take down an artifact</h3>
            <p className="console-hint">
              Soft-deletes the artifact and records the reason in the audit log. An artifact under legal hold is
              refused until the hold is released.
            </p>
            {takedownError && pendingAction === null ? (
              <SectionNotice tone="danger" testId="takedown-error">
                {takedownError}
              </SectionNotice>
            ) : null}
            {takedownNotice ? (
              <SectionNotice tone="success" testId="takedown-notice">
                {takedownNotice}
              </SectionNotice>
            ) : null}
            <div className="console-field">
              <label className="console-label" htmlFor="takedown-slug">
                Takedown artifact slug
              </label>
              <input
                id="takedown-slug"
                value={takedownSlug}
                onChange={(event) => {
                  setTakedownSlug(event.target.value);
                  if (takedownError) setTakedownError(null);
                }}
                className={INPUT}
                placeholder="quiet-harbor-4f2a"
                disabled={pendingBusy}
              />
            </div>
            <div className="console-field">
              <label className="console-label" htmlFor="takedown-reason">
                Reason
              </label>
              <input
                id="takedown-reason"
                value={takedownReason}
                onChange={(event) => setTakedownReason(event.target.value)}
                className={INPUT}
                placeholder="policy violation"
                disabled={pendingBusy}
              />
            </div>
            <button
              type="button"
              onClick={requestTakedown}
              disabled={pendingBusy}
              className={`${BUTTON_DANGER_OUTLINE} w-fit`}
              data-testid="takedown-submit"
            >
              Take down
            </button>
          </div>
        </div>
        </div>
      </section>

      <section className="console-card curio-card" aria-labelledby="retention-heading">
        <div className="console-card-head">
          <div className="console-card-heading">
            <h2 id="retention-heading" className="console-card-title scroll-mt-28">
              Retention & legal hold
            </h2>
            <p className="console-card-desc">
              Sweeps honour <code>RETENTION_DAYS</code>; an artifact under legal hold is never soft-deleted or purged, and
              its owner is notified before any automated deletion.
            </p>
          </div>
        </div>
        <div className="console-card-body">
        {holdError && pendingAction === null ? (
          <SectionNotice tone="danger" testId="legal-hold-error">
            {holdError}
          </SectionNotice>
        ) : null}
        {holdNotice ? (
          <SectionNotice tone="success" testId="legal-hold-notice">
            {holdNotice}
          </SectionNotice>
        ) : null}
        <div className="flex flex-wrap items-end gap-2 text-sm">
          <div className="console-field min-w-44 flex-1">
            <label className="console-label" htmlFor="hold-slug">
              Artifact slug
            </label>
            <input
              id="hold-slug"
              value={holdSlug}
              onChange={(event) => {
                setHoldSlug(event.target.value);
                if (holdError) setHoldError(null);
              }}
              placeholder="quiet-harbor-4f2a"
              className={INPUT}
              disabled={pendingBusy}
            />
          </div>
          <div className="console-field min-w-44 flex-1">
            <label className="console-label" htmlFor="hold-reason">
              Reason
            </label>
            <input
              id="hold-reason"
              value={holdReason}
              onChange={(event) => setHoldReason(event.target.value)}
              placeholder="litigation hold #42"
              className={INPUT}
              disabled={pendingBusy}
            />
          </div>
          <button
            type="button"
            onClick={() => requestHold(true)}
            disabled={pendingBusy}
            className={BUTTON_PRIMARY}
            data-testid="legal-hold-place"
          >
            Place hold
          </button>
          <button
            type="button"
            onClick={() => requestHold(false)}
            disabled={pendingBusy}
            className={BUTTON_DEFAULT}
            data-testid="legal-hold-release"
          >
            Release hold
          </button>
        </div>
        <div className="console-actions text-sm">
          <button
            type="button"
            onClick={() => void dryRunRetention()}
            disabled={pendingBusy || dryRunBusy}
            className={BUTTON_DEFAULT}
            data-testid="retention-dry-run"
          >
            Dry-run sweep
          </button>
          <button
            type="button"
            onClick={() => {
              setRetentionError(null);
              setPendingAction({ kind: 'sweep' });
            }}
            disabled={pendingBusy}
            className={BUTTON_DANGER_OUTLINE}
            data-testid="retention-run"
          >
            Run sweep now
          </button>
          {retentionReport ? (
            <span className="console-hint" role="status" data-testid="retention-report">
              {retentionReport}
            </span>
          ) : null}
        </div>
        {retentionError && pendingAction === null ? (
          <div>
            <SectionNotice tone="danger" testId="retention-error">
              {retentionError}
            </SectionNotice>
          </div>
        ) : null}
        </div>
      </section>

      <section className="console-card curio-card" aria-labelledby="groups-heading">
        <div className="console-card-head">
          <div className="console-card-heading">
            <h2 id="groups-heading" className="console-card-title scroll-mt-28">
              Groups & SCIM 2.0
            </h2>
            <p className="console-card-desc">
              Groups are grant principals: effective role is the strongest of direct, folder, and group grants.
              Manage groups locally, provision them via SCIM 2.0, or sync them from OIDC group claims.
              Removing a member revokes inherited access on their next request and drops live streams within a second.
            </p>
          </div>
        </div>
        <div className="console-card-body">
        {/* Groups manager: search, filters, creation, rename, rosters, and confirmed destructive actions. */}
        <div>
          <GroupsManager
            groups={groups}
            loading={groupsLoading}
            loadError={groupsError ? `Could not load groups: ${groupsError}` : null}
            onRetryLoad={() => void loadGroups()}
            onGroupsChanged={loadGroups}
          />
        </div>
        <div className="border border-dashed border-[var(--color-line)] p-3 text-sm">
          <h3 className="text-[var(--color-ink)]">SCIM 2.0 provisioning</h3>
          <p className="console-hint mt-1">
            Point your IdP at <code>{window.location.origin}/scim/v2</code> with a bearer token. Users and groups
            created there appear in Curio immediately; deactivating a user revokes sessions, tokens, and group
            memberships.
          </p>
          <button
            type="button"
            onClick={() => void mintScimToken()}
            disabled={mintingScim}
            aria-busy={mintingScim || undefined}
            className={`${BUTTON_SMALL} mt-2`}
          >
            Mint SCIM token
          </button>
          {scimToken ? (
            <p className="console-command mt-2 flex break-all" data-testid="scim-token">
              {scimToken}
            </p>
          ) : null}
          {/* Live SCIM tokens: revoked credentials are never listed. A failed load is
              announced in place; stale rows stay visible under the banner rather than vanishing. */}
          {scimNotice ? (
            <p
              className="mt-3 border border-[var(--color-success)] bg-[var(--color-success-soft)] px-2 py-1 text-xs text-[var(--color-success)]"
              role="status"
              data-testid="scim-notice"
            >
              {scimNotice}
            </p>
          ) : null}
          {scimError ? (
            <p
              className="mt-3 border border-[var(--color-danger)] bg-[var(--color-danger-soft)] px-2 py-1 text-xs text-[var(--color-danger)]"
              role="alert"
              data-testid="scim-error"
            >
              {scimError}
            </p>
          ) : null}
          {scimTokensError ? (
            <p
              className="mt-3 border border-[var(--color-danger)] bg-[var(--color-danger-soft)] px-2 py-1 text-xs text-[var(--color-danger)]"
              role="alert"
              data-testid="scim-token-list-error"
            >
              {scimTokensError}
              {scimTokens.length > 0 ? ' The list below may be stale.' : ''}
            </p>
          ) : null}
          {scimTokens.length > 0 || !scimTokensError ? (
            <ul className="console-list mt-3 text-xs" aria-label="SCIM tokens" data-testid="scim-token-list">
              {scimTokens.map((token) => (
                <li key={token.id} className="console-row" data-testid="scim-token-row">
                  <span className="font-medium text-[var(--color-ink)]">{token.name}</span>
                  <code className="font-mono text-[var(--color-muted)]">{token.prefix}…</code>
                  <span className="text-[var(--color-muted)]">
                    minted {new Date(token.created_at).toLocaleDateString()}
                  </span>
                  <span className="text-[var(--color-muted)]">
                    {token.last_used_at ? `last used ${new Date(token.last_used_at).toLocaleString()}` : 'never used'}
                  </span>
                  {pendingRevokeScim?.id === token.id ? (
                    <span className="ml-auto flex items-center gap-2">
                      <span className="text-[var(--color-danger)]">Revoke this token?</span>
                      <button
                        type="button"
                        ref={scimRevokeConfirmRef}
                        onClick={() => void revokeScimToken()}
                        disabled={revokingScimId !== null}
                        data-testid="scim-token-revoke-confirm"
                        className="btn btn-danger btn-sm"
                      >
                        {revokingScimId !== null ? 'Revoking…' : 'Revoke'}
                      </button>
                      <button
                        type="button"
                        onClick={() => setPendingRevokeScim(null)}
                        disabled={revokingScimId !== null}
                        className={BUTTON_SMALL}
                      >
                        Cancel
                      </button>
                    </span>
                  ) : (
                    <button
                      type="button"
                      onClick={() => setPendingRevokeScim(token)}
                      disabled={revokingScimId !== null}
                      aria-label={`Revoke SCIM token ${token.name}`}
                      data-testid="scim-token-revoke"
                      className={`${BUTTON_SMALL_DANGER} ml-auto`}
                    >
                      Revoke
                    </button>
                  )}
                </li>
              ))}
              {scimTokens.length === 0 ? (
                <li className="console-empty" data-testid="scim-token-list-empty">
                  No active SCIM tokens.
                </li>
              ) : null}
            </ul>
          ) : null}
        </div>
        </div>
      </section>

      <section className="console-card curio-card" aria-labelledby="connectors-heading">
        <div className="console-card-head">
          <div className="console-card-heading">
            <h2 id="connectors-heading" className="console-card-title scroll-mt-28">
              MCP connectors
            </h2>
            <p className="console-card-desc">
              Artifacts may only call the tools listed here, and every call asks the viewer first. Bearer
              secrets are read from the named environment variable and never displayed.
            </p>
          </div>
        </div>
        <div className="console-card-body">
        <div className="space-y-2">
          {connectorNotice ? (
            <SectionNotice tone="success" testId="connector-notice">
              {connectorNotice}
            </SectionNotice>
          ) : null}
          {connectorError && pendingAction === null ? (
            <SectionNotice tone="danger" testId="connector-error">
              {connectorError}
            </SectionNotice>
          ) : null}
        </div>
        <div className="console-actions text-sm">
          <input
            type="text"
            inputMode="search"
            aria-label="Search connectors"
            placeholder="Search by name, URL, auth, or tool"
            value={connectorSearch}
            onChange={(event) => setConnectorSearch(event.target.value)}
            data-testid="connector-search-input"
            className={SEARCH_INPUT}
          />
          <span className="console-hint" data-testid="connector-shown-count">
            {filteredConnectors.length} of {connectors.length} shown
          </span>
        </div>
        <ul className="mt-1 space-y-2 text-sm" data-testid="connector-list" aria-busy={connectorsLoading || undefined}>
          {connectorsLoading && connectors.length === 0 ? (
            <li role="status" aria-busy="true" data-testid="connector-list-loading">
              <span className="sr-only">Loading connectors…</span>
              <div aria-hidden="true" className="space-y-2">
                <div className="skeleton h-10 w-full" />
                <div className="skeleton h-10 w-5/6" />
              </div>
            </li>
          ) : null}
          {connectorsError && connectors.length === 0 ? (
            <li>
              <LoadError
                message={`Could not load connectors: ${connectorsError}`}
                onRetry={() => void loadConnectors()}
                testId="connector-load-error"
              />
            </li>
          ) : null}
          {!connectorsLoading && !connectorsError && connectors.length === 0 ? (
            <li className="console-empty" data-testid="connector-list-empty">
              No connectors configured.
            </li>
          ) : null}
          {connectors.length > 0 && filteredConnectors.length === 0 ? (
            <li className="console-empty" data-testid="connector-list-no-match">
              No connectors match &quot;{connectorSearch.trim()}&quot;.
            </li>
          ) : null}
          {filteredConnectors.map((connector) => (
            <li
              key={connector.id}
              className="console-feedback border border-[var(--color-line)] bg-[var(--color-surface)] p-3"
              data-testid="connector-card"
            >
              <div className="flex flex-wrap items-center gap-2">
                <strong>{connector.name}</strong>
                <span className="break-all text-xs text-[var(--color-muted)]">{connector.url}</span>
                <span className="console-pill is-plain">
                  {connector.auth_kind} · {connector.secret_configured ? 'secret set' : 'no secret'}
                </span>
                <span className={`console-pill ${connector.enabled ? 'is-positive' : ''}`}>
                  {connector.enabled ? 'enabled' : 'disabled'}
                </span>
              </div>
              <p className="console-hint mt-1">allowed tools: {connector.allowed_tools.join(', ') || 'none'}</p>
              <div className="console-actions mt-2">
                <button
                  type="button"
                  className={BUTTON_SMALL}
                  disabled={connectorBusy.has(`probe:${connector.id}`)}
                  onClick={() => void probeConnector(connector.id)}
                  data-testid="connector-probe"
                >
                  Probe tools
                </button>
                <button
                  type="button"
                  className={BUTTON_SMALL}
                  disabled={connectorBusy.has(`toggle:${connector.id}`)}
                  onClick={() => void toggleConnector(connector)}
                  data-testid="connector-toggle"
                >
                  {connector.enabled ? 'Disable' : 'Enable'}
                </button>
                <button
                  type="button"
                  className={BUTTON_SMALL_DANGER}
                  onClick={() => {
                    setConnectorError(null);
                    setPendingAction({ kind: 'delete-connector', connector });
                  }}
                  data-testid="connector-delete"
                >
                  Delete
                </button>
              </div>
            </li>
          ))}
        </ul>
        <form
          className="grid items-start gap-2 text-sm md:grid-cols-2"
          onSubmit={(event) => void createConnector(event)}
          data-testid="connector-form"
        >
          <div className="console-field">
            <label className="console-label" htmlFor="connector-name">
              Name
            </label>
            <input
              id="connector-name"
              value={connectorName}
              onChange={(event) => {
                setConnectorName(event.target.value);
                if (connectorFormError) setConnectorFormError(null);
              }}
              placeholder="github"
              className={INPUT}
              disabled={addingConnector}
            />
          </div>
          <div className="console-field">
            <label className="console-label" htmlFor="connector-url">
              MCP endpoint
            </label>
            <input
              id="connector-url"
              value={connectorUrl}
              onChange={(event) => {
                setConnectorUrl(event.target.value);
                if (connectorFormError) setConnectorFormError(null);
              }}
              placeholder="https://mcp.example.com/mcp"
              className={INPUT}
              disabled={addingConnector}
            />
          </div>
          <div className="console-field">
            <label className="console-label" htmlFor="connector-auth">
              Auth
            </label>
            <CurioSelect
              id="connector-auth"
              aria-label="Auth"
              value={connectorAuth}
              onChange={(val) => setConnectorAuth(val as ConnectorSummary['auth_kind'])}
              options={[
                { value: 'none', label: 'none' },
                { value: 'bearer', label: 'bearer (env secret)' },
                { value: 'forward_user_jwt', label: 'forward user JWT' },
              ]}
              className="w-full"
            />
          </div>
          <div className="console-field">
            <label className="console-label" htmlFor="connector-secret">
              Secret env var (bearer only)
            </label>
            <input
              id="connector-secret"
              value={connectorSecretRef}
              onChange={(event) => setConnectorSecretRef(event.target.value)}
              placeholder="CONNECTOR_GITHUB_TOKEN"
              className={INPUT}
              disabled={addingConnector}
            />
          </div>
          <div className="console-field md:col-span-2">
            <label className="console-label" htmlFor="connector-allowed">
              Allowed tools (comma separated)
            </label>
            <input
              id="connector-allowed"
              value={connectorTools}
              onChange={(event) => setConnectorTools(event.target.value)}
              placeholder="search_issues, comment_on_issue"
              className={INPUT}
              disabled={addingConnector}
            />
          </div>
          {connectorFormError ? (
            <p
              className="console-feedback border border-[var(--color-danger)] bg-[var(--color-danger-soft)] px-3 py-2 text-sm text-[var(--color-danger)] md:col-span-2"
              role="alert"
              data-testid="connector-form-error"
            >
              {connectorFormError}
            </p>
          ) : null}
          <button
            type="submit"
            className={`${BUTTON_PRIMARY} md:col-span-2 md:w-40`}
            disabled={addingConnector}
            aria-busy={addingConnector || undefined}
            data-testid="connector-submit"
          >
            {addingConnector ? 'Adding…' : 'Add connector'}
          </button>
        </form>
        </div>
      </section>

      <section className="console-card curio-card" aria-labelledby="storage-heading">
        <div className="console-card-head">
          <div className="console-card-heading">
            <h2 id="storage-heading" className="console-card-title scroll-mt-28">
              Asset storage
            </h2>
            <p className="console-card-desc">
              Uploaded images are content-addressed and re-encoded; anything not scanned clean blocks external sharing.
            </p>
          </div>
        </div>
        <div className="console-card-body">
        {storageError && storage === null ? (
          <div>
            <LoadError
              message={`Could not load storage metrics: ${storageError}`}
              onRetry={() => void loadStorage()}
              testId="storage-error"
            />
          </div>
        ) : null}
        {storageLoading && storage === null ? (
          <p className="console-hint" role="status" data-testid="storage-loading">
            Loading storage metrics…
          </p>
        ) : null}
        {storage ? (
          <div className="space-y-2 text-sm">
            <p data-testid="asset-usage">
              {storage.total_assets} asset(s) · {(storage.total_bytes / (1024 * 1024)).toFixed(2)} MiB ·{' '}
              {storage.non_clean} not clean
            </p>
            {storage.by_user.length > 0 ? (
              <ul className="console-list text-xs">
                {storage.by_user.map((row) => (
                  <li key={row.user_id ?? row.email ?? 'unknown'} className="console-row">
                    <span className="min-w-0 flex-1 truncate">{row.email ?? 'deleted user'}</span>
                    <span>{row.assets} file(s)</span>
                    <span>{(row.bytes / 1024).toFixed(1)} KiB</span>
                  </li>
                ))}
              </ul>
            ) : null}
          </div>
        ) : !storageError && !storageLoading ? (
          <p className="console-empty">No storage metrics available.</p>
        ) : null}
        </div>
      </section>

      {/* UI-UX U6: audit log explorer — chips, text/actor/date filters, expandable rows. */}
      <section className="console-card curio-card" aria-labelledby="audit-heading">
        <div className="console-card-head">
          <div className="console-card-heading">
            <h2 id="audit-heading" className="console-card-title scroll-mt-28">
              Audit log
            </h2>
            <p className="console-card-desc">
              Every entry is hash-chained: verify the chain, filter by action or actor, and export the raw JSONL.
            </p>
          </div>
          <div className="console-card-tools">
            <button type="button" onClick={() => void verifyChain()} className={BUTTON_SMALL}>
              Verify chain
            </button>
            <button type="button" onClick={() => void exportChain()} className={BUTTON_SMALL}>
              Export JSONL
            </button>
            <button type="button" onClick={() => void refresh()} className={BUTTON_SMALL}>
              Refresh
            </button>
          </div>
        </div>
        <div className="console-card-body">
        {/* Filter chips for common action prefixes. */}
        <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Audit action filters" data-testid="audit-chips">
          {AUDIT_CHIPS.map((chip) => (
            <button
              key={chip.id}
              type="button"
              aria-pressed={auditChip === chip.id}
              onClick={() => {
                setAuditChip(chip.id);
                setAuditPage(1);
                setExpandedAuditId(null);
              }}
              className={`console-jump-link${auditChip === chip.id ? ' is-active' : ''}`}
            >
              {chip.label}
            </button>
          ))}
        </div>

        <div className="flex flex-wrap items-end gap-2 text-sm">
          <input
            aria-label="Filter audit by action"
            value={actionFilter}
            onChange={(event) => setActionFilter(event.target.value)}
            placeholder="filter action text"
            className="console-input console-input-inline"
          />
          <input
            aria-label="Filter audit by actor id"
            value={actorFilter}
            onChange={(event) => setActorFilter(event.target.value)}
            placeholder="actor email or id"
            className="console-input console-input-inline"
          />
          <div className="console-field">
            <label className="console-label" htmlFor="audit-date-from">
              From
            </label>
            <input
              id="audit-date-from"
              type="date"
              value={dateFrom}
              onChange={(event) => {
                setDateFrom(event.target.value);
                setAuditPage(1);
                setExpandedAuditId(null);
              }}
              className="console-input console-input-inline"
            />
          </div>
          <div className="console-field">
            <label className="console-label" htmlFor="audit-date-to">
              To
            </label>
            <input
              id="audit-date-to"
              type="date"
              value={dateTo}
              onChange={(event) => {
                setDateTo(event.target.value);
                setAuditPage(1);
                setExpandedAuditId(null);
              }}
              className="console-input console-input-inline"
            />
          </div>
          <span className="console-hint leading-[var(--control-height)]" data-testid="audit-shown-count">
            {auditRangeLabel}
          </span>
        </div>

        {auditError ? (
          <div
            className="console-feedback flex flex-wrap items-center gap-2 border border-[var(--color-danger)] bg-[var(--color-danger-soft)] px-3 py-2 text-sm text-[var(--color-danger)]"
            role="alert"
            data-testid="audit-error"
          >
            <span>Could not load audit entries. {auditError}</span>
            <button
              type="button"
              onClick={() => void loadAudit({ reportError: true })}
              className={BUTTON_SMALL_DANGER}
            >
              Retry
            </button>
          </div>
        ) : null}

        {verifyError ? (
          <div
            className="console-feedback flex flex-wrap items-center gap-2 border border-[var(--color-warning)] bg-[var(--color-warning-soft)] px-3 py-2 text-sm text-[var(--color-warning)]"
            role="alert"
            data-testid="chain-error"
          >
            <span>Could not verify the audit chain. {verifyError}</span>
            <button
              type="button"
              onClick={() => void verifyChain()}
              className="btn btn-ghost btn-sm border border-[var(--color-warning)] bg-[var(--color-surface)] text-[var(--color-warning)]"
            >
              Retry
            </button>
          </div>
        ) : verification ? (
          <p
            className={`console-feedback border px-3 py-2 text-sm ${
              verification.ok ? 'border-[var(--color-success)] bg-[var(--color-success-soft)] text-[var(--color-success)]' : 'border-[var(--color-danger)] bg-[var(--color-danger-soft)] text-[var(--color-danger)]'
            }`}
            role="status"
            data-testid="chain-status"
          >
            {verification.ok
              ? `Chain verified: ${verification.rows} rows, head ${verification.chain_head.slice(0, 16)}…`
              : brokenChain && (
                  <>
                    {brokenChain.headline}
                    {brokenChain.detail ? (
                      <span className="mt-1 block font-mono text-xs">{brokenChain.detail}</span>
                    ) : null}
                  </>
                )}
          </p>
        ) : null}

        <HorizontalScrollContainer
          className="mt-3"
          data-testid="audit-table"
          aria-label="Audit log table"
          aria-busy={auditLoading || undefined}
        >
          <table className="console-table">
            <thead>
              <tr>
                <th scope="col">id</th>
                <th scope="col">when</th>
                <th scope="col">actor</th>
                <th scope="col">action</th>
                <th scope="col">artifact</th>
                <th scope="col">target</th>
                <th scope="col">details</th>
              </tr>
            </thead>
            <tbody>
              {entries.length === 0 ? (
                <tr>
                  <td colSpan={7} className="py-6 text-center text-sm text-[var(--color-muted)]">
                    {auditLoading ? 'Loading audit entries…' : 'No audit entries match the current filters.'}
                  </td>
                </tr>
              ) : (
                entries.map((entry) => (
                  <Fragment key={entry.id}>
                    <tr
                      className={`cursor-pointer ${
                        expandedAuditId === entry.id ? 'bg-[var(--color-surface-hover)]' : 'hover:bg-[var(--color-surface-hover)]'
                      }`}
                      onClick={() => setExpandedAuditId((current) => (current === entry.id ? null : entry.id))}
                    >
                      <td>
                        <button
                          type="button"
                          aria-expanded={expandedAuditId === entry.id}
                          aria-label={`Toggle details for audit entry ${entry.id}`}
                          onClick={(event) => {
                            event.stopPropagation();
                            setExpandedAuditId((current) => (current === entry.id ? null : entry.id));
                          }}
                          className="console-table-toggle"
                        >
                          {entry.id}
                        </button>
                      </td>
                      <td>{new Date(entry.ts).toLocaleString()}</td>
                      <td data-testid="audit-actor-cell">
                        <span className="font-medium text-[var(--color-ink)]">
                          {entry.actor_email ?? entry.actor_id?.slice(0, 8) ?? entry.actor_type}
                        </span>{' '}
                        <span className="console-pill">{entry.actor_type}</span>
                      </td>
                      <td className="font-mono">{entry.action}</td>
                      <td className="font-mono">{entry.artifact_id?.slice(0, 8) ?? '—'}</td>
                      <td>{entry.target_email ?? '—'}</td>
                      <td className="font-mono">
                        <div
                          className="max-w-[18rem] truncate"
                          title={entry.details ? JSON.stringify(entry.details) : undefined}
                        >
                          {entry.details ? JSON.stringify(entry.details).slice(0, 80) : '—'}
                        </div>
                      </td>
                    </tr>
                    {expandedAuditId === entry.id ? (
                      <tr className="bg-[var(--color-surface-weak)]" data-testid="audit-detail-row">
                        <td colSpan={7}>
                          <p className="console-kpi-label">details_json</p>
                          <pre className="console-code-block mt-1 max-h-56 overflow-auto">
                            {entry.details ? JSON.stringify(entry.details, null, 2) : 'null'}
                          </pre>
                          <p className="console-kpi-label mt-2">prev_hash</p>
                          <code className="console-code-block mt-1 break-all">
                            {entry.prev_hash}
                          </code>
                        </td>
                      </tr>
                    ) : null}
                  </Fragment>
                ))
              )}
            </tbody>
          </table>
        </HorizontalScrollContainer>

        <div className="console-pagination-bar" data-testid="audit-pagination-bar">
          <div className="console-pagination-size">
            <label className="console-label" htmlFor="audit-page-size">
              Rows per page
            </label>
            <CurioSelect
              id="audit-page-size"
              aria-label="Audit rows per page"
              data-testid="audit-page-size"
              size="sm"
              value={String(auditPageSize)}
              onChange={(next) => {
                const parsed = Number(next) as AuditPageSize;
                if (!AUDIT_PAGE_SIZES.includes(parsed)) return;
                setAuditPageSize(parsed);
                setAuditPage(1);
                setExpandedAuditId(null);
              }}
              options={AUDIT_PAGE_SIZE_OPTIONS}
            />
          </div>

          <nav aria-label="Audit log pagination" data-testid="audit-pagination" className="console-pagination">
            <button
              type="button"
              className={BUTTON_SMALL}
              disabled={auditLoading || auditPage <= 1}
              data-testid="audit-prev-page"
              onClick={() => {
                setExpandedAuditId(null);
                setAuditPage((current) => Math.max(1, current - 1));
              }}
            >
              <ChevronLeft className="h-3.5 w-3.5" aria-hidden="true" />
              Previous
            </button>
            <span className="console-hint whitespace-nowrap" data-testid="audit-page-indicator">
              Page {auditLoadedWindow.page} of {auditTotalPages}
            </span>
            <button
              type="button"
              className={BUTTON_SMALL}
              disabled={auditLoading || auditPage >= auditTotalPages}
              data-testid="audit-next-page"
              onClick={() => {
                setExpandedAuditId(null);
                setAuditPage((current) => Math.min(auditTotalPages, current + 1));
              }}
            >
              Next
              <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          </nav>
        </div>
        </div>
      </section>

      {/* One confirmation dialog for every destructive operator action. */}
      <ConfirmActionDialog
        open={pendingAction !== null}
        onOpenChange={closePendingAction}
        title={pendingCopy.title}
        description={pendingCopy.description}
        details={
          <>
            {pendingAction ? pendingActionDetails(pendingAction) : null}
            {pendingError ? (
              <p role="alert" className="mt-2 text-xs text-[var(--color-danger)]" data-testid="admin-confirm-error">
                {pendingError}
              </p>
            ) : null}
          </>
        }
        confirmLabel={pendingCopy.confirmLabel}
        busyLabel={pendingCopy.busyLabel}
        tone={pendingCopy.tone}
        busy={pendingBusy}
        onConfirm={confirmPendingAction}
        testIdPrefix={pendingCopy.testIdPrefix}
      />
    </div>
  );
}

/** One counter in the offboarding summary card. */
function ResultStat({ label, value }: { label: string; value: number | string }) {
  return (
    <div>
      <dt className="text-[var(--color-muted)]">{label}</dt>
      <dd className="font-mono text-lg text-[var(--color-ink)]">{value}</dd>
    </div>
  );
}
