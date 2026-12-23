import { useEffect, useState } from 'react';
import {
  ABSOLUTE_MAX_VERSIONS_PER_ARTIFACT,
  DEFAULT_MAX_VERSIONS_PER_ARTIFACT,
} from '@curio/shared/schemas';
import { CurioSelect } from './CurioSelect';
import { ArtifactDependencies } from './ArtifactDependencies';
import * as Dialog from '@radix-ui/react-dialog';
import {
  api,
  ApiError,
  type ArtifactView,
  type BacklinkSummary,
  type FolderView,
  type GrantSummary,
  type RefreshScheduleSummary,
  type VersionView,
} from '../lib/api';
import { AnimatedCheckIcon, DraftingReticles } from './ui/MotionPrimitives';
import { copyToClipboard } from '../lib/handoff';
import { expiringSoon, expiryBadge, expiryBadgeClass } from '../lib/expiry';
import { isSandboxViewer } from '../lib/viewerLoad';
import { useDialogFocusRestore } from '../lib/workspaceFocus';

/**
 * Artifact Inspect / Trust drawer (UI-UX U5).
 *
 * Opens with `i` or the More menu: version integrity (SHA-256 + byte size + MIME),
 * authorship, fork lineage, declared capabilities, sandbox isolation summary, and
 * governance status (visibility, agent share lock, legal hold, folder). It also lists the
 * artifact's explicit source pins (declared by editors, exact versions) separately from the
 * inferred "Referenced by" backlinks.
 */
export function InspectDrawer({
  open,
  onOpenChange,
  artifact,
  version,
  folders,
  renderMode: knownRenderMode = null,
  onMoveToFolder,
  onRefreshChanged,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  artifact: ArtifactView;
  version: VersionView;
  folders: FolderView[];
  /** Exact-version render mode already painted by the viewer, when known. */
  renderMode?: 'origin' | 'srcdoc' | null | undefined;
  onMoveToFolder: (folderId: string) => void;
  /** M28: lets the artifact page update its refresh pill without a full reload. */
  onRefreshChanged?: (() => void) | undefined;
}) {
  const [resolvedRenderMode, setResolvedRenderMode] = useState<'origin' | 'srcdoc' | null>(null);
  const renderMode = knownRenderMode ?? resolvedRenderMode;
  const focus = useDialogFocusRestore('[data-testid="artifact-more-menu"]');
  const [copied, setCopied] = useState(false);
  const [grants, setGrants] = useState<GrantSummary[]>([]);
  const [backlinks, setBacklinks] = useState<BacklinkSummary[]>([]);
  /* M28: living data refresh configuration. */
  const [refreshSchedule, setRefreshSchedule] = useState<RefreshScheduleSummary | null>(null);
  const [canConfigureRefresh, setCanConfigureRefresh] = useState(false);
  const [refreshDraft, setRefreshDraft] = useState({
    connector_tool: '',
    target_kind: 'bundle_file' as 'bundle_file' | 'storage_key',
    target_key: 'data.json',
    interval_seconds: 0,
    enabled: true,
    args: '{}',
  });
  const [refreshNotice, setRefreshNotice] = useState<string | null>(null);
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const [maxVersionsDraft, setMaxVersionsDraft] = useState<string>(
    artifact.max_versions != null ? String(artifact.max_versions) : '',
  );
  const [effectiveMaxVersions, setEffectiveMaxVersions] = useState<number>(
    artifact.effective_max_versions ?? DEFAULT_MAX_VERSIONS_PER_ARTIFACT,
  );
  const [maxVersionsNotice, setMaxVersionsNotice] = useState<string | null>(null);
  const [maxVersionsSaving, setMaxVersionsSaving] = useState(false);

  useEffect(() => {
    setMaxVersionsDraft(artifact.max_versions != null ? String(artifact.max_versions) : '');
    setEffectiveMaxVersions(artifact.effective_max_versions ?? DEFAULT_MAX_VERSIONS_PER_ARTIFACT);
  }, [artifact.max_versions, artifact.effective_max_versions, open]);

  const saveMaxVersions = async (): Promise<void> => {
    const trimmed = maxVersionsDraft.trim();
    const parsed = trimmed === '' ? null : Number(trimmed);
    if (parsed !== null && (!Number.isInteger(parsed) || parsed < 1 || parsed > ABSOLUTE_MAX_VERSIONS_PER_ARTIFACT)) {
      setMaxVersionsNotice(
        `Enter an integer between 1 and ${ABSOLUTE_MAX_VERSIONS_PER_ARTIFACT} (or leave blank for default ${DEFAULT_MAX_VERSIONS_PER_ARTIFACT}).`,
      );
      return;
    }
    setMaxVersionsSaving(true);
    setMaxVersionsNotice(null);
    try {
      const result = await api.setMaxVersions(artifact.slug, parsed);
      setEffectiveMaxVersions(result.effective_max_versions);
      setMaxVersionsDraft(result.max_versions != null ? String(result.max_versions) : '');
      setMaxVersionsNotice(`Version limit set to ${result.effective_max_versions}.`);
    } catch (err) {
      setMaxVersionsNotice(err instanceof Error ? err.message : 'Could not update version limit.');
    } finally {
      setMaxVersionsSaving(false);
    }
  };
  useEffect(() => {
    if (!open || knownRenderMode !== null || !isSandboxViewer(version.type)) {
      setResolvedRenderMode(null);
      return;
    }
    let cancelled = false;
    setResolvedRenderMode(null);
    api
      .renderDoc(artifact.slug, version.version)
      .then((doc) => {
        if (!cancelled) setResolvedRenderMode(doc.mode);
      })
      .catch(() => {
        if (!cancelled) setResolvedRenderMode(null);
      });
    return () => {
      cancelled = true;
    };
  }, [open, knownRenderMode, artifact.slug, version.version, version.type]);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    // M23: JIT grants are summarized here so an owner can see what lapses this week.
    api
      .sharing(artifact.slug)
      .then((view) => {
        if (!cancelled) setGrants(view.grants.filter((grant) => grant.status !== 'revoked'));
      })
      .catch(() => {
        if (!cancelled) setGrants([]);
      });
    api
      .refreshSchedule(artifact.slug)
      .then((result) => {
        if (cancelled) return;
        setRefreshSchedule(result.schedule);
        setCanConfigureRefresh(result.can_configure);
        if (result.schedule) {
          setRefreshDraft({
            connector_tool: result.schedule.connector_tool,
            target_kind: result.schedule.target_kind,
            target_key: result.schedule.target_key,
            interval_seconds: result.schedule.interval_seconds,
            enabled: result.schedule.enabled,
            args: JSON.stringify(result.schedule.args ?? {}, null, 2),
          });
        }
      })
      .catch(() => {
        if (!cancelled) setRefreshSchedule(null);
      });
    // M27: access-filtered backlinks; unauthorized sources are omitted server-side (AC-8).
    api
      .backlinks(artifact.slug)
      .then((result) => {
        if (!cancelled) setBacklinks(result.backlinks);
      })
      .catch(() => {
        if (!cancelled) setBacklinks([]);
      });
    return () => {
      cancelled = true;
    };
  }, [open, artifact.slug, version.version]);

  const lapsing = expiringSoon(grants);
  const timeBound = grants.filter((grant) => grant.expires_at !== null);

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="curio-overlay-in fixed inset-0 z-40 bg-black/40" />
        <Dialog.Content
          {...focus}
          className="curio-drawer-in-right safe-top safe-bottom fixed inset-y-0 right-0 z-50 flex w-[min(26rem,92vw)] flex-col border-l border-[var(--color-line-strong)] bg-[var(--color-surface)] curio-overlay-shadow focus:outline-none"
          aria-describedby={undefined}
          data-testid="inspect-drawer"
        >
          <Dialog.Title className="border-b border-[var(--color-line)] px-4 py-3 font-mono text-sm text-[var(--color-ink)]">
            Inspect artifact
          </Dialog.Title>
          <div className="curio-scroll-shadows curio-scrollbar min-h-0 flex-1 space-y-5 overflow-y-auto p-4 text-sm">
            <section aria-labelledby="inspect-version">
              <h3 id="inspect-version" className="font-mono text-[11px] uppercase tracking-[0.12em] text-[var(--color-muted)]">
                Version {version.version}
              </h3>
              <dl className="mt-2 space-y-1.5">
                <div className="flex items-start gap-2">
                  <dt className="w-20 shrink-0 text-[var(--color-muted)]">SHA-256</dt>
                  <dd className="min-w-0 flex-1">
                    <div className="curio-reticle-surface relative">
                      <DraftingReticles />
                      <code className="block break-all bg-[var(--color-code-bg)] px-2 py-1 font-mono text-xs text-[var(--color-code-ink)]">
                        {version.content_sha256}
                      </code>
                    </div>
                    <button
                      type="button"
                      className="mt-1 inline-flex items-center gap-1.5 border border-[var(--color-line)] px-2 py-1 font-mono text-xs text-[var(--color-ink)] hover:bg-[var(--color-surface-hover)]"
                      onClick={() => {
                        void copyToClipboard(version.content_sha256).then((ok) => {
                          setCopied(ok);
                          if (ok) window.setTimeout(() => setCopied(false), 1800);
                        });
                      }}
                    >
                      {copied ? <AnimatedCheckIcon className="h-3.5 w-3.5 text-[var(--color-success)]" /> : null}
                      <span>{copied ? 'Copied' : 'Copy SHA-256'}</span>
                    </button>
                  </dd>
                </div>
                <div className="flex gap-2">
                  <dt className="w-20 shrink-0 text-[var(--color-muted)]">Size</dt>
                  <dd>{(version.byte_size / 1024).toFixed(1)} KiB</dd>
                </div>
                <div className="flex gap-2">
                  <dt className="w-20 shrink-0 text-[var(--color-muted)]">MIME</dt>
                  <dd>
                    <code className="text-xs">{version.type}</code>
                  </dd>
                </div>
                <div className="flex gap-2">
                  <dt className="w-20 shrink-0 text-[var(--color-muted)]">Published</dt>
                  <dd>{new Date(version.created_at).toLocaleString()}</dd>
                </div>
                <div className="flex gap-2">
                  <dt className="w-20 shrink-0 text-[var(--color-muted)]">Client</dt>
                  <dd>
                    {version.client || 'web'}
                    {version.session_id ? (
                      <span className="block text-xs text-[var(--color-muted)]">
                        session {version.session_id.slice(0, 12)}…
                      </span>
                    ) : null}
                  </dd>
                </div>
              </dl>
            </section>

            {artifact.forked_from ? (
              <section aria-labelledby="inspect-lineage">
                <h3 id="inspect-lineage" className="font-mono text-[11px] uppercase tracking-[0.12em] text-[var(--color-muted)]">
                  Lineage
                </h3>
                <p className="mt-2 flex items-center gap-2">
                  <span className="border border-[var(--color-line)] px-2 py-0.5 font-mono text-xs text-[var(--color-ink-soft)]">
                    fork
                  </span>
                  <span className="text-[var(--color-muted)]">Forked from another artifact ({artifact.forked_from.slice(0, 8)}…)</span>
                </p>
              </section>
            ) : null}

            <section aria-labelledby="inspect-access">
              <h3 id="inspect-access" className="font-mono text-[11px] uppercase tracking-[0.12em] text-[var(--color-muted)]">
                Access windows
              </h3>
              {timeBound.length === 0 ? (
                <p className="mt-2 text-xs text-[var(--color-muted)]">No time-bounded grants on this artifact.</p>
              ) : (
                <>
                  <p className="mt-2 text-xs text-[var(--color-muted)]" data-testid="inspect-expiring-summary">
                    {lapsing.length === 0
                      ? `${timeBound.length} time-bounded grant(s); none lapse in the next 7 days.`
                      : `${lapsing.length} grant(s) lapse within 7 days of ${timeBound.length} time-bounded grant(s).`}
                  </p>
                  <ul className="mt-2 space-y-1">
                    {timeBound.map((grant) => {
                      const badge = expiryBadge(grant.expires_at);
                      if (!badge) return null;
                      return (
                        <li key={grant.id} className="flex items-center gap-2 text-xs">
                          <span className="min-w-0 flex-1 truncate text-[var(--color-ink-soft)]">
                            {grant.principal_kind === 'group' ? `group: ${grant.principal_name}` : grant.principal}
                          </span>
                          <span className={`border px-1.5 py-0.5 font-mono text-[11px] ${expiryBadgeClass(badge.tone)}`} title={badge.title}>
                            {badge.label}
                          </span>
                        </li>
                      );
                    })}
                  </ul>
                </>
              )}
            </section>

            <ArtifactDependencies slug={artifact.slug} />

            <section aria-labelledby="inspect-backlinks">
              <h3 id="inspect-backlinks" className="font-mono text-[11px] uppercase tracking-[0.12em] text-[var(--color-muted)]">
                Referenced by
              </h3>
              {backlinks.length === 0 ? (
                <p className="mt-2 text-xs text-[var(--color-muted)]">No artifacts link here yet.</p>
              ) : (
                <ul className="mt-2 space-y-1" data-testid="inspect-backlinks">
                  {backlinks.map((entry) => (
                    <li key={entry.slug}>
                      <a
                        href={`/a/${entry.slug}`}
                        className="block truncate font-mono text-xs text-[var(--color-accent)] underline decoration-dotted"
                        title={`${entry.title} (${entry.slug})`}
                      >
                        curio://{entry.slug}
                      </a>
                      <span className="block truncate text-[11px] text-[var(--color-muted)]">{entry.title}</span>
                    </li>
                  ))}
                </ul>
              )}
            </section>

            <section aria-labelledby="inspect-version-limit">
              <h3 id="inspect-version-limit" className="font-mono text-[11px] uppercase tracking-[0.12em] text-[var(--color-muted)]">
                Version limit
              </h3>
              <p className="mt-1.5 text-xs text-[var(--color-ink-soft)]">
                Using <span className="font-mono font-medium">v{artifact.current_version}</span> of{' '}
                <span className="font-mono font-medium">{effectiveMaxVersions}</span> max (default{' '}
                {DEFAULT_MAX_VERSIONS_PER_ARTIFACT}, ceiling {ABSOLUTE_MAX_VERSIONS_PER_ARTIFACT}).
              </p>
              {artifact.owned ? (
                <form
                  className="mt-2 flex items-center gap-2"
                  onSubmit={(event) => {
                    event.preventDefault();
                    void saveMaxVersions();
                  }}
                >
                  <input
                    type="number"
                    min={1}
                    max={ABSOLUTE_MAX_VERSIONS_PER_ARTIFACT}
                    value={maxVersionsDraft}
                    onChange={(event) => setMaxVersionsDraft(event.target.value)}
                    placeholder={`${DEFAULT_MAX_VERSIONS_PER_ARTIFACT} (default)`}
                    aria-label={`Max versions (1 to ${ABSOLUTE_MAX_VERSIONS_PER_ARTIFACT})`}
                    data-testid="max-versions-input"
                    className="curio-control-sm w-28 border border-[var(--color-line)] bg-[var(--color-surface)] px-2 py-1 font-mono text-xs text-[var(--color-ink)]"
                  />
                  <button
                    type="submit"
                    disabled={maxVersionsSaving}
                    data-testid="max-versions-save"
                    className="curio-control-sm inline-flex items-center border border-[var(--color-line-strong)] px-2.5 py-1 text-xs text-[var(--color-ink)] hover:bg-[var(--color-surface-hover)] disabled:opacity-50"
                  >
                    {maxVersionsSaving ? 'Saving…' : 'Save'}
                  </button>
                </form>
              ) : null}
              {maxVersionsNotice ? (
                <p className="mt-1 text-xs text-[var(--color-muted)]" role="status">
                  {maxVersionsNotice}
                </p>
              ) : null}
            </section>

            <section aria-labelledby="inspect-capabilities">
              <h3 id="inspect-capabilities" className="font-mono text-[11px] uppercase tracking-[0.12em] text-[var(--color-muted)]">
                Declared capabilities
              </h3>
              <div className="mt-2 flex flex-wrap gap-1">
                {artifact.capabilities.length > 0 ? (
                  artifact.capabilities.map((capability) => (
                    <span
                      key={capability}
                      className="border border-[var(--color-line)] bg-[var(--color-info-soft)] px-2 py-0.5 font-mono text-xs text-[var(--color-info)]"
                    >
                      {capability}
                    </span>
                  ))
                ) : (
                  <span className="text-xs text-[var(--color-muted)]">None declared.</span>
                )}
              </div>
              <p className="mt-1.5 text-xs text-[var(--color-muted)]">
                Storage mode: {artifact.storage_mode ?? 'n/a'}
              </p>
            </section>

            <section aria-labelledby="inspect-sandbox">
              <h3 id="inspect-sandbox" className="font-mono text-[11px] uppercase tracking-[0.12em] text-[var(--color-muted)]">
                Sandbox isolation
              </h3>
              <ul className="mt-2 space-y-1 text-xs text-[var(--color-ink-soft)]">
                <li>
                  Render host:{' '}
                  {renderMode === 'origin' ? (
                    <span className="font-medium">RENDER_ORIGIN (dedicated origin)</span>
                  ) : renderMode === 'srcdoc' ? (
                    <span className="font-medium">srcdoc iframe (opaque origin)</span>
                  ) : isSandboxViewer(version.type) ? (
                    <span className="text-[var(--color-muted)]">loading…</span>
                  ) : (
                    <span className="text-[var(--color-muted)]">not applicable (source-rendered viewer)</span>
                  )}
                </li>
                <li>
                  Frame sandbox: <code className="font-mono">allow-scripts</code> only — no same-origin, no top navigation
                </li>
                <li>
                  Render CSP: <code className="font-mono">default-src 'none'; connect-src 'none'</code>
                </li>
              </ul>
            </section>

            {canConfigureRefresh ? (
              <section aria-labelledby="inspect-refresh" data-testid="refresh-config">
                <h3 id="inspect-refresh" className="font-mono text-[11px] uppercase tracking-[0.12em] text-[var(--color-muted)]">
                  Living data refresh
                </h3>
                <p className="mt-1 text-xs text-[var(--color-muted)]">
                  Runs one allowlisted <strong>read-only</strong> connector tool and writes the JSON result into a bundle
                  file or a shared storage key. Minimum interval {refreshSchedule?.min_interval_seconds ?? 60}s; 0 means
                  on demand only.
                </p>
                <div className="mt-2 space-y-2">
                  <label className="block text-xs font-medium" htmlFor="refresh-tool">
                    Connector tool
                  </label>
                  <input
                    id="refresh-tool"
                    value={refreshDraft.connector_tool}
                    onChange={(event) => setRefreshDraft((current) => ({ ...current, connector_tool: event.target.value }))}
                    placeholder="github/search_issues"
                    className="curio-control-sm w-full border border-[var(--color-line-strong)] px-2 py-1 text-xs"
                    data-testid="refresh-tool"
                  />
                  <div className="flex gap-2">
                    <div className="flex flex-1 flex-col gap-1 text-xs font-medium">
                      <label htmlFor="refresh-kind">
                        Target
                      </label>
                      <CurioSelect
                        id="refresh-kind"
                        aria-label="Target"
                        value={refreshDraft.target_kind}
                        onChange={(val) =>
                          setRefreshDraft((current) => ({
                            ...current,
                            target_kind: val as 'bundle_file' | 'storage_key',
                          }))
                        }
                        options={[
                          { value: 'bundle_file', label: 'Bundle file' },
                          { value: 'storage_key', label: 'Shared storage key' },
                        ]}
                        size="sm"
                        className="w-full font-normal"
                      />
                    </div>
                    <div className="flex flex-1 flex-col gap-1 text-xs font-medium">
                      <label htmlFor="refresh-key">
                        Key
                      </label>
                      <input
                        id="refresh-key"
                        value={refreshDraft.target_key}
                        onChange={(event) => setRefreshDraft((current) => ({ ...current, target_key: event.target.value }))}
                        className="curio-control-sm w-full border border-[var(--color-line-strong)] px-2 py-1 text-xs font-normal"
                        data-testid="refresh-key"
                      />
                    </div>
                  </div>
                  <label className="block text-xs font-medium" htmlFor="refresh-interval">
                    Interval (seconds)
                    <input
                      id="refresh-interval"
                      type="number"
                      min={0}
                      value={refreshDraft.interval_seconds}
                      onChange={(event) =>
                        setRefreshDraft((current) => ({ ...current, interval_seconds: Number(event.target.value) }))
                      }
                      className="curio-control-sm mt-1 w-full border border-[var(--color-line-strong)] px-2 py-1 text-xs"
                      data-testid="refresh-interval"
                    />
                  </label>
                  <label className="flex items-center gap-2 text-xs">
                    <input
                      type="checkbox"
                      checked={refreshDraft.enabled}
                      onChange={(event) => setRefreshDraft((current) => ({ ...current, enabled: event.target.checked }))}
                      data-testid="refresh-enabled"
                    />
                    Enabled
                  </label>
                  <div className="flex flex-wrap gap-2">
                    <button
                      type="button"
                      onClick={() => {
                        setRefreshError(null);
                        setRefreshNotice(null);
                        let args: Record<string, unknown>;
                        try {
                          args = refreshDraft.args.trim().length > 0 ? (JSON.parse(refreshDraft.args) as Record<string, unknown>) : {};
                        } catch {
                          setRefreshError('Tool arguments must be valid JSON.');
                          return;
                        }
                        void api
                          .configureRefresh(artifact.slug, {
                            connector_tool: refreshDraft.connector_tool.trim(),
                            args,
                            target_kind: refreshDraft.target_kind,
                            target_key: refreshDraft.target_key.trim(),
                            interval_seconds: refreshDraft.interval_seconds,
                            enabled: refreshDraft.enabled,
                          })
                          .then((result) => {
                            setRefreshSchedule(result.schedule);
                            setRefreshNotice('Refresh schedule saved.');
                            onRefreshChanged?.();
                          })
                          .catch((err: unknown) => {
                            setRefreshError(err instanceof ApiError ? err.message : 'Could not save the schedule.');
                          });
                      }}
                      className="curio-control-sm inline-flex items-center border border-[var(--color-ink)] bg-[var(--color-ink)] px-2 py-1 text-xs font-medium text-[var(--color-ink-inverted)]"
                      data-testid="refresh-save"
                    >
                      Save schedule
                    </button>
                    {refreshSchedule ? (
                      <button
                        type="button"
                        onClick={() => {
                          void api
                            .clearRefresh(artifact.slug)
                            .then(() => {
                              setRefreshSchedule(null);
                              setRefreshNotice('Refresh schedule removed.');
                              onRefreshChanged?.();
                            })
                            .catch(() => setRefreshError('Could not remove the schedule.'));
                        }}
                        className="curio-control-sm inline-flex items-center border border-[var(--color-line)] px-2 py-1 text-xs"
                        data-testid="refresh-clear"
                      >
                        Remove
                      </button>
                    ) : null}
                  </div>
                  {refreshNotice ? (
                    <p className="text-xs text-[var(--color-success)]" role="status">
                      {refreshNotice}
                    </p>
                  ) : null}
                  {refreshError ? (
                    <p className="text-xs text-[var(--color-danger)]" role="alert">
                      {refreshError}
                    </p>
                  ) : null}
                </div>
              </section>
            ) : null}

            <section aria-labelledby="inspect-governance">
              <h3 id="inspect-governance" className="font-mono text-[11px] uppercase tracking-[0.12em] text-[var(--color-muted)]">
                Governance
              </h3>
              <div className="mt-2 flex flex-wrap gap-1">
                <span
                  className={`border px-2 py-0.5 font-mono text-xs ${
                    artifact.public
                      ? 'border-[var(--color-warning)] bg-[var(--color-warning-soft)] text-[var(--color-warning)]'
                      : 'border-[var(--color-success)] bg-[var(--color-success-soft)] text-[var(--color-success)]'
                  }`}
                >
                  {artifact.public ? 'Public link' : 'Private'}
                </span>
                <span className="border border-[var(--color-line)] px-2 py-0.5 font-mono text-xs text-[var(--color-ink-soft)]">
                  {artifact.agent_share_lock ? 'Agent share lock on' : 'Agent share lock off'}
                </span>
                <span
                  className={`border px-2 py-0.5 font-mono text-xs ${
                    artifact.legal_hold
                      ? 'border-[var(--color-danger)] bg-[var(--color-danger-soft)] text-[var(--color-danger)]'
                      : 'border border-[var(--color-line)] text-[var(--color-ink-soft)]'
                  }`}
                >
                  {artifact.legal_hold ? 'Legal hold' : 'No legal hold'}
                </span>
              </div>
              {artifact.role && artifact.role !== null ? (
                <div className="mt-3">
                  <label className="block text-xs font-medium text-[var(--color-muted)]" htmlFor="inspect-folder">
                    Folder
                  </label>
                  <CurioSelect
                    id="inspect-folder"
                    aria-label="Folder"
                    value={artifact.folder_id ?? ''}
                    onChange={(val) => onMoveToFolder(val)}
                    options={[
                      { value: '', label: 'No folder' },
                      ...folders.map((folder) => ({ value: folder.id, label: folder.name })),
                    ]}
                    size="sm"
                    className="mt-1 w-full"
                  />
                </div>
              ) : null}
            </section>
          </div>
          <Dialog.Close
            className="absolute right-3 top-2.5 grid h-8 w-8 place-items-center text-[var(--color-muted)] hover:bg-[var(--color-surface-hover)]"
            aria-label="Close inspect drawer"
          >
            <span aria-hidden="true">✕</span>
          </Dialog.Close>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
