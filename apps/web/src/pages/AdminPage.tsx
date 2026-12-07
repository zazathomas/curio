import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import { CurioSelect } from '../components/CurioSelect';
import { HorizontalScrollContainer } from '../components/ScrollArea';
import { SkeletonAdminPage } from '../components/Skeleton';
import {
  api,
  ApiError,
  type AssetUsageSummary,
  type AuditVerifyResponse,
  type ConnectorSummary,
  type GroupSummary,
  type MeResponse,
  type ScimTokenSummary,
} from '../lib/api';
import { ErrorPage } from '../components/ErrorPage';

/** UI-UX U6: audit explorer chips over common action prefixes (client-side). */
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

/** Operator panel (WEB-7, AD-1..AD-4). */
export function AdminPage({ me }: AdminPageProps) {
  const [policy, setPolicy] = useState<Record<string, unknown>>({});
  const [reconcileNotes, setReconcileNotes] = useState<string[]>([]);
  const [entries, setEntries] = useState<AuditEntryView[]>([]);
  const [verification, setVerification] = useState<AuditVerifyResponse | null>(null);
  // A failed verify *request* says nothing about the chain, so it is tracked apart from
  // `verification` instead of being reported as a broken chain.
  const [verifyError, setVerifyError] = useState<string | null>(null);
  // True only until the first `refresh()` settles; later refreshes keep the page mounted.
  const [loading, setLoading] = useState(true);
  const [actionFilter, setActionFilter] = useState('');
  /* UI-UX U6: audit explorer filters (client-side prefix/text/date filtering). */
  const [auditChip, setAuditChip] = useState<string>('all');
  const [actorFilter, setActorFilter] = useState('');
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
  // AUTH-7: domains that must sign in through SSO (never issued magic links).
  const [ssoDomainsDraft, setSsoDomainsDraft] = useState('');
  const [offboardUserId, setOffboardUserId] = useState('');
  const [transferTo, setTransferTo] = useState('');
  const [takedownSlug, setTakedownSlug] = useState('');
  const [takedownReason, setTakedownReason] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [storage, setStorage] = useState<AssetUsageSummary | null>(null);
  const [connectors, setConnectors] = useState<ConnectorSummary[]>([]);
  const [connectorName, setConnectorName] = useState('');
  const [connectorUrl, setConnectorUrl] = useState('');
  const [connectorAuth, setConnectorAuth] = useState<ConnectorSummary['auth_kind']>('none');
  const [connectorSecretRef, setConnectorSecretRef] = useState('');
  const [connectorTools, setConnectorTools] = useState('');
  const [groups, setGroups] = useState<GroupSummary[]>([]);
  const [newGroupName, setNewGroupName] = useState('');
  const [groupMemberEmail, setGroupMemberEmail] = useState<Record<string, string>>({});
  const [scimToken, setScimToken] = useState<string | null>(null);
  const [scimTokens, setScimTokens] = useState<ScimTokenSummary[]>([]);
  // A failed list request is not "no tokens": the list shows why it is empty or stale.
  const [scimTokensError, setScimTokensError] = useState<string | null>(null);
  // Two-step revoke (HL-2 pattern): the row shows Confirm/Cancel until resolved.
  const [pendingRevokeScim, setPendingRevokeScim] = useState<ScimTokenSummary | null>(null);
  // In-flight revoke, keyed by token id: Confirm/Cancel and every Revoke trigger stay
  // disabled until the request and the follow-up list refresh have settled.
  const [revokingScimId, setRevokingScimId] = useState<string | null>(null);
  const scimRevokeConfirmRef = useRef<HTMLButtonElement | null>(null);
  const [holdSlug, setHoldSlug] = useState('');
  const [holdReason, setHoldReason] = useState('');
  const [retentionReport, setRetentionReport] = useState<string | null>(null);

  /** Reload only the SCIM token list; a failure is reported in place, never as an empty list. */
  const loadScimTokens = async (): Promise<void> => {
    try {
      setScimTokens((await api.scimTokens()).tokens);
      setScimTokensError(null);
    } catch (err) {
      setScimTokensError(
        err instanceof ApiError ? `Could not load SCIM tokens: ${err.message}` : 'Could not load SCIM tokens.',
      );
    }
  };

  const refresh = async (): Promise<void> => {
    // A full refresh invalidates the two-step confirmation along with the rows it names.
    setPendingRevokeScim(null);
    try {
      const [policyResult, auditResult, storageResult] = await Promise.all([
        api.policies(),
        // The explorer filters client-side over a wide recent window.
        api.audit({ limit: 200 }),
        api.adminStorage().catch(() => null),
      ]);
      setPolicy(policyResult.policy);
      setReconcileNotes(policyResult.reconcile_notes ?? []);
      setEntries(auditResult.entries as AuditEntryView[]);
      setStorage(storageResult);
      setConnectors((await api.connectors().catch(() => ({ connectors: [] }))).connectors);
      setGroups((await api.groups().catch(() => ({ groups: [] }))).groups);
      await loadScimTokens();
      // UI-UX U6: seed the branding editor with the live values.
      setBrandNameDraft(String(policyResult.policy.BRAND_NAME ?? 'Curio'));
      setBrandBannerTextDraft(String(policyResult.policy.BRAND_BANNER_TEXT ?? ''));
      const tone = policyResult.policy.BRAND_BANNER_TONE;
      setBrandBannerToneDraft(tone === 'info' || tone === 'warning' ? tone : 'neutral');
      setBrandLogoUrlDraft(String(policyResult.policy.BRAND_LOGO_URL ?? ''));
      setBrandFaviconUrlDraft(String(policyResult.policy.BRAND_FAVICON_URL ?? ''));
      setMaxVersionsDraft(String(policyResult.policy.MAX_VERSIONS_PER_ARTIFACT ?? 0));
      setPurgeGraceDaysDraft(String(policyResult.policy.RETENTION_PURGE_GRACE_DAYS ?? 7));
      setDomainsDraft(
        Array.isArray(policyResult.policy.POLICY_EMAIL_DOMAINS)
          ? (policyResult.policy.POLICY_EMAIL_DOMAINS as string[]).join(',')
          : '',
      );
      setSsoDomainsDraft(
        Array.isArray(policyResult.policy.POLICY_SSO_DOMAINS)
          ? (policyResult.policy.POLICY_SSO_DOMAINS as string[]).join(',')
          : '',
      );
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not load operator data.');
    } finally {
      setLoading(false);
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

  /* UI-UX U6: the KPI strip verifies the chain once on mount. */
  useEffect(() => {
    if (!me?.user?.is_operator) return;
    void verifyChain();
  }, [me?.user?.is_operator]);

  /* UI-UX U6: client-side chip/text/actor/date filtering over the loaded window. */
  const filteredEntries = useMemo<AuditEntryView[]>(() => {
    const chip = AUDIT_CHIPS.find((candidate) => candidate.id === auditChip) ?? AUDIT_CHIPS[0]!;
    const text = actionFilter.trim().toLowerCase();
    const actor = actorFilter.trim().toLowerCase();
    const fromMs = dateFrom ? new Date(`${dateFrom}T00:00:00`).getTime() : null;
    const toMs = dateTo ? new Date(`${dateTo}T23:59:59.999`).getTime() : null;
    return entries.filter((entry) => {
      if (chip.prefixes.length > 0 && !chip.prefixes.some((prefix) => entry.action.startsWith(prefix))) {
        return false;
      }
      if (text && !entry.action.toLowerCase().includes(text)) return false;
      if (
        actor &&
        !(entry.actor_email ?? '').toLowerCase().includes(actor) &&
        !(entry.actor_id ?? '').toLowerCase().includes(actor) &&
        !entry.actor_type.toLowerCase().includes(actor)
      ) {
        return false;
      }
      if (fromMs !== null && entry.ts < fromMs) return false;
      if (toMs !== null && entry.ts > toMs) return false;
      return true;
    });
  }, [entries, auditChip, actionFilter, actorFilter, dateFrom, dateTo]);

  if (!me?.authenticated || !me.user?.is_operator) {
    return (
      <ErrorPage
        status={!me?.authenticated ? 401 : 403}
        authenticated={Boolean(me?.authenticated)}
        detail={me?.authenticated ? 'Ask the deployment owner to add your email to OPERATOR_EMAILS.' : undefined}
        // This 403 is about the operator role, not a missing artifact (AC-8).
        showArtifactHint={false}
      />
    );
  }

  if (loading) {
    return <SkeletonAdminPage />;
  }

  const togglePolicy = async (key: string, value: unknown): Promise<void> => {
    setError(null);
    setNotice(null);
    const previous = policy[key];
    // Optimistic: reflect the toggle immediately so the control stays in sync.
    setPolicy((current) => ({ ...current, [key]: value }));
    try {
      const result = await api.updatePolicies({ [key]: value });
      setPolicy(result.policy);
      const reconciliation = result.reconciliation as { notes?: string[]; publicArtifactsUnpublished?: number };
      setNotice(
        reconciliation.notes && reconciliation.notes.length > 0
          ? `Policy updated. Reconciliation: ${reconciliation.notes.join('; ')}`
          : 'Policy updated.',
      );
      await refresh();
    } catch (err) {
      setPolicy((current) => ({ ...current, [key]: previous }));
      setError(err instanceof ApiError ? err.message : 'Could not update the policy.');
    }
  };

  /* UI-UX U6: save workspace branding under Policies. */
  const saveBranding = async (): Promise<void> => {
    setError(null);
    setNotice(null);
    try {
      const result = await api.updatePolicies({
        BRAND_NAME: brandNameDraft.trim() || 'Curio',
        BRAND_BANNER_TEXT: brandBannerTextDraft.trim().slice(0, 200),
        BRAND_BANNER_TONE: brandBannerToneDraft,
        BRAND_LOGO_URL: brandLogoUrlDraft.trim().slice(0, 500),
        BRAND_FAVICON_URL: brandFaviconUrlDraft.trim().slice(0, 500),
      });
      setPolicy(result.policy);
      setNotice('Workspace branding updated.');
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not update branding.');
    }
  };

  const exportChain = async (): Promise<void> => {
    const result = await api.exportAudit();
    const blob = new Blob([result.jsonl], { type: 'application/x-ndjson' });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = `curio-audit-${Date.now()}.jsonl`;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    URL.revokeObjectURL(url);
  };

  const offboard = async (): Promise<void> => {
    setError(null);
    try {
      await api.offboard(offboardUserId.trim(), transferTo.trim() || undefined);
      setNotice('User offboarded: sessions and tokens revoked, invites expired, artifacts handled.');
      setOffboardUserId('');
      setTransferTo('');
      await refresh();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Offboarding failed.');
    }
  };

  const takedown = async (): Promise<void> => {
    setError(null);
    try {
      await fetch(`/api/v1/admin/artifacts/${encodeURIComponent(takedownSlug.trim())}/takedown`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ reason: takedownReason.trim() }),
      }).then(async (response) => {
        if (!response.ok) throw new Error((await response.json()).message ?? 'Takedown failed.');
      });
      setNotice('Artifact taken down.');
      setTakedownSlug('');
      setTakedownReason('');
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Takedown failed.');
    }
  };

  const toggleLegalHold = async (held: boolean): Promise<void> => {
    setError(null);
    try {
      const result = await api.setLegalHold(holdSlug.trim(), held, holdReason.trim() || undefined);
      setNotice(
        result.legal_hold
          ? `Legal hold placed on "${holdSlug.trim()}": retention and deletion are blocked.`
          : `Legal hold released on "${holdSlug.trim()}".`,
      );
      setHoldSlug('');
      setHoldReason('');
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not update the legal hold.');
    }
  };

  const runRetention = async (dryRun: boolean): Promise<void> => {
    setError(null);
    try {
      const report = await api.runRetention(dryRun);
      const softDeleted = (report.soft_deleted as unknown[] | undefined)?.length ?? 0;
      const purged = (report.purged as unknown[] | undefined)?.length ?? 0;
      const held = (report.held as unknown[] | undefined)?.length ?? 0;
      setRetentionReport(
        `${dryRun ? 'Dry run' : 'Sweep'}: ${softDeleted} soft-deleted, ${purged} purged, ${held} protected by legal hold.`,
      );
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not run the retention sweep.');
    }
  };

  const createGroup = async (event: React.FormEvent): Promise<void> => {
    event.preventDefault();
    if (!newGroupName.trim()) return;
    setError(null);
    try {
      await api.createGroup(newGroupName.trim());
      setNewGroupName('');
      setNotice('Group created.');
      await refresh();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not create the group.');
    }
  };

  const addGroupMember = async (group: GroupSummary, email: string): Promise<void> => {
    setError(null);
    try {
      await api.addGroupMember(group.id, email);
      setGroupMemberEmail({ ...groupMemberEmail, [group.id]: '' });
      await refresh();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not add the member.');
    }
  };

  const removeGroupMember = async (group: GroupSummary, email: string): Promise<void> => {
    setError(null);
    try {
      await api.removeGroupMember(group.id, email);
      setNotice('Member removed; inherited access is revoked immediately.');
      await refresh();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not remove the member.');
    }
  };

  const mintScimToken = async (): Promise<void> => {
    setError(null);
    try {
      const result = await api.createScimToken('idp');
      setScimToken(result.token);
      // The new credential joins the list without its secret. `loadScimTokens` reports its
      // own failure, so a stale list never misreports a token that was minted successfully.
      await loadScimTokens();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not mint a SCIM token.');
    }
  };

  const revokeScimToken = async (): Promise<void> => {
    const token = pendingRevokeScim;
    if (!token || revokingScimId !== null) return;
    setError(null);
    setNotice(null);
    setRevokingScimId(token.id);
    try {
      await api.revokeScimToken(token.id);
      setNotice(`Revoked SCIM token "${token.name}".`);
      // Revoked credentials disappear from the operator list; the audit row keeps the history.
      // `loadScimTokens` swallows its own errors, so only a failed revoke reaches the catch.
      await loadScimTokens();
      setPendingRevokeScim(null);
    } catch (err) {
      // The confirmation stays open so the operator can retry the same token.
      setError(err instanceof ApiError ? err.message : 'Could not revoke the SCIM token.');
    } finally {
      setRevokingScimId(null);
    }
  };

  const createConnector = async (event: React.FormEvent): Promise<void> => {
    event.preventDefault();
    setError(null);
    try {
      await api.createConnector({
        name: connectorName.trim().toLowerCase(),
        url: connectorUrl.trim(),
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
      setNotice('Connector added.');
      await refresh();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not add the connector.');
    }
  };

  const toggleConnector = async (connector: ConnectorSummary): Promise<void> => {
    setError(null);
    try {
      await api.updateConnector(connector.id, { enabled: !connector.enabled });
      await refresh();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not update the connector.');
    }
  };

  const removeConnector = async (id: string): Promise<void> => {
    setError(null);
    try {
      await api.deleteConnector(id);
      await refresh();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not delete the connector.');
    }
  };

  const probeConnector = async (id: string): Promise<void> => {
    setError(null);
    try {
      const result = await api.probeConnector(id);
      setNotice(`Connector advertises: ${result.tools.join(', ') || 'no tools'}${result.server ? ` (${result.server})` : ''}`);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not probe the connector.');
    }
  };

  const brokenChain = verification && !verification.ok ? describeBrokenChain(verification) : null;

  return (
    <div className="space-y-6">
      <div>
        <h1 className="font-mono text-2xl text-[var(--color-ink)]">Operator panel</h1>
        <p className="text-sm text-[var(--color-muted)]">
          Runtime policy, reconciliation, offboarding, takedown, and the hash-chained audit log.
        </p>
      </div>

      {error ? (
        <p className="border border-[var(--color-danger)] bg-[var(--color-danger-soft)] px-3 py-2 text-sm text-[var(--color-danger)]" role="alert">
          {error}
        </p>
      ) : null}
      {notice ? (
        <p className="border border-[var(--color-success)] bg-[var(--color-success-soft)] px-3 py-2 text-sm text-[var(--color-success)]" role="status">
          {notice}
        </p>
      ) : null}
      {reconcileNotes.length > 0 ? (
        <ul className="border border-[var(--color-warning)] bg-[var(--color-warning-soft)] px-3 py-2 text-sm text-[var(--color-warning)]">
          {reconcileNotes.map((note) => (
            <li key={note}>Reconciliation: {note}</li>
          ))}
        </ul>
      ) : null}

      {/* UI-UX U6: overview KPI strip. */}
      <section aria-label="Overview" className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4" data-testid="kpi-strip">
        <div className="border border-[var(--color-line)] bg-[var(--color-surface)] p-4">
          <p className="font-mono text-[11px] uppercase tracking-[0.12em] text-[var(--color-muted)]">Audit chain</p>
          {verifyError ? (
            <>
              <p
                className="mt-1 inline-flex items-center gap-1.5 border border-[var(--color-warning)] bg-[var(--color-warning-soft)] px-2 py-0.5 font-mono text-[11px] uppercase tracking-wide text-[var(--color-warning)]"
                data-testid="kpi-chain-error"
              >
                Verify error
              </p>
              <p className="mt-1 break-words text-sm text-[var(--color-muted)]">{verifyError}</p>
              <button
                type="button"
                onClick={() => void verifyChain()}
                className="mt-2 border border-[var(--color-line)] px-2 py-1 text-xs text-[var(--color-ink)] hover:bg-[var(--color-surface-hover)]"
              >
                Retry verify
              </button>
            </>
          ) : verification ? (
            <>
              <p
                className={`mt-1 inline-flex items-center gap-1.5 border px-2 py-0.5 font-mono text-[11px] uppercase tracking-wide ${
                  verification.ok
                    ? 'border-[var(--color-success)] bg-[var(--color-success-soft)] text-[var(--color-success)]'
                    : 'border-[var(--color-danger)] bg-[var(--color-danger-soft)] text-[var(--color-danger)]'
                }`}
                data-testid="kpi-chain-status"
              >
                {verification.ok ? 'Verified' : 'Failed'}
              </p>
              <p className="mt-1 font-mono text-xl text-[var(--color-ink)]">{verification.rows} <span className="text-xs text-[var(--color-muted)]">rows</span></p>
            </>
          ) : (
            <p className="mt-1 text-sm text-[var(--color-muted)]">Checking…</p>
          )}
        </div>
        <div className="border border-[var(--color-line)] bg-[var(--color-surface)] p-4">
          <p className="font-mono text-[11px] uppercase tracking-[0.12em] text-[var(--color-muted)]">Asset storage</p>
          {storage ? (
            <>
              <p className="mt-1 font-mono text-lg text-[var(--color-ink)]" data-testid="kpi-storage">
                {storage.total_assets} files · {(storage.total_bytes / (1024 * 1024)).toFixed(2)} MiB
              </p>
              {Number(policy.MAX_USER_ASSET_BYTES ?? 0) > 0 && storage.by_user.length > 0 ? (
                (() => {
                  const quota = Number(policy.MAX_USER_ASSET_BYTES);
                  const heaviest = [...storage.by_user].sort((a, b) => b.bytes - a.bytes)[0]!;
                  const ratio = Math.min(100, Math.round((heaviest.bytes / quota) * 100));
                  return (
                    <div className="mt-2">
                      <div
                        role="progressbar"
                        aria-valuenow={ratio}
                        aria-valuemin={0}
                        aria-valuemax={100}
                        aria-label="Heaviest user asset usage"
                        className="h-1.5 overflow-hidden border border-[var(--color-line)] bg-[var(--color-surface-weak)]"
                      >
                        <div className="h-full bg-[var(--color-ink)]" style={{ width: `${ratio}%` }} />
                      </div>
                      <p className="mt-1 text-xs text-[var(--color-muted)]">
                        Top user at {ratio}% of the per-user quota
                      </p>
                    </div>
                  );
                })()
              ) : null}
            </>
          ) : (
            <p className="mt-1 text-sm text-[var(--color-muted)]">No metrics</p>
          )}
        </div>
        <div className="border border-[var(--color-line)] bg-[var(--color-surface)] p-4">
          <p className="font-mono text-[11px] uppercase tracking-[0.12em] text-[var(--color-muted)]">Active connectors</p>
          <p className="mt-1 font-mono text-xl text-[var(--color-ink)]" data-testid="kpi-connectors">
            {connectors.filter((connector) => connector.enabled).length} of {connectors.length} enabled
          </p>
        </div>
        <div className="border border-[var(--color-line)] bg-[var(--color-surface)] p-4">
          <p className="font-mono text-[11px] uppercase tracking-[0.12em] text-[var(--color-muted)]">Groups</p>
          <p className="mt-1 font-mono text-xl text-[var(--color-ink)]" data-testid="kpi-groups">
            {groups.length} group{groups.length === 1 ? '' : 's'}
          </p>
        </div>
      </section>

      <section className="border border-[var(--color-line)] bg-[var(--color-surface)] p-5" aria-labelledby="policy-heading">
        <h2 id="policy-heading" className="font-mono text-base text-[var(--color-ink)]">
          Policy
        </h2>
        <p className="text-xs text-[var(--color-muted)]">
          Tightening a policy reconciles existing state (public links disabled, disallowed invites expired) with audit entries.
        </p>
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
                <span className="font-medium">{toggle.label}</span>
                <span className="block text-xs text-[var(--color-muted)]">{toggle.hint}</span>
              </label>
            </li>
          ))}
          <li className="flex flex-wrap items-center gap-2">
            <label className="font-medium" htmlFor="policy-agent-share">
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
            <label className="font-medium" htmlFor="policy-max-versions">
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
              className="w-24 border border-[var(--color-line)] px-2 py-1"
              data-testid="policy-max-versions"
            />
            <span className="text-xs text-[var(--color-muted)]">0 = default (5 rolling versions per artifact; ceiling 20)</span>
          </li>
          <li className="flex flex-wrap items-center gap-2">
            <label className="font-medium" htmlFor="policy-purge-grace-days">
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
              className="w-24 border border-[var(--color-line)] px-2 py-1"
              data-testid="policy-purge-grace-days"
            />
            <span className="text-xs text-[var(--color-muted)]">Default 7 days before permanent purge (owners can also delete immediately)</span>
          </li>
          <li className="flex flex-wrap items-center gap-2">
            <label className="font-medium" htmlFor="policy-domains">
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
              className="min-w-64 flex-1 border border-[var(--color-line)] px-2 py-1"
            />
          </li>
          <li className="flex flex-wrap items-center gap-2">
            <label className="font-medium" htmlFor="policy-sso-domains">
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
              className="min-w-64 flex-1 border border-[var(--color-line)] px-2 py-1"
            />
            <span className="text-xs text-[var(--color-muted)]">
              Users at these domains sign in with OIDC or the identity plugin only; invites are link-less and magic links are never issued.
            </span>
          </li>
        </ul>

        {/* UI-UX U6: workspace branding (public metadata, persisted under Policies). */}
        <div className="mt-4 border border-dashed border-[var(--color-line)] p-3" data-testid="branding-editor">
          <p className="text-sm font-medium">Workspace branding</p>
          <p className="text-xs text-[var(--color-muted)]">
            The name and banner appear in the header and on the sign-in page for everyone.
          </p>
          <div className="mt-2 grid gap-2 text-sm md:grid-cols-3">
            <label className="block font-medium" htmlFor="brand-name">
              Name
              <input
                id="brand-name"
                value={brandNameDraft}
                onChange={(event) => setBrandNameDraft(event.target.value)}
                placeholder="Curio"
                className="mt-1 w-full border border-[var(--color-line)] px-2 py-1.5"
              />
            </label>
            <label className="block font-medium" htmlFor="brand-banner-text">
              Banner text (empty hides it)
              <input
                id="brand-banner-text"
                value={brandBannerTextDraft}
                onChange={(event) => setBrandBannerTextDraft(event.target.value)}
                placeholder="INTERNAL — Engineering"
                maxLength={200}
                className="mt-1 w-full border border-[var(--color-line)] px-2 py-1.5"
              />
            </label>
            <div className="block font-medium">
              <label className="block" htmlFor="brand-banner-tone">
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
                className="mt-1 w-full font-normal"
              />
            </div>
            <label className="block font-medium" htmlFor="brand-logo-url">
              Custom logo URL (optional)
              <input
                id="brand-logo-url"
                value={brandLogoUrlDraft}
                onChange={(event) => setBrandLogoUrlDraft(event.target.value)}
                placeholder="/custom-logo.svg or https://…"
                maxLength={500}
                className="mt-1 w-full border border-[var(--color-line)] px-2 py-1.5 font-mono text-xs"
              />
            </label>
            <label className="block font-medium" htmlFor="brand-favicon-url">
              Custom favicon URL (optional)
              <input
                id="brand-favicon-url"
                value={brandFaviconUrlDraft}
                onChange={(event) => setBrandFaviconUrlDraft(event.target.value)}
                placeholder="/favicon.svg or https://…"
                maxLength={500}
                className="mt-1 w-full border border-[var(--color-line)] px-2 py-1.5 font-mono text-xs"
              />
            </label>
          </div>
          <button
            type="button"
            onClick={() => void saveBranding()}
            className="mt-2 border border-[var(--color-ink)] bg-[var(--color-ink)] px-3 py-1.5 text-sm font-medium text-[var(--color-ink-inverted)] hover:bg-[var(--color-ink-soft)]"
          >
            Save branding
          </button>
        </div>
      </section>

      <section className="border border-[var(--color-line)] bg-[var(--color-surface)] p-5" aria-labelledby="ops-heading">
        <h2 id="ops-heading" className="font-mono text-base text-[var(--color-ink)]">
          User offboarding & artifact takedown
        </h2>
        <div className="mt-3 grid gap-4 text-sm md:grid-cols-2">
          <div className="space-y-2">
            <label className="block font-medium" htmlFor="offboard-user">
              Offboard user id
            </label>
            <input
              id="offboard-user"
              value={offboardUserId}
              onChange={(event) => setOffboardUserId(event.target.value)}
              className="w-full border border-[var(--color-line)] px-2 py-1.5"
              placeholder="user uuid"
            />
            <label className="block font-medium" htmlFor="offboard-transfer">
              Transfer owned artifacts to (optional)
            </label>
            <input
              id="offboard-transfer"
              value={transferTo}
              onChange={(event) => setTransferTo(event.target.value)}
              className="w-full border border-[var(--color-line)] px-2 py-1.5"
              placeholder="user uuid"
            />
            <button type="button" onClick={() => void offboard()} className="bg-[var(--color-ink)] px-3 py-1.5 text-[var(--color-ink-inverted)]">
              Offboard user
            </button>
          </div>
          <div className="space-y-2">
            <label className="block font-medium" htmlFor="takedown-slug">
              Takedown artifact slug
            </label>
            <input
              id="takedown-slug"
              value={takedownSlug}
              onChange={(event) => setTakedownSlug(event.target.value)}
              className="w-full border border-[var(--color-line)] px-2 py-1.5"
              placeholder="quiet-harbor-4f2a"
            />
            <label className="block font-medium" htmlFor="takedown-reason">
              Reason
            </label>
            <input
              id="takedown-reason"
              value={takedownReason}
              onChange={(event) => setTakedownReason(event.target.value)}
              className="w-full border border-[var(--color-line)] px-2 py-1.5"
              placeholder="policy violation"
            />
            <button type="button" onClick={() => void takedown()} className="border border-[var(--color-danger)] px-3 py-1.5 text-[var(--color-danger)]">
              Take down
            </button>
          </div>
        </div>
      </section>

      <section className="border border-[var(--color-line)] bg-[var(--color-surface)] p-5" aria-labelledby="retention-heading">
        <h2 id="retention-heading" className="font-mono text-base text-[var(--color-ink)]">
          Retention & legal hold (CM-8)
        </h2>
        <p className="mt-1 text-sm text-[var(--color-muted)]">
          Sweeps honour <code>RETENTION_DAYS</code>; an artifact under legal hold is never soft-deleted or purged, and
          its owner is notified before any automated deletion.
        </p>
        <div className="mt-3 flex flex-wrap items-end gap-2 text-sm">
          <label className="block font-medium" htmlFor="hold-slug">
            Artifact slug
            <input
              id="hold-slug"
              value={holdSlug}
              onChange={(event) => setHoldSlug(event.target.value)}
              placeholder="quiet-harbor-4f2a"
              className="mt-1 border border-[var(--color-line)] px-2 py-1.5"
            />
          </label>
          <label className="block font-medium" htmlFor="hold-reason">
            Reason
            <input
              id="hold-reason"
              value={holdReason}
              onChange={(event) => setHoldReason(event.target.value)}
              placeholder="litigation hold #42"
              className="mt-1 border border-[var(--color-line)] px-2 py-1.5"
            />
          </label>
          <button type="button" onClick={() => void toggleLegalHold(true)} className="bg-[var(--color-ink)] px-3 py-1.5 text-[var(--color-ink-inverted)]">
            Place hold
          </button>
          <button type="button" onClick={() => void toggleLegalHold(false)} className="border border-[var(--color-line)] px-3 py-1.5">
            Release hold
          </button>
        </div>
        <div className="mt-3 flex flex-wrap items-center gap-2 text-sm">
          <button type="button" onClick={() => void runRetention(true)} className="border border-[var(--color-line)] px-3 py-1.5">
            Dry-run sweep
          </button>
          <button type="button" onClick={() => void runRetention(false)} className="border border-[var(--color-line)] px-3 py-1.5">
            Run sweep now
          </button>
          {retentionReport ? <span className="text-xs text-[var(--color-muted)]">{retentionReport}</span> : null}
        </div>
      </section>

      <section className="border border-[var(--color-line)] bg-[var(--color-surface)] p-5" aria-labelledby="groups-heading">
        <h2 id="groups-heading" className="font-mono text-base text-[var(--color-ink)]">
          Groups & SCIM 2.0 (AC-7)
        </h2>
        <p className="mt-1 text-sm text-[var(--color-muted)]">
          Groups are grant principals: effective role is the strongest of direct, folder, and group grants.
          Removing a member revokes inherited access on their next request and drops live streams within a second.
        </p>
        <ul className="mt-3 space-y-2 text-sm" data-testid="group-list">
          {groups.length === 0 ? <li className="text-[var(--color-muted)]">No groups yet.</li> : null}
          {groups.map((group) => (
            <li key={group.id} className="border border-[var(--color-line)] p-3">
              <div className="flex flex-wrap items-center gap-2">
                <strong>{group.name}</strong>
                <span className="border border-[var(--color-line)] px-2 py-0.5 text-xs">{group.source}</span>
                <span className="text-xs text-[var(--color-muted)]">{group.member_count} member(s)</span>
                <button
                  type="button"
                  className="ml-auto border border-[var(--color-danger)] px-2 py-1 text-xs text-[var(--color-danger)]"
                  onClick={() => void api.deleteGroup(group.id).then(refresh).catch(() => setError('Could not delete the group.'))}
                >
                  Delete
                </button>
              </div>
              <div className="mt-2 flex flex-wrap items-end gap-2">
                <input
                  value={groupMemberEmail[group.id] ?? ''}
                  onChange={(event) => setGroupMemberEmail({ ...groupMemberEmail, [group.id]: event.target.value })}
                  placeholder="member@example.com"
                  aria-label={`Add a member to ${group.name}`}
                  className="border border-[var(--color-line)] px-2 py-1 text-sm text-[var(--color-ink)] hover:bg-[var(--color-surface-hover)]"
                />
                <button
                  type="button"
                  className="border border-[var(--color-line)] px-2 py-1 text-xs"
                  onClick={() => void addGroupMember(group, (groupMemberEmail[group.id] ?? '').trim())}
                >
                  Add member
                </button>
                <button
                  type="button"
                  className="border border-[var(--color-line)] px-2 py-1 text-xs"
                  onClick={() => void removeGroupMember(group, (groupMemberEmail[group.id] ?? '').trim())}
                >
                  Remove member
                </button>
              </div>
            </li>
          ))}
        </ul>
        <form className="mt-4 flex flex-wrap items-end gap-2 text-sm" onSubmit={(event) => void createGroup(event)}>
          <label className="block font-medium" htmlFor="group-name">
            New group
            <input
              id="group-name"
              value={newGroupName}
              onChange={(event) => setNewGroupName(event.target.value)}
              placeholder="engineering"
              className="mt-1 border border-[var(--color-line)] px-2 py-1.5"
            />
          </label>
          <button type="submit" className="bg-[var(--color-ink)] px-3 py-1.5 text-[var(--color-ink-inverted)]">
            Create group
          </button>
        </form>
        <div className="mt-4 border border-dashed border-[var(--color-line)] p-3 text-sm">
          <h3 className="text-[var(--color-ink)]">SCIM 2.0 provisioning</h3>
          <p className="text-xs text-[var(--color-muted)]">
            Point your IdP at <code>{window.location.origin}/scim/v2</code> with a bearer token. Users and groups
            created there appear in Curio immediately; deactivating a user revokes sessions, tokens, and group
            memberships.
          </p>
          <button type="button" onClick={() => void mintScimToken()} className="mt-2 border border-[var(--color-line)] px-3 py-1.5 text-xs">
            Mint SCIM token
          </button>
          {scimToken ? (
            <p className="mt-2 break-all border border-[var(--color-line)] bg-[var(--color-surface-weak)] p-2 font-mono text-xs text-[var(--color-ink)]" data-testid="scim-token">
              {scimToken}
            </p>
          ) : null}
          {/* Live SCIM tokens (AC-7): revoked credentials are never listed. A failed load is
              announced in place; stale rows stay visible under the banner rather than vanishing. */}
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
            <ul
              className="mt-3 divide-y divide-[var(--color-line)] border border-[var(--color-line)] text-xs"
              aria-label="SCIM tokens"
              data-testid="scim-token-list"
            >
              {scimTokens.map((token) => (
                <li key={token.id} className="flex flex-wrap items-center gap-2 p-2" data-testid="scim-token-row">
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
                        className="border border-[var(--color-danger)] bg-[var(--color-danger)] px-2 py-0.5 text-[var(--color-ink-inverted)] disabled:opacity-50"
                      >
                        {revokingScimId !== null ? 'Revoking…' : 'Revoke'}
                      </button>
                      <button
                        type="button"
                        onClick={() => setPendingRevokeScim(null)}
                        disabled={revokingScimId !== null}
                        className="border border-[var(--color-line)] px-2 py-0.5 text-[var(--color-ink)] disabled:opacity-50"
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
                      className="ml-auto text-[var(--color-danger)] underline disabled:opacity-50"
                    >
                      Revoke
                    </button>
                  )}
                </li>
              ))}
              {scimTokens.length === 0 ? (
                <li className="p-2 text-[var(--color-muted)]" data-testid="scim-token-list-empty">
                  No active SCIM tokens.
                </li>
              ) : null}
            </ul>
          ) : null}
        </div>
      </section>

      <section className="border border-[var(--color-line)] bg-[var(--color-surface)] p-5" aria-labelledby="connectors-heading">
        <h2 id="connectors-heading" className="font-mono text-base text-[var(--color-ink)]">
          MCP connectors (RT-7)
        </h2>
        <p className="mt-1 text-sm text-[var(--color-muted)]">
          Artifacts may only call the tools listed here, and every call asks the viewer first. Bearer
          secrets are read from the named environment variable and never displayed.
        </p>
        <ul className="mt-3 space-y-2 text-sm" data-testid="connector-list">
          {connectors.length === 0 ? <li className="text-[var(--color-muted)]">No connectors configured.</li> : null}
          {connectors.map((connector) => (
            <li key={connector.id} className="border border-[var(--color-line)] p-3">
              <div className="flex flex-wrap items-center gap-2">
                <strong>{connector.name}</strong>
                <span className="text-xs text-[var(--color-muted)]">{connector.url}</span>
                <span className="border border-[var(--color-line)] px-2 py-0.5 text-xs">
                  {connector.auth_kind} · {connector.secret_configured ? 'secret set' : 'no secret'}
                </span>
                <span className="border border-[var(--color-line)] px-2 py-0.5 text-xs">
                  {connector.enabled ? 'enabled' : 'disabled'}
                </span>
              </div>
              <p className="mt-1 text-xs text-[var(--color-muted)]">allowed tools: {connector.allowed_tools.join(', ') || 'none'}</p>
              <div className="mt-2 flex flex-wrap gap-2">
                <button
                  type="button"
                  className="border border-[var(--color-line)] px-2 py-1 text-xs"
                  onClick={() => void probeConnector(connector.id)}
                >
                  Probe tools
                </button>
                <button
                  type="button"
                  className="border border-[var(--color-line)] px-2 py-1 text-xs"
                  onClick={() => void toggleConnector(connector)}
                >
                  {connector.enabled ? 'Disable' : 'Enable'}
                </button>
                <button
                  type="button"
                  className="border border-[var(--color-danger)] px-2 py-1 text-xs text-[var(--color-danger)]"
                  onClick={() => void removeConnector(connector.id)}
                >
                  Delete
                </button>
              </div>
            </li>
          ))}
        </ul>
        <form
          className="mt-4 grid gap-2 text-sm md:grid-cols-2"
          onSubmit={(event) => void createConnector(event)}
        >
          <label className="block font-medium" htmlFor="connector-name">
            Name
            <input
              id="connector-name"
              value={connectorName}
              onChange={(event) => setConnectorName(event.target.value)}
              placeholder="github"
              className="mt-1 w-full border border-[var(--color-line)] px-2 py-1.5"
            />
          </label>
          <label className="block font-medium" htmlFor="connector-url">
            MCP endpoint
            <input
              id="connector-url"
              value={connectorUrl}
              onChange={(event) => setConnectorUrl(event.target.value)}
              placeholder="https://mcp.example.com/mcp"
              className="mt-1 w-full border border-[var(--color-line)] px-2 py-1.5"
            />
          </label>
          <div className="block font-medium">
            <label className="block" htmlFor="connector-auth">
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
              className="mt-1 w-full font-normal"
            />
          </div>
          <label className="block font-medium" htmlFor="connector-secret">
            Secret env var (bearer only)
            <input
              id="connector-secret"
              value={connectorSecretRef}
              onChange={(event) => setConnectorSecretRef(event.target.value)}
              placeholder="CONNECTOR_GITHUB_TOKEN"
              className="mt-1 w-full border border-[var(--color-line)] px-2 py-1.5"
            />
          </label>
          <label className="block font-medium md:col-span-2" htmlFor="connector-allowed">
            Allowed tools (comma separated)
            <input
              id="connector-allowed"
              value={connectorTools}
              onChange={(event) => setConnectorTools(event.target.value)}
              placeholder="search_issues, comment_on_issue"
              className="mt-1 w-full border border-[var(--color-line)] px-2 py-1.5"
            />
          </label>
          <button type="submit" className="bg-[var(--color-ink)] px-3 py-1.5 text-[var(--color-ink-inverted)] md:col-span-2 md:w-40">
            Add connector
          </button>
        </form>
      </section>

      <section className="border border-[var(--color-line)] bg-[var(--color-surface)] p-5" aria-labelledby="storage-heading">
        <h2 id="storage-heading" className="font-mono text-base text-[var(--color-ink)]">
          Asset storage
        </h2>
        <p className="mt-1 text-sm text-[var(--color-muted)]">
          Uploaded images are content-addressed and re-encoded; anything not scanned clean blocks external sharing.
        </p>
        {storage ? (
          <div className="mt-3 space-y-2 text-sm">
            <p data-testid="asset-usage">
              {storage.total_assets} asset(s) · {(storage.total_bytes / (1024 * 1024)).toFixed(2)} MiB ·{' '}
              {storage.non_clean} not clean
            </p>
            {storage.by_user.length > 0 ? (
              <ul className="divide-y divide-[var(--color-line)] border border-[var(--color-line)] text-xs">
                {storage.by_user.map((row) => (
                  <li key={row.user_id ?? row.email ?? 'unknown'} className="flex items-center gap-2 p-2">
                    <span className="min-w-0 flex-1 truncate">{row.email ?? 'deleted user'}</span>
                    <span>{row.assets} file(s)</span>
                    <span>{(row.bytes / 1024).toFixed(1)} KiB</span>
                  </li>
                ))}
              </ul>
            ) : null}
          </div>
        ) : (
          <p className="mt-3 text-sm text-[var(--color-muted)]">No storage metrics available.</p>
        )}
      </section>

      {/* UI-UX U6: audit log explorer — chips, text/actor/date filters, expandable rows. */}
      <section className="border border-[var(--color-line)] bg-[var(--color-surface)] p-5" aria-labelledby="audit-heading">
        <div className="flex flex-wrap items-center gap-2">
          <h2 id="audit-heading" className="font-mono text-base text-[var(--color-ink)]">
            Audit log
          </h2>
          <button type="button" onClick={() => void verifyChain()} className="border border-[var(--color-line)] px-2 py-1 text-sm text-[var(--color-ink)] hover:bg-[var(--color-surface-hover)]">
            Verify chain
          </button>
          <button type="button" onClick={() => void exportChain()} className="border border-[var(--color-line)] px-2 py-1 text-sm text-[var(--color-ink)] hover:bg-[var(--color-surface-hover)]">
            Export JSONL
          </button>
          <button type="button" onClick={() => void refresh()} className="border border-[var(--color-line)] px-2 py-1 text-sm text-[var(--color-ink)] hover:bg-[var(--color-surface-hover)]">
            Refresh
          </button>
        </div>

        {/* Filter chips for common action prefixes. */}
        <div className="mt-3 flex flex-wrap items-center gap-1.5" role="group" aria-label="Audit action filters" data-testid="audit-chips">
          {AUDIT_CHIPS.map((chip) => (
            <button
              key={chip.id}
              type="button"
              aria-pressed={auditChip === chip.id}
              onClick={() => setAuditChip(chip.id)}
              className={`border px-2.5 py-1 font-mono text-xs ${
                auditChip === chip.id
                  ? 'border-[var(--color-ink)] bg-[var(--color-ink)] font-medium text-[var(--color-ink-inverted)]'
                  : 'border-[var(--color-line)] text-[var(--color-ink-soft)] hover:bg-[var(--color-surface-hover)]'
              }`}
            >
              {chip.label}
            </button>
          ))}
        </div>

        <div className="mt-2 flex flex-wrap items-center gap-2 text-sm">
          <input
            aria-label="Filter audit by action"
            value={actionFilter}
            onChange={(event) => setActionFilter(event.target.value)}
            placeholder="filter action text"
            className="min-w-40 border border-[var(--color-line-strong)] bg-[var(--color-surface)] px-2 py-1 text-[var(--color-ink)]"
          />
          <input
            aria-label="Filter audit by actor id"
            value={actorFilter}
            onChange={(event) => setActorFilter(event.target.value)}
            placeholder="actor id"
            className="min-w-40 border border-[var(--color-line-strong)] bg-[var(--color-surface)] px-2 py-1 text-[var(--color-ink)]"
          />
          <label className="flex items-center gap-1 text-xs text-[var(--color-muted)]">
            From
            <input
              type="date"
              value={dateFrom}
              onChange={(event) => setDateFrom(event.target.value)}
              className="border border-[var(--color-line-strong)] bg-[var(--color-surface)] px-2 py-1 text-[var(--color-ink)]"
            />
          </label>
          <label className="flex items-center gap-1 text-xs text-[var(--color-muted)]">
            To
            <input
              type="date"
              value={dateTo}
              onChange={(event) => setDateTo(event.target.value)}
              className="border border-[var(--color-line-strong)] bg-[var(--color-surface)] px-2 py-1 text-[var(--color-ink)]"
            />
          </label>
          <span className="text-xs text-[var(--color-muted)]" data-testid="audit-shown-count">
            {filteredEntries.length} of {entries.length} shown
          </span>
        </div>

        {verifyError ? (
          <div
            className="mt-3 flex flex-wrap items-center gap-2 border border-[var(--color-warning)] bg-[var(--color-warning-soft)] px-3 py-2 text-sm text-[var(--color-warning)]"
            role="alert"
            data-testid="chain-error"
          >
            <span>Could not verify the audit chain. {verifyError}</span>
            <button
              type="button"
              onClick={() => void verifyChain()}
              className="border border-[var(--color-warning)] bg-[var(--color-surface)] px-2 py-1 text-xs font-medium text-[var(--color-warning)] hover:bg-[var(--color-surface-hover)]"
            >
              Retry
            </button>
          </div>
        ) : verification ? (
          <p
            className={`mt-3 border px-3 py-2 text-sm ${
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

        <HorizontalScrollContainer className="mt-3" data-testid="audit-table" aria-label="Audit log table">
          <table className="w-full border-collapse text-xs">
            <thead>
              <tr className="bg-[var(--color-surface-weak)] text-left font-mono text-[11px] uppercase tracking-[0.12em] text-[var(--color-muted)]">
                <th scope="col" className="p-2">id</th>
                <th scope="col" className="p-2">when</th>
                <th scope="col" className="p-2">actor</th>
                <th scope="col" className="p-2">action</th>
                <th scope="col" className="p-2">artifact</th>
                <th scope="col" className="p-2">target</th>
                <th scope="col" className="p-2">details</th>
              </tr>
            </thead>
            <tbody>
              {filteredEntries.map((entry) => (
                <Fragment key={entry.id}>
                  <tr
                    className={`cursor-pointer border-t border-[var(--color-line)] ${
                      expandedAuditId === entry.id ? 'bg-[var(--color-surface-hover)]' : 'hover:bg-[var(--color-surface-hover)]'
                    }`}
                    onClick={() => setExpandedAuditId((current) => (current === entry.id ? null : entry.id))}
                  >
                    <td className="p-2">
                      <button
                        type="button"
                        aria-expanded={expandedAuditId === entry.id}
                        aria-label={`Toggle details for audit entry ${entry.id}`}
                        onClick={(event) => {
                          event.stopPropagation();
                          setExpandedAuditId((current) => (current === entry.id ? null : entry.id));
                        }}
                        className="font-mono underline decoration-dotted hover:text-[var(--color-ink)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-accent)]"
                      >
                        {entry.id}
                      </button>
                    </td>
                    <td className="p-2">{new Date(entry.ts).toLocaleString()}</td>
                    <td className="p-2" data-testid="audit-actor-cell">
                      <span className="font-medium text-[var(--color-ink)]">
                        {entry.actor_email ?? entry.actor_id?.slice(0, 8) ?? entry.actor_type}
                      </span>{' '}
                      <span className="border border-[var(--color-line)] bg-[var(--color-surface-weak)] px-1 py-0.5 font-mono text-[10px] uppercase text-[var(--color-muted)]">
                        {entry.actor_type}
                      </span>
                    </td>
                    <td className="p-2 font-mono">{entry.action}</td>
                    <td className="p-2 font-mono">{entry.artifact_id?.slice(0, 8) ?? '—'}</td>
                    <td className="p-2">{entry.target_email ?? '—'}</td>
                    <td className="p-2 font-mono">
                      <div
                        className="max-w-[18rem] truncate"
                        title={entry.details ? JSON.stringify(entry.details) : undefined}
                      >
                        {entry.details ? JSON.stringify(entry.details).slice(0, 80) : '—'}
                      </div>
                    </td>
                  </tr>
                  {expandedAuditId === entry.id ? (
                    <tr className="border-t border-[var(--color-line)] bg-[var(--color-surface-weak)]" data-testid="audit-detail-row">
                      <td colSpan={7} className="p-3">
                        <p className="font-mono text-[11px] uppercase tracking-[0.12em] text-[var(--color-muted)]">details_json</p>
                        <pre className="mt-1 max-h-56 overflow-auto border border-[var(--color-line)] bg-[var(--color-code-bg)] p-2 font-mono text-xs text-[var(--color-code-ink)]">
                          {entry.details ? JSON.stringify(entry.details, null, 2) : 'null'}
                        </pre>
                        <p className="mt-2 font-mono text-[11px] uppercase tracking-[0.12em] text-[var(--color-muted)]">prev_hash</p>
                        <code className="mt-1 block break-all border border-[var(--color-line)] bg-[var(--color-code-bg)] p-2 font-mono text-xs text-[var(--color-code-ink)]">
                          {entry.prev_hash}
                        </code>
                      </td>
                    </tr>
                  ) : null}
                </Fragment>
              ))}
            </tbody>
          </table>
        </HorizontalScrollContainer>
      </section>
    </div>
  );
}
